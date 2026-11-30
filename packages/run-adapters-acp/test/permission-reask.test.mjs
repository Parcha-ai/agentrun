// A parked shell permission reaches the run when the restarted agent asks for another command.
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test as nodeTest } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { openDrive } from '@parcha/agentrun-kernel/kernel';
import { NativeJournal, placeSubmissions } from '@parcha/agentrun-kernel/process';
import * as acp from '@parcha/agentrun-harness-acp';
import { orderedRequestGate } from '../dist/harness.js';
import { fakeEvents, fakeRecipe, openSession, scratch, streamRecords, tool, transcript, until } from './helpers.mjs';

const test = (name, fn) => nodeTest(name, { timeout: 60_000 }, fn);
const lines = (file) => {
  try {
    return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
  } catch {
    return [];
  }
};
const PARK = { park: true };
const { REASK_LIMIT } = acp;
const REASK_CODE = acp.ACP_CODES.reaskLimit;

/** A Cursor-style fake whose shell step asks `Run ls` first and another command each time it is taken again; `after`,
 *  steps it takes next. While the file `hold` exists, a process it starts is not initialized. */
function reasking(dir, load, after = []) {
  const nativeLog = join(dir, 'native.log');
  const hold = join(dir, 'hold');
  const step = { native: 'execute', title: 'Run ls', input: { command: 'ls' }, retitled: ['Run ls -la', 'Run ls -la /', 'Run pwd', 'Run pwd -P', 'Run id'] };
  const recipe = fakeRecipe(dir, { script: [step, ...after, { sayLastResult: true }], style: 'cursor', load, http: load, nativeLog, tally: join(dir, 'tally'), holdInit: hold });
  return { recipe, nativeLog, hold };
}

/** The first runner: the agent asks, the gate parks, the runner lets the session go. The parked call's id. */
async function parkFirst(t, recipe, store, asked) {
  const first = await openSession(t, recipe, { store, gate: async (call) => (asked.push(call), PARK) });
  await first.session.send('list the folder');
  await until(() => asked.length === 1, 'the gate to be asked');
  first.stop(new Error('the run parked'));
  await first.session.turnEnd().catch(() => undefined);
  return asked[0].callId;
}

const prompts = (recipe) => fakeEvents(recipe).filter((e) => e.type === 'prompt');

