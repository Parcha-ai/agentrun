// Named case 1 of the slice (design TDD §5, S2): a crash between an ACP tool_call and its tool_call_update reports the
// call once. The agent announces the call (tool_call), calls our MCP server, and the runner dies while the call runs: no
// update ever comes. Another runner opens the session from the records: the call is never run again, never shown twice,
// and the agent reads that it was interrupted.
import assert from 'node:assert/strict';
import { test as nodeTest } from 'node:test';
import { HOST_RESULT_MAX_CHARS } from '@parcha/agentrun-kernel';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { openDrive } from '@parcha/agentrun-kernel/kernel';
import { bridgeTool } from '@parcha/agentrun-kernel/process';
import { acpHarness } from '../dist/harness.js';
import { fakeEvents, fakeRecipe, openSession, scratch, tool, toolEffects, transcript, until } from './helpers.mjs';

const test = (name, fn) => nodeTest(name, { timeout: 60_000 }, fn);

for (const load of [true, false]) {
  test(`a crash between tool_call and its tool_call_update reports the call once (${load ? 'with' : 'without'} session/load)`, async (t) => {
    const store = memorySessionStore();
    const recipe = fakeRecipe(scratch(), { script: [{ call: 'effect' }, { sayLastResult: true }], load, http: load });
    let ran = 0;
    let started = false;
    // The effect starts, and the runner dies before it answers: its process holds the turn, then is gone.
    const hung = tool('effect', () => {
      ran += 1;
      started = true;
      return new Promise(() => {});
    });
    const first = await openSession(t, recipe, { store, tools: [hung] });
    await first.session.send('go');
    await until(() => started, 'the effect to start');
    const announced = fakeEvents(recipe).filter((e) => e.type === 'mcp');
    assert.equal(announced.length, 1, 'the agent announced the call and called our server');
    first.stop(new Error('the runner died'));
    await first.session.turnEnd().catch(() => undefined);

    // Another runner, its own sessions folder, the same records.
    const second = await openSession(t, recipe, { store, tools: [tool('effect', () => ((ran += 1), 'effect done'))] });
    assert.equal(second.session.state, 'open_turn', 'the turn the crash cut is open');
    await second.session.recover();
    const end = await second.session.turnEnd();
    assert.equal(end.status, 'completed', end.error);
    assert.equal(ran, 1, 'the effect ran once, never again after the crash');
    const starts = [...first.events, ...second.events].filter((e) => e.type === 'tool_start');
    assert.deepEqual(starts.map((e) => e.callId), ['call_0'], 'the call is reported once, under its own id');
    assert.equal(second.events.some((e) => e.type === 'tool_end'), false, 'no result is made up for it');
    assert.equal((await toolEffects(store, 'effect')).length, 1, 'one intent');
    const said = second.events.filter((e) => e.type === 'text').map((e) => e.delta).join('');
    assert.match(said, /interrupted|may have taken effect/i, `the agent read that the call was cut: ${said}`);
    const prompts = fakeEvents(recipe).filter((e) => e.type === 'prompt');
    assert.match(prompts.at(-1).text.join('\n'), /\[Recovery\][\s\S]*call call_0:/, 'the recovery note names the call');
  });
}

