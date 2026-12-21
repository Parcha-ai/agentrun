// Exercise the session through the scripted SDK. Hold individual writes or
// host calls so the public projection can be read while a turn still owns it.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { claudeAgentAdapter } from '@parcha/agentrun-harness-claude';
import { fakeAnthropic, fakeSdk } from '@parcha/agentrun-harness-claude/testing';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { holdAppend, journal } from '../../run-adapters/test/session-state-support.mjs';

process.env.AGENTRUN_CLAUDE_AGENT_STANDIN = '1';

async function fixture(t, { tools = [], sdk = {}, remote = false, hold, onEvent } = {}) {
  const sessionsDir = mkdtempSync(join(tmpdir(), 'claude-session-'));
  const store = memorySessionStore();
  const spec = { key: 'step:trace', label: 'trace', system: [], tools, context: 'fresh' };
  const writer = await store.open(spec.key);
  const gate = hold && holdAppend(t, writer, hold);
  const provider = remote && await fakeAnthropic({ reply: () => ({ text: 'done' }) });
  const messages = [];
  const events = [];
  const booked = [];
  let admitted = 0;
  const adapter = claudeAgentAdapter({
    model: 'claude-test',
    provider: { origin: provider ? provider.url : 'https://faux.invalid', credential: () => 'test-only' },
    price: () => 0,
    sessionsDir,
    standIn: { command: process.execPath },
    sdk: fakeSdk({ ...sdk, remoteModel: remote, onMessage: ({ text, priority }) => messages.push([text, priority]) }),
  });
  const sessions = [];
  t.after(async () => {
    gate?.release();
    for (const session of sessions) await session.close();
    if (provider) await provider.close();
    rmSync(sessionsDir, { recursive: true, force: true });
  });
  const open = async () => {
    const session = await adapter.open(spec, {
      store, writer: gate?.writer ?? writer, signal: new AbortController().signal,
      models: {
        beforeRequest: async () => ++admitted,
        afterRequest: async (_usage, ticket) => booked.push(ticket),
      },
      onEvent(event) {
        if (event.type === 'turn_end') events.push(['end', event.status, session.state]);
        if (event.type === 'message_taken') events.push(['taken', ...event.ids]);
        if (event.type === 'tool_end') events.push(['tool', event.name]);
        onEvent?.(event, session);
      },
    });
    sessions.push(session);
    return session;
  };
  return {
    s: await open(), open, events, messages, gate,
    read: () => journal(writer), records: () => writer.read(),
    usage: () => ({ admitted, booked: [...booked] }),
  };
}

const sample = (s) => [s.state, Boolean(s.port('trace'))];
const completed = { status: 'completed' };
const interrupted = { status: 'interrupted' };

test('a second Claude close returns at once while the first drains a placement', async (t) => {
  const { s, gate, events, messages } = await fixture(t, {
    hold: (r) => r.kind === 'kernel.start' && r.data.placed.length > 0,
  });
  assert.deepEqual(sample(s), ['new', true]);
  await s.send('one');
  const result = s.turnEnd();
  await gate.blocked(result);
  assert.deepEqual(sample(s), ['idle', true]);
  const first = s.close();
  const second = s.close();
  const settled = (p) => Promise.race([p.then(() => true), Promise.resolve().then(() => false)]);
  assert.notEqual(first, second);
  assert.equal(await settled(first), false);
  assert.equal(await settled(second), true);
  assert.equal(s.port('trace'), undefined);
  gate.release();
  await Promise.all([first, second]);
  assert.deepEqual(await result, interrupted);
  assert.deepEqual(await s.turnEnd(), interrupted);
  assert.deepEqual(sample(s), ['open_turn', false]);
  await assert.rejects(s.send('late'), /session is closed/);
  await assert.rejects(s.steer('late', 'late'), /session is closed/);
  assert.deepEqual(messages, []);
  assert.deepEqual(events, [['end', 'interrupted', 'open_turn']]);
});