for (const load of [true, false]) {
  const how = load ? 'with session/load' : 'without session/load';

  test(`the person's answer is taken before the agent starts again, though it then asks for another command (${how})`, async (t) => {
    const dir = scratch();
    const { recipe, nativeLog } = reasking(dir, load);
    const store = memorySessionStore();
    const asked = [];
    const parked = await parkFirst(t, recipe, store, asked);
    const sentBefore = prompts(recipe).length;

    // The person allowed the parked call; anything else the agent asks waits for them.
    let askedFirstAt;
    const second = await openSession(t, recipe, { store, gate: async (call) => (asked.push(call), askedFirstAt ??= prompts(recipe).length, call.callId === parked ? 'allow' : PARK) });
    second.session.recover().catch(() => undefined);
    await until(() => asked.length === 3, 'the gate to be asked about the parked call, then about the new one');
    second.stop(new Error('the run parked again'));
    await second.session.turnEnd().catch(() => undefined);

    assert.equal(asked[1].callId, parked, 'the parked call is asked about again: its answer is taken');
    assert.equal(askedFirstAt, sentBefore, 'before any prompt reached the agent again');
    assert.equal(asked[1].tool, 'acp_execute');
    assert.deepEqual(asked[1].args, asked[0].args, 'asked about as it was asked first');
    assert.notEqual(asked[2].callId, parked, 'the other command is a call of its own: one approval never allows another command');
    assert.match(asked[2].args.title, /Run ls -la/);
    assert.deepEqual(lines(nativeLog), [], 'nothing ran: the approved command was not asked for, the other one waits');
    const records = await streamRecords(store, 'acp.permission');
    assert.deepEqual(records.filter((r) => r.type === 'answered').map((r) => [r.callId, r.answer]), [[parked, 'allow']], 'the answer is on the record');
    // The agent was told what the person answered, and how to have it run.
    const resumed = prompts(recipe).slice(sentBefore).map((e) => e.text.join('\n')).join('\n');
    assert.match(resumed, /Run ls/);
    assert.match(resumed, /allowed/i);
    assert.ok(resumed.includes('{"command":"ls"}'), `the note carries the request's input, so the agent can ask for it again: ${resumed}`);
  });

  test(`an answer taken by a runner that stopped before its prompt still reaches the agent's note on the next one (${how})`, async (t) => {
    const dir = scratch();
    const { recipe, hold } = reasking(dir, load);
    const store = memorySessionStore();
    const asked = [];
    const parked = await parkFirst(t, recipe, store, asked);
    const sentBefore = prompts(recipe).length;

    // The second runner takes the person's answer and is lost after it is saved; the agent it starts is held before
    // initialize, so nothing reaches it first.
    writeFileSync(hold, '');
    const second = await openSession(t, recipe, { store, gate: async (call) => (asked.push(call), 'allow') });
    second.session.recover().catch(() => undefined);
    await until(async () => (await streamRecords(store, 'acp.permission')).some((r) => r.type === 'answered'), 'the answer to be saved');
    second.stop(new Error('the runner was lost'));
    await second.session.turnEnd().catch(() => undefined);
    rmSync(hold);
    const records = await streamRecords(store, 'acp.permission');
    assert.deepEqual(records.filter((r) => r.type === 'answered').map((r) => [r.callId, r.answer]), [[parked, 'allow']], 'the answer was taken and saved');
    assert.equal(prompts(recipe).length, sentBefore, 'the lost runner sent the agent nothing');

    // The third runner has nothing waiting to settle; the saved answer must still be in what the agent is told.
    const third = await openSession(t, recipe, { store, gate: async (call) => (asked.push(call), PARK) });
    third.session.recover().catch(() => undefined);
    await until(() => prompts(recipe).length > sentBefore, 'a prompt to reach the agent');
    await until(() => asked.length === 3, 'the agent to ask again');
    third.stop(new Error('the run parked again'));
    await third.session.turnEnd().catch(() => undefined);
    const resumed = prompts(recipe).slice(sentBefore).map((e) => e.text.join('\n')).join('\n');
    assert.match(resumed, /allowed it once/, `the saved answer is in the note: ${resumed}`);
    assert.ok(resumed.includes('{"command":"ls"}'), 'with the input the person allowed');
  });

  test(`with no answer yet, a parked permission parks the run again and the agent is not started (${how})`, async (t) => {
    const dir = scratch();
    const { recipe } = reasking(dir, load);
    const store = memorySessionStore();
    const asked = [];
    const parked = await parkFirst(t, recipe, store, asked);
    const before = fakeEvents(recipe).length;

    const second = await openSession(t, recipe, { store, gate: async (call) => (asked.push(call), PARK) });
    second.session.recover().catch(() => undefined);
    await until(() => asked.length === 2, 'the gate to be asked about the parked call');
    second.stop(new Error('the run parked again'));
    await second.session.turnEnd().catch(() => undefined);

    assert.deepEqual(asked.map((c) => c.callId), [parked, parked], 'the same call, asked again, and nothing new');
    assert.deepEqual(fakeEvents(recipe).slice(before).map((e) => e.type), [], 'the agent was not started: no session, no prompt, nothing spent');
  });
}