// A parked host call completes before the new native process starts. Its recovery message is the only result that
// process receives; a display excerpt would lose evidence the model needs without permission to call the tool again.
for (const { load, oversized } of [{ load: true, oversized: false }, { load: false, oversized: false }, { load: true, oversized: true }]) {
  test(`an approved host result reaches the resumed ACP child within the live result bound (${load ? 'load' : 'new session'}, ${oversized ? 'oversized' : 'complete'})`, async (t) => {
    const store = memorySessionStore();
    const key = 'fake-Qz7Wv9Lm2Np4Rs6Tx8Yb3Kc5Hd';
    const url = 'https://docs.example/storage/overview';
    const beginning = `${'.'.repeat(1800)}\n${url}\n`;
    const result = oversized
      ? beginning.padEnd(HOST_RESULT_MAX_CHARS - 5, '.') + key + '.'.repeat(3000) + 'outside-the-result-bound'
      : beginning + '.'.repeat(22000) + key + '\ncomplete-result-end';
    const image = { mimeType: 'image/png', data: 'image-bytes-are-not-text' };
    let ran = 0;
    const lookup = { ...tool('lookup', () => ''), call: async () => (ran++, { text: result, images: [image] }) };
    const recipe = fakeRecipe(scratch(), { script: [{ call: 'lookup' }, { sayLastResult: true }], load }, { keys: ['ACP_TEST_KEY'] });
    const options = { env: { PATH: process.env.PATH, ACP_TEST_KEY: key } };
    let waiting;
    const first = await openSession(t, recipe, { store, tools: [lookup], options, gate: async (call) => (waiting = call, { park: true }) });
    const instruction = 'Return only JSON with the documentation URL in documentation_url.';
    const request = 'Find the documentation. ' + '.'.repeat(load ? 2000 : HOST_RESULT_MAX_CHARS + 2000) + `\n${key}\n${instruction}`;
    await first.session.send(request);
    await until(() => waiting, 'the host call to wait for permission');
    assert.equal(ran, 0);
    first.stop(new Error('the run parked'));
    await first.session.turnEnd().catch(() => undefined);

    const followUp = 'Use the exact document title. ' + '.'.repeat(2500) + 'Also return the source_kind field.';
    if (!load) {
      const inbox = await openDrive({ writer: await store.open('s1'), signal: new AbortController().signal });
      await inbox.submit({ id: 'follow-up-instructions', kind: 'prompt', text: followUp });
    }
    const second = await openSession(t, recipe, { store, tools: [lookup], options, gate: async (call) => {
      assert.equal(call.callId, waiting.callId);
      return 'allow';
    } });
    await second.session.recover();
    const end = await second.session.turnEnd();
    assert.equal(end.status, 'completed', end.error);
    assert.equal(ran, 1, 'approval executes the recorded call once, never again to recover missing text');
    const effects = await toolEffects(store, 'lookup');
    assert.equal(effects.length, 1);
    assert.deepEqual(effects[0].output, { text: result, images: [image] }, 'replay projection never changes the complete durable result');
    const said = second.events.filter((event) => event.type === 'text').map((event) => event.delta).join('');
    assert.ok(said.includes(url), 'the native response has the documentation URL beyond the display excerpt');
    assert.ok(said.length <= HOST_RESULT_MAX_CHARS, 'the live host-result size limit also bounds recovery');
    assert.equal(said.includes(image.data), false, 'image bytes never become prompt text');
    for (let i = 0; i <= key.length - 8; i++) assert.equal(said.includes(key.slice(i, i + 8)), false, 'keys are removed before bounding');
    if (oversized) {
      assert.match(said, /\[cut at \d+ of \d+ characters\]$/);
      assert.equal(said.includes('outside-the-result-bound'), false);
    } else assert.equal(said, result.replace(key, '[redacted]'), 'the child receives the complete textual result');
    const prompt = fakeEvents(recipe).filter((event) => event.type === 'prompt').at(-1).text.join('\n');
    assert.ok(prompt.includes(url), 'the content is sent through ACP, not just projected into the UI');
    assert.ok(prompt.includes(instruction), 'current-turn instructions beyond preview and result bounds reach the native child');
    assert.equal(prompt.split(instruction).length - 1, 1, 'current-turn instructions appear once');
    assert.equal(prompt.includes(key), false, 'held keys are removed from recovered user input');
    if (!load) assert.equal(prompt.split(followUp).length - 1, 1, 'new pending instructions are preserved exactly once');
  });
}

for (const when of ['placed', 'pending', 'during-approval']) {
  test(`oversized ${when} recovery input fails explicitly before another native prompt`, async (t) => {
    // UTF-8 and the two-space quote prefix count toward the aggregate budget, not just JavaScript string length.
    const budget = 2 * 1024 * 1024;
    const firstText = when === 'placed' ? '🙂'.repeat(budget / 4 + 1) : '.'.repeat(budget / 2);
    const pendingText = '.'.repeat(budget / 2);
    const store = memorySessionStore();
    const recipe = fakeRecipe(scratch(), { script: [{ call: 'lookup' }, { sayLastResult: true }] });
    let ran = 0;
    let waiting = false;
    const tools = [tool('lookup', () => (ran++, 'found'))];
    const first = await openSession(t, recipe, { store, tools, gate: async () => (waiting = true, { park: true }) });
    await first.session.send(firstText);
    await until(() => waiting, 'the call to park');
    first.stop(new Error('the run parked'));
    await first.session.turnEnd().catch(() => undefined);
    if (when === 'pending') {
      const inbox = await openDrive({ writer: await store.open('s1'), signal: new AbortController().signal });
      await inbox.submit({ id: 'more-instructions', kind: 'prompt', text: pendingText });
    }
    const before = fakeEvents(recipe);
    let gates = 0;
    let end;
    if (when === 'during-approval') {
      // The harness's current drive owns incoming submissions. A second drive cannot model an arrival here because
      // each drive deliberately folds only its own writes until the next claim.
      const drive = await openDrive({ writer: await store.open('s1'), signal: new AbortController().signal });
      const harness = acpHarness({ recipe, tools: tools.map(value => bridgeTool(value)), dir: scratch(), gate: async () => {
        gates++;
        await drive.submit({ id: 'more-instructions', kind: 'prompt', text: pendingText });
        return 'allow';
      } });
      t.after(() => harness.close());
      await harness.drive(drive);
      end = (await transcript(store)).filter(entry => entry.type === 'turn').at(-1);
    } else {
      const second = await openSession(t, recipe, { store, tools, gate: async () => (gates++, 'allow') });
      await second.session.recover();
      end = await second.session.turnEnd();
    }
    assert.equal(end.status, 'failed', 'oversized instructions must not silently become a different task');
    assert.match(end.error, /^ACP_RECOVERY_INPUT_LIMIT:/);
    assert.equal(gates, when === 'during-approval' ? 1 : 0, 'known oversized input is refused before recovery approvals');
    assert.equal(ran, when === 'during-approval' ? 1 : 0, 'no extra host effects follow input refusal');
    assert.equal(fakeEvents(recipe).filter(event => event.type === 'prompt').length, before.filter(event => event.type === 'prompt').length, 'no shortened native prompt is sent');
    if (when !== 'during-approval') assert.equal(fakeEvents(recipe).filter(event => event.type === 'start').length, before.filter(event => event.type === 'start').length, 'known oversize starts no native process');
    const turns = (await transcript(store)).filter(entry => entry.type === 'turn');
    assert.equal(turns.at(-1).status, 'failed', 'the failure is durably recorded through the ordinary turn path');
    assert.match(turns.at(-1).error, /^ACP_RECOVERY_INPUT_LIMIT:/);
  });
}