test('turnEnd on reopen returns the last journal result without another submission', async (t) => {
  const { s, open, events, read, messages, records } = await fixture(t);
  await assert.rejects(s.turnEnd(), /no turn is in flight/);
  await s.send('one');
  assert.deepEqual(await s.turnEnd(), completed);
  await s.close();
  const reopened = await open();
  assert.deepEqual(sample(reopened), ['idle', true]);
  assert.deepEqual(await reopened.turnEnd(), completed);
  assert.deepEqual(await reopened.turnEnd(), completed);
  await assert.rejects(reopened.recover(), /no turn to recover/);
  await assert.rejects(reopened.settleOpenTurn(), /no turn to settle/);
  assert.equal(messages.length, 1);
  const prompt = (await records()).find((r) => r.kind === 'kernel.submission').data.id;
  assert.deepEqual(events, [['taken', prompt], ['end', 'completed', 'idle']]);
  assert.deepEqual(await read(), {
    prompts: ['one'], placed: ['one'], pending: [], turns: ['completed'], recovery: false,
  });
});

test('an open turn on reopen hides an older journal result until settlement', async (t) => {
  const { s, gate, open, read, messages } = await fixture(t, {
    hold: (r) => r.kind === 'kernel.submission' && r.data.text === 'second',
  });
  await s.send('first');
  assert.deepEqual(await s.turnEnd(), completed);
  const sending = s.send('second');
  await gate.blocked(sending);
  await s.interrupt();
  gate.release();
  await sending;
  assert.deepEqual(await s.turnEnd(), interrupted);
  await s.close();
  const reopened = await open();
  assert.deepEqual(sample(reopened), ['open_turn', true]);
  await assert.rejects(reopened.turnEnd(), /no turn is in flight/);
  await reopened.settleOpenTurn();
  assert.deepEqual(sample(reopened), ['idle', true]);
  assert.deepEqual(await reopened.turnEnd(), interrupted);
  await assert.rejects(reopened.settleOpenTurn(), /no turn to settle/);
  assert.deepEqual((await read()).turns, ['completed', 'interrupted']);
  assert.equal(messages.length, 1);
});

function heldTool(t) {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  const tool = {
    name: 'save', description: 'Save once.', inputSchema: { type: 'object' }, replay: 'never',
    async call(_args, { signal }) {
      started.resolve(signal);
      await release.promise;
      return { text: 'saved' };
    },
  };
  return { tool, started: started.promise, release: release.resolve };
}

async function placements(f) {
  const rows = await f.records();
  const submitted = rows.filter((r) => r.kind === 'kernel.submission').map((r) => r.data);
  const placed = rows.filter((r) => r.kind === 'kernel.start').flatMap((r) => r.data.placed);
  assert.deepEqual(placed, submitted.map((s) => s.id));
  return submitted.map((s) => [s.kind, s.text]);
}

test('a steer is taken after the tool, a follow-up waits for its own turn and a duplicate id is acknowledged', async (t) => {
  const call = heldTool(t);
  const f = await fixture(t, {
    tools: [call.tool], sdk: { script: ['call save {}'] },
    hold: (r) => r.kind === 'kernel.submission' && r.data.id === 'later',
  });
  await f.s.send('go');
  const first = f.s.turnEnd();
  await call.started;
  await f.s.steer('next', 'now');
  const follow = f.s.steer('last', 'later', 'followUp');
  await f.gate.blocked(follow);
  assert.deepEqual(sample(f.s), ['idle', true]);
  assert.equal(f.events.some((e) => e.includes('now')), false);
  f.gate.release();
  call.release();
  await follow;
  assert.deepEqual(await first, completed);
  assert.deepEqual(await f.s.turnEnd(), completed);
  await f.s.close();
  const reopened = await f.open();
  await reopened.steer('next', 'now');
  assert.deepEqual(await reopened.turnEnd(), completed);
  const prompt = (await f.records()).find((r) => r.kind === 'kernel.submission').data.id;
  assert.deepEqual(f.events, [
    ['taken', prompt], ['tool', 'save'], ['taken', 'now'], ['taken', 'later'],
    ['end', 'completed', 'idle'], ['taken', 'now'],
  ]);
  assert.deepEqual(f.messages, [['go', undefined], ['next', 'next'], ['last', undefined]]);
  assert.deepEqual((await f.read()).turns, ['completed', 'completed']);
  assert.deepEqual(await placements(f), [['prompt', 'go'], ['steer', 'next'], ['followUp', 'last']]);
});