test(`an agent that asks for another command instead of the approved one ${REASK_LIMIT} times is stopped in words`, async (t) => {
  const dir = scratch();
  const { recipe, nativeLog } = reasking(dir, true);
  const store = memorySessionStore();
  const asked = [];
  await parkFirst(t, recipe, store, asked);
  // Each runner: the person allowed every call asked before; the agent asks for another one, which parks.
  let end;
  let promptsAtLast = 0;
  for (let runner = 0; runner < REASK_LIMIT + 2 && !end; runner++) {
    const allowed = new Set(asked.map((c) => c.callId));
    const count = asked.length;
    promptsAtLast = prompts(recipe).length;
    const next = await openSession(t, recipe, { store, gate: async (call) => (asked.push(call), allowed.has(call.callId) ? 'allow' : PARK) });
    let stopped = false;
    const ended = next.session.recover().then(() => next.session.turnEnd()).then((e) => (stopped ? undefined : (end = e)), () => undefined);
    await until(() => end || asked.length > count + 1, 'the run to park again or end');
    if (end) break;
    stopped = true;
    next.stop(new Error('the run parked again'));
    await ended;
  }
  assert.ok(end, `the turn ended: ${JSON.stringify(asked.map((c) => c.args.title))}`);
  assert.equal(end.status, 'failed');
  assert.match(end.error ?? '', new RegExp(`^${REASK_CODE}: `));
  assert.match(end.error, /Run ls/, 'it names the command the person approved');
  assert.deepEqual(lines(nativeLog), [], 'no command ran on another command\'s approval');
  // Ended on the resume, before the agent started again: a park commits the run parked, so the limit never answers one.
  assert.equal(prompts(recipe).length, promptsAtLast, 'the last runner sent the agent nothing');
  assert.deepEqual(fakeEvents(recipe).filter((e) => e.type === 'permission' && e.kind === 'reject_once'), [], 'no request was refused at the protocol');
  const records = await streamRecords(store, 'acp.permission');
  assert.equal(records.filter((r) => r.type === 'reasked').length, REASK_LIMIT, 'each counted ask parked');
});

test('a message sent while the run waited at the limit still reaches the agent, as a turn of its own', async (t) => {
  const dir = scratch();
  const { recipe } = reasking(dir, true);
  const store = memorySessionStore();
  const asked = [];
  await parkFirst(t, recipe, store, asked);
  // REASK_LIMIT runners: each allows what was asked before; the agent asks for another command, which parks.
  for (let runner = 0; runner < REASK_LIMIT; runner++) {
    const allowed = new Set(asked.map((c) => c.callId));
    const count = asked.length;
    const next = await openSession(t, recipe, { store, gate: async (call) => (asked.push(call), allowed.has(call.callId) ? 'allow' : PARK) });
    next.session.recover().catch(() => undefined);
    await until(() => asked.length > count + 1, 'the run to park again');
    next.stop(new Error('the run parked again'));
    await next.session.turnEnd().catch(() => undefined);
  }
  // The person answers the last park and sends new instructions; the resume ends the old turn at the limit.
  const allowed = new Set(asked.map((c) => c.callId));
  const before = prompts(recipe).length;
  const last = await openSession(t, recipe, { store, gate: async (call) => (asked.push(call), allowed.has(call.callId) ? 'allow' : PARK) });
  await last.session.send('then print the date');
  await until(() => prompts(recipe).slice(before).some((e) => e.text.join('\n').includes('then print the date')), 'the new message to reach the agent');
  last.stop(new Error('done'));
  await last.session.turnEnd().catch(() => undefined);
  const sent = prompts(recipe).slice(before).map((e) => e.text.join('\n'));
  assert.ok(sent.every((text) => !text.includes('[Recovery]')), `the ended turn is not recovered: ${JSON.stringify(sent)}`);
  const entries = await transcript(store);
  assert.ok(entries.some((e) => e.type === 'turn' && e.status === 'failed' && new RegExp(`^${REASK_CODE}: `).test(e.error ?? '')), 'the old turn ended at the limit, in words');
});

for (const load of [true, false]) {
  test(`other commands the tool's setting allows without parking never count toward ${REASK_LIMIT} (${load ? 'with' : 'without'} session/load)`, async (t) => {
    const dir = scratch();
    const after = [{ native: 'execute', title: 'Run cat a', input: { command: 'cat a' } }, { native: 'execute', title: 'Run cat b', input: { command: 'cat b' } }];
    const { recipe, nativeLog } = reasking(dir, load, after);
    const store = memorySessionStore();
    const asked = [];
    await parkFirst(t, recipe, store, asked);
    // The person allowed the parked `ls`; the tool is set to allow, so every other command is allowed with no park.
    const second = await openSession(t, recipe, { store, gate: async (call) => (asked.push(call), 'allow') });
    await second.session.recover();
    const end = await second.session.turnEnd();
    assert.notEqual(end.status, 'failed', `a working turn is not cut: ${end.error}`);
    assert.doesNotMatch(end.error ?? '', new RegExp(REASK_CODE));
    assert.deepEqual(lines(nativeLog), ['Run ls -la', 'Run cat a', 'Run cat b'], 'each command allowed by the setting ran');
  });
}