for (const [completedBeforePark, directId] of [[false], [true], [true, 'call_0/read']]) test(`recovery retains the model result bound ${directId ? 'for a direct slash-ID call' : completedBeforePark ? 'already delivered before parking' : 'first delivered after approval'}`, async t => {
  const store = memorySessionStore();
  const result = JSON.stringify({ data: 'result-start ' + '.'.repeat(30_000) + 'outside-the-model-result-bound' });
  let calls = 0, waiting;
  const tools = [tool('lookup', () => (calls++, result)), tool('pause', () => 'continued')];
  const recipe = fakeRecipe(scratch(), { script: [{ call: 'lookup', ...(directId ? { id: directId } : {}) }, ...(completedBeforePark ? [{ call: 'pause' }] : []), { sayLastResult: true }] });
  const first = await openSession(t, recipe, { store, tools, options: { contextWindow: 16_384 }, gate: async call => {
    if (completedBeforePark && call.tool === 'lookup') return 'allow';
    waiting = call; return { park: true };
  } });
  await first.session.send('Read the result once.');
  await until(() => waiting, 'the call to park');
  first.stop(new Error('the run parked'));
  await first.session.turnEnd().catch(() => undefined);
  const second = await openSession(t, recipe, { store, tools,
    options: { contextWindow: completedBeforePark ? 1_000_000 : 16_384 }, gate: async () => 'allow' });
  await second.session.recover();
  assert.equal((await second.session.turnEnd()).status, 'completed');
  assert.equal(calls, 1, 'recovery never repeats the completed lookup');
  assert.equal((await toolEffects(store, 'lookup'))[0].output, result, 'the durable result remains complete');
  const handed = [...first.events, ...second.events].find(event => event.type === 'tool_end' && event.name === 'lookup').result;
  assert.ok(handed.length <= 12_288, 'the 16k model receives at most its per-result share');
  assert.match(handed, /cut to fit this model's context window/);
  const prompt = fakeEvents(recipe).filter(event => event.type === 'prompt').at(-1).text.join('\n');
  assert.ok(prompt.includes(handed.split('\n').map(line => `    ${line}`).join('\n')), 'recovery carries the same delivered text and cut marker');
  assert.equal(prompt.includes('outside-the-model-result-bound'), false, 'raw journal bytes cannot widen a delivered result');
});

test('recovery retains the nested JSON refusal without exposing an excerpt or repeating its tool', async t => {
  const store = memorySessionStore();
  const result = JSON.stringify({ privateExcerpt: 'nested-json-must-not-be-excerpted', data: '.'.repeat(30_000) });
  let calls = 0, waiting, delivered;
  const nested = { ...tool('codemode', async (_args, context) => {
    delivered = (await context.nested.call('lookup', {}, 'read')).text;
    return delivered;
  }, 'safe'), nests: true };
  const tools = [nested, tool('lookup', () => (calls++, result)), tool('pause', () => 'continued')];
  const recipe = fakeRecipe(scratch(), { script: [{ call: 'codemode' }, { call: 'pause' }, { sayLastResult: true }] });
  const first = await openSession(t, recipe, { store, tools, options: { contextWindow: 16_384 }, gate: async call => {
    if (call.tool !== 'pause') return 'allow';
    waiting = call; return { park: true };
  } });
  await first.session.send('Read the result once.');
  await until(() => waiting, 'the later call to park');
  assert.match(delivered, /none of it was handed/);
  first.stop(new Error('the run parked'));
  await first.session.turnEnd().catch(() => undefined);
  const second = await openSession(t, recipe, { store, tools, options: { contextWindow: 1_000_000 }, gate: async () => 'allow' });
  await second.session.recover();
  assert.equal((await second.session.turnEnd()).status, 'completed');
  assert.equal(calls, 1);
  assert.equal((await toolEffects(store, 'lookup'))[0].output, result);
  const prompt = fakeEvents(recipe).filter(event => event.type === 'prompt').at(-1).text.join('\n');
  assert.ok(prompt.includes(delivered), 'the original JSON refusal reaches recovery intact');
  assert.equal(prompt.includes('nested-json-must-not-be-excerpted'), false, 'the raw nested JSON cannot become a recovery excerpt');
});