test('a steer at turn_end starts its own turn and retains the new result', async (t) => {
  let next;
  const f = await fixture(t, {
    onEvent(event, session) {
      if (event.type === 'turn_end') next ??= session.steer('second', 'edge');
    },
  });
  await f.s.send('first');
  const first = await f.s.turnEnd();
  await next;
  const last = await f.s.turnEnd();
  assert.notEqual(first, last);
  assert.deepEqual(last, completed);
  assert.equal(await f.s.turnEnd(), last);
  assert.deepEqual(await placements(f), [['prompt', 'first'], ['steer', 'second']]);
  assert.deepEqual(f.events.filter(([kind]) => kind === 'end'), [
    ['end', 'completed', 'idle'], ['end', 'completed', 'idle'],
  ]);
});

test('drainMs refuses new work until the in-flight result is recorded, then recovery books once', async (t) => {
  const call = heldTool(t);
  const f = await fixture(t, { remote: true, tools: [call.tool], sdk: { script: ['call save {}'] } });
  await f.s.send('go');
  const signal = await call.started;
  const pausing = f.s.interrupt({ drainMs: 30_000 });
  const noSend = assert.rejects(f.s.send('late'), /pausing; no new turn/);
  const noSteer = assert.rejects(f.s.steer('later', 'late'), /pausing; no new message/);
  // Give an immediate halt a chance to reach the tool while its outcome
  // is still gated. The drive must wait for the recorded result.
  const during = await f.records();
  const intent = during.find((r) => r.kind === 'kernel.start' && r.data.name === 'tool.save');
  assert.ok(intent);
  assert.equal(during.some((r) => r.kind === 'kernel.end' && r.data.stepId === intent.data.stepId), false);
  assert.equal(signal.aborted, false);
  assert.deepEqual(sample(f.s), ['idle', true]);
  call.release();
  await Promise.all([pausing, noSend, noSteer]);
  assert.deepEqual(await f.s.turnEnd(), interrupted);
  assert.deepEqual(sample(f.s), ['open_turn', true]);
  const rows = await f.records();
  const ends = rows.filter((r) => r.kind === 'kernel.end' && r.data.stepId === intent.data.stepId);
  assert.deepEqual(ends.map((r) => r.data.status), ['completed']);
  assert.deepEqual(f.events.slice(1), [['tool', 'save'], ['end', 'interrupted', 'open_turn']]);
  assert.deepEqual(f.usage(), { admitted: 1, booked: [1] });
  await f.s.recover();
  assert.deepEqual(await f.s.turnEnd(), completed);
  assert.deepEqual(sample(f.s), ['idle', true]);
  assert.deepEqual(f.usage(), { admitted: 2, booked: [1, 2] });
  assert.deepEqual(f.events.slice(3), [['end', 'completed', 'idle']]);
  assert.deepEqual(await f.read(), {
    prompts: ['go'], placed: ['go'], pending: [], turns: ['completed'], recovery: false,
  });
  assert.deepEqual(await placements(f), [['prompt', 'go']]);
});

test('a CLI exit rebuilds the drive from the journal without replaying a never tool', async (t) => {
  let calls = 0;
  const tool = {
    name: 'save', description: 'Save once.', inputSchema: { type: 'object' }, replay: 'never',
    async call() { calls++; return { text: 'saved' }; },
  };
  const launches = [];
  const f = await fixture(t, {
    tools: [tool], remote: true,
    sdk: { script: ['exit-during save {}'], onSystem: (launch) => launches.push(launch.resumed) },
  });
  await f.s.send('go');
  const result = f.s.turnEnd();
  const repeated = f.s.turnEnd();
  assert.deepEqual(await result, completed);
  assert.equal(await repeated, await f.s.turnEnd());
  assert.deepEqual(launches, [false, true]);
  assert.deepEqual(sample(f.s), ['idle', true]);
  assert.deepEqual(f.events.slice(1), [['tool', 'save'], ['end', 'completed', 'idle']]);
  assert.deepEqual(f.usage(), { admitted: 1, booked: [1] });
  assert.deepEqual(await f.read(), {
    prompts: ['go'], placed: ['go'], pending: [], turns: ['completed'], recovery: false,
  });
  assert.equal(calls, 1);
  assert.deepEqual(await placements(f), [['prompt', 'go']]);
});