test('an allow-once is used once: the same request from a later agent process asks the gate again', async (t) => {
  const dir = scratch();
  const nativeLog = join(dir, 'native.log');
  const recipe = fakeRecipe(dir, { script: [{ native: 'execute', title: 'Run ls', input: { command: 'ls' } }, { hang: true }], style: 'cursor', load: false, http: false, nativeLog });
  const store = memorySessionStore();
  const asked = [];
  // The person allows `ls` once; it runs; the runner is lost mid-turn.
  const first = await openSession(t, recipe, { store, gate: async (call) => (asked.push(call), 'allow') });
  await first.session.send('list the folder');
  await until(() => lines(nativeLog).length === 1 && fakeEvents(recipe).some((e) => e.type === 'hang'), 'ls to run and the model to hang');
  first.stop(new Error('the runner was lost'));
  await first.session.turnEnd().catch(() => undefined);

  // The next process's agent, started without its session, asks for `ls` again: a new card, not the old allow.
  const second = await openSession(t, recipe, { store, gate: async (call) => (asked.push(call), PARK) });
  second.session.recover().catch(() => undefined);
  await until(() => asked.length === 2 || lines(nativeLog).length === 2, 'the gate to be asked again, or ls to run again');
  second.stop(new Error('the run parked'));
  await second.session.turnEnd().catch(() => undefined);
  assert.deepEqual(lines(nativeLog), ['Run ls'], 'ls ran once, on its one allow');
  assert.equal(asked.length, 2, 'the gate was asked about the second ls');
  assert.notEqual(asked[1].callId, asked[0].callId, 'under a call of its own');
});

/** A committed journal made by the real batch writer, before an adapter resumes it. */
async function parkedJournal(store) {
  const drive = await openDrive({ writer: await store.open('s1'), signal: new AbortController().signal });
  await drive.submit({ id: 'turn-one', kind: 'prompt', text: 'read the approved files' });
  await placeSubmissions(drive, drive.pending());
  return { drive, journal: new NativeJournal(drive) };
}

const nativeAsk = (callId) => ({ type: 'asked', callId, kind: 'read', title: callId, input: { path: callId } });
const hostAsk = (callId) => ({ type: 'seen', callId, tool: 'lookup', args: { q: callId } });

for (const history of ['ordered-batch', 'legacy-separated', 'stale-legacy-batch']) {
  test(`mixed sibling recovery follows gate order with ${history}`, async (t) => {
    const store = memorySessionStore();
    const { drive, journal } = await parkedJournal(store);
    if (history === 'stale-legacy-batch') {
      journal.append('acp.permission', nativeAsk('old-a'));
      journal.append('acp.call', hostAsk('old-b'));
      journal.append('acp.permission', nativeAsk('old-c'));
      await journal.flush();
      journal.message({ type: 'turn', status: 'failed', error: 'previous turn ended' });
      await journal.flush();
      await drive.submit({ id: 'turn-two', kind: 'prompt', text: 'read the next approved files' });
      await placeSubmissions(drive, drive.pending());
    }
    // Synchronous appends share one actual batch: its native stream contains A/C, its host stream B.
    for (const [kind, callId] of [['permission', 'A'], ['call', 'B'], ['permission', 'C']]) {
      journal.append(`acp.${kind}`, kind === 'permission' ? nativeAsk(callId) : hostAsk(callId));
      if (history === 'legacy-separated') await journal.flush();
      else journal.append('acp.request', { kind, callId });
    }
    await journal.flush();
    const gates = [], effects = [];
    const recipe = fakeRecipe(scratch(), { script: [{ say: 'done' }] });
    const next = await openSession(t, recipe, { store, tools: [tool('lookup', args => (effects.push(args.q), 'found'))], gate: async call => {
      gates.push(call.callId);
      return call.callId === 'C' ? PARK : 'allow';
    } });
    const recovering = next.session.recover().catch(() => undefined);
    await until(() => gates.includes('C'), 'the last sibling to reach its gate');
    next.stop(new Error('the last sibling still needs a decision'));
    await recovering;
    assert.deepEqual(gates, ['A', 'B', 'C'], 'the host sibling is not hidden behind a later native ask');
    assert.deepEqual(effects, ['B'], 'the approved host sibling runs exactly once before the later park');
    assert.deepEqual(fakeEvents(recipe), [], 'recovery settles approvals before starting any native process');
  });
}

test('a legacy mixed batch without recoverable sibling order ends before any gate, effect or model', async (t) => {
  const store = memorySessionStore();
  const { journal } = await parkedJournal(store);
  journal.append('acp.permission', nativeAsk('A'));
  journal.append('acp.call', hostAsk('B'));
  journal.append('acp.permission', nativeAsk('C'));
  await journal.flush();
  const gates = [], effects = [];
  const recipe = fakeRecipe(scratch(), { script: [{ say: 'done' }] });
  const next = await openSession(t, recipe, { store, tools: [tool('lookup', args => (effects.push(args.q), 'found'))], gate: async call => (gates.push(call.callId), 'allow') });
  await next.session.recover();
  const end = await next.session.turnEnd();
  assert.equal(end.status, 'failed');
  assert.match(end.error, /^ACP_RECOVERY_ORDER: /);
  assert.deepEqual(gates, []);
  assert.deepEqual(effects, []);
  assert.deepEqual(fakeEvents(recipe), []);
  await assert.rejects(next.session.recover(), /there is no turn to recover/);
  assert.deepEqual(gates, [], 'a stale replay of the ended legacy turn cannot re-open its approvals');
  assert.deepEqual(effects, []);
});

test('settling the final native reask ends recovery before a later approved host effect', async (t) => {
  const store = memorySessionStore();
  const { journal } = await parkedJournal(store);
  journal.append('acp.permission', nativeAsk('original'));
  journal.append('acp.permission', { type: 'answered', callId: 'original', answer: 'allow', settled: true, turn: 'turn-one' });
  for (let n = 1; n <= REASK_LIMIT; n++) {
    const callId = `replacement-${n}`;
    journal.append('acp.permission', nativeAsk(callId));
    journal.append('acp.permission', { type: 'reasked', callId, instead: 'original', turn: 'turn-one' });
    journal.append('acp.request', { kind: 'permission', callId });
    if (n < REASK_LIMIT) journal.append('acp.permission', { type: 'answered', callId, answer: 'allow', settled: true, turn: 'turn-one' });
  }
  await journal.flush();
  journal.append('acp.call', hostAsk('later-host'));
  journal.append('acp.request', { kind: 'call', callId: 'later-host' });
  await journal.flush();
  const gates = [], effects = [];
  const recipe = fakeRecipe(scratch(), { script: [{ say: 'done' }] });
  const next = await openSession(t, recipe, { store, tools: [tool('lookup', args => (effects.push(args.q), 'found'))], gate: async call => (gates.push(call.callId), 'allow') });
  await next.session.recover();
  const end = await next.session.turnEnd();
  assert.equal(end.status, 'failed');
  assert.match(end.error, /^ACP_REASK_LIMIT: /);
  assert.deepEqual(gates, [`replacement-${REASK_LIMIT}`], 'the terminal native decision stops recovery immediately');
  assert.deepEqual(effects, []);
  assert.deepEqual(fakeEvents(recipe), []);
});


test('an ordered turn recovers published native gates before a host call that only reached the mutex queue', async (t) => {
  const store = memorySessionStore();
  const { journal } = await parkedJournal(store);
  journal.append('acp.request', { kind: 'begin', turn: 'turn-one' });
  journal.append('acp.call', hostAsk('queued-host'));
  journal.append('acp.permission', nativeAsk('published-native'));
  journal.append('acp.request', { kind: 'permission', callId: 'published-native' });
  await journal.flush();
  const gates = [], effects = [];
  const recipe = fakeRecipe(scratch(), { script: [{ say: 'done' }] });
  const tools = [tool('lookup', args => (effects.push(args.q), 'found'))];
  const first = await openSession(t, recipe, { store, tools, gate: async call => (gates.push(call.callId), PARK) });
  const recovering = first.session.recover().catch(() => undefined);
  await until(() => gates.length > 0, 'the published gate to be asked again');
  first.stop(new Error('the person has not answered'));
  await recovering;
  await first.session.close();
  assert.deepEqual(gates, ['published-native']);
  assert.deepEqual(effects, []);
  assert.deepEqual(fakeEvents(recipe), []);
  const second = await openSession(t, recipe, { store, tools, gate: async call => (gates.push(call.callId), 'allow') });
  await second.session.recover();
  assert.equal((await second.session.turnEnd()).status, 'completed');
  assert.deepEqual(gates, ['published-native', 'published-native', 'queued-host'], 'the saved recovery order survives another park');
  assert.deepEqual(effects, ['queued-host']);
});


for (const kinds of [['permission', 'call'], ['call', 'permission']]) {
  for (const cancel of [false, true]) test(`raw gate publication keeps ${kinds.join(' then ')} order${cancel ? ' and cancels queued publication' : ' without waiting for a parked decision'}`, async () => {
    const store = memorySessionStore();
    const { journal } = await parkedJournal(store);
    const stop = new AbortController(), firstEntered = Promise.withResolvers(), release = Promise.withResolvers();
    const published = [], entered = [];
    const raw = orderedRequestGate(journal, async call => {
      entered.push(call.callId);
      if (call.callId === 'first') { firstEntered.resolve(); await release.promise; }
      published.push(call.callId);
      return PARK;
    }, stop.signal);
    const first = raw(kinds[0], { callId: 'first', tool: 'read', args: {} });
    const second = raw(kinds[1], { callId: 'second', tool: 'read', args: {} });
    const settled = Promise.allSettled([first, second]);
    await firstEntered.promise;
    await journal.flush();
    await new Promise(resolve => setImmediate(resolve));
    const before = [...entered];
    if (cancel) stop.abort(new Error('the drive stopped'));
    else release.resolve();
    const outcomes = await settled;
    release.resolve();
    assert.deepEqual(before, ['first'], 'a later asynchronous gate cannot publish ahead of its predecessor');
    if (cancel) {
      assert.deepEqual(outcomes.map(outcome => outcome.status), ['rejected', 'rejected'], 'cancellation drains the queue without waiting for the in-flight gate answer');
      assert.deepEqual(entered, ['first'], 'a queued gate cannot publish after cancellation');
      assert.deepEqual((await streamRecords(store, 'acp.request')).map(record => record.callId), ['first'], 'the aborted queued request is not recorded as published');
    } else {
      assert.deepEqual(published, ['first', 'second']);
      assert.deepEqual(outcomes.map(outcome => outcome.value), [PARK, PARK], 'parked decisions are not awaited inside the queue');
      assert.deepEqual((await streamRecords(store, 'acp.request')).map(record => record.callId), published);
    }
  });
}


test('own-request aborts return promptly without releasing an in-flight publication ahead of live siblings', async () => {
  const store = memorySessionStore();
  const { journal } = await parkedJournal(store);
  const firstStop = new AbortController(), secondStop = new AbortController();
  const firstEntered = Promise.withResolvers(), release = Promise.withResolvers();
  const entered = [], published = [];
  const raw = orderedRequestGate(journal, async call => {
    entered.push(call.callId);
    if (call.callId === 'first') { firstEntered.resolve(); await release.promise; }
    published.push(call.callId);
    return PARK;
  }, new AbortController().signal);
  const first = raw('permission', { callId: 'first', tool: 'read', args: {} }, firstStop.signal);
  const second = raw('call', { callId: 'aborted-queued', tool: 'read', args: {} }, secondStop.signal);
  const third = raw('permission', { callId: 'live-sibling', tool: 'read', args: {} });
  const cancelled = Promise.allSettled([first, second]);
  await firstEntered.promise;
  firstStop.abort(new Error('the first connection closed'));
  secondStop.abort(new Error('the queued request was withdrawn'));
  assert.deepEqual((await cancelled).map(outcome => outcome.status), ['rejected', 'rejected']);
  await new Promise(resolve => setImmediate(resolve));
  const before = [...entered];
  release.resolve();
  assert.deepEqual(await third, PARK);
  assert.deepEqual(before, ['first'], 'request cancellation cannot let another publication overtake the actual in-flight gate');
  assert.deepEqual(published, ['first', 'live-sibling']);
  assert.deepEqual((await streamRecords(store, 'acp.request')).map(record => record.callId), published, 'the withdrawn queued call never reaches the journal or gate');
});
