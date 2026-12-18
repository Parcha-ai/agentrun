import assert from 'node:assert/strict';
import { watch } from 'node:fs';
import { dirname } from 'node:path';
import { test } from 'node:test';
import { SessionHalt } from '@parcha/agentrun-kernel/kernel';
import { acpAdapter } from '@parcha/agentrun-harness-acp';
import { journal, observe, phases } from '../../run-adapters/test/session-state-support.mjs';
import { CALL_STOP_MS } from '../dist/harness.js';
import { fakeEvents, fakeRecipe, openSession, scratch, streamRecords, tool, toolEffects } from './helpers.mjs';

function placementGate(t) {
  const { countFile, ...recipe } = fakeRecipe(scratch(), { script: [{ say: 'first' }, { say: 'second' }] });
  return observe(t, acpAdapter({ recipe, sessionsDir: scratch() }));
}

test('ACP exposes the three public states through all six phases without a host port', async (t) => {
  const { session, events, read, blocked, release } = await placementGate(t);
  const trace = [];
  const sample = () => trace.push([session.state, typeof session.port]);
  sample();
  await assert.rejects(session.turnEnd(), /acp: no turn is in flight/);
  await assert.rejects(session.recover(), /acp: there is no turn to recover/);
  await assert.rejects(session.settleOpenTurn(), /acp: there is no turn to settle/);

  await session.send('one');
  const result = session.turnEnd();
  await blocked(result);
  sample();
  const stopping = session.interrupt();
  sample();
  release();
  await stopping;
  assert.deepEqual(await result, { status: 'interrupted' });
  sample();
  await session.settleOpenTurn();
  sample();
  await session.close();
  sample();

  assert.equal(trace.length, phases.length);
  for (const [i, [phase, event, state]] of phases.entries()) {
    assert.deepEqual(trace[i], [state, 'undefined'], `${phase} after ${event}`);
  }
  assert.deepEqual(events, [['submit', 'one'], ['place', 'one'], ['end', 'interrupted']]);
  assert.deepEqual(await read(), {
    prompts: ['one'], placed: ['one'], pending: [], turns: ['interrupted'], recovery: false,
  });
});

test('idle during placement still makes the next ACP prompt wait for the result', async (t) => {
  const { session, events, read, blocked, release } = await placementGate(t);
  await session.send('one');
  const first = session.turnEnd();
  await blocked(first);
  assert.equal(session.state, 'idle');
  const again = session.turnEnd();
  const second = session.send('two');
  release();
  await second;
  for (const result of [first, again, session.turnEnd()]) {
    assert.deepEqual(await result, { status: 'completed' });
  }
  assert.deepEqual(await session.turnEnd(), { status: 'completed' });
  assert.deepEqual(events, [
    ['submit', 'one'], ['place', 'one'], ['end', 'completed'],
    ['submit', 'two'], ['place', 'two'], ['end', 'completed'],
  ]);
  assert.deepEqual(await read(), {
    prompts: ['one', 'two'], placed: ['one', 'two'], pending: [], turns: ['completed', 'completed'], recovery: false,
  });
});

test('ACP close during placement still reports the owed turn once and keeps admission closed', async (t) => {
  const { session, events, read, blocked, release } = await placementGate(t);
  await session.send('go');
  const owed = session.turnEnd();
  await blocked(owed);
  const closing = session.close();
  await assert.rejects(session.send('during close'), /acp: the session is closed/);
  release();
  await closing;
  assert.deepEqual(await owed, { status: 'interrupted' });
  assert.deepEqual(await session.turnEnd(), { status: 'interrupted' });
  assert.equal(session.state, 'open_turn');
  await assert.rejects(session.recover(), /acp: the session is closed/);
  await assert.rejects(session.settleOpenTurn(), /acp: the session is closed/);
  await assert.rejects(session.send('after close'), /acp: the session is closed/);
  assert.deepEqual(events, [['submit', 'go'], ['place', 'go'], ['end', 'interrupted']]);
  assert.deepEqual(await read(), {
    prompts: ['go'], placed: ['go'], pending: [], turns: [], recovery: true,
  });
});

test('current behaviour: a second ACP close returns at once', async (t) => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const recipe = fakeRecipe(scratch(), { script: [{ say: 'done' }] }, { billing: { kind: 'proxy' } });
  const closes = [];
  const proxy = async () => ({
    env: {},
    async close() {
      closes.push('closing');
      entered.resolve();
      await release.promise;
      closes.push('closed');
    },
  });
  const { session } = await openSession(t, recipe, { options: { proxy } });
  await session.send('go');
  assert.deepEqual(await session.turnEnd(), { status: 'completed' });
  const first = session.close();
  const finished = first.then(() => closes.push('first returned'));
  try {
    await Promise.race([entered.promise, finished]);
    const second = session.close();
    assert.notStrictEqual(second, first);
    // A resolved promise wins this race even with harness.close still blocked.
    assert.equal(await Promise.race([second.then(() => 'returned'), Promise.resolve().then(() => 'pending')]), 'returned');
    await assert.rejects(session.send('late'), /acp: the session is closed/);
    assert.deepEqual(closes, ['closing']);
  } finally {
    release.resolve();
    await finished;
  }
  assert.deepEqual(closes, ['closing', 'closed', 'first returned']);
});

// Subscribe before asking the fake to act. Its count file is append-only,
// so one notification can cover several writes.
function agentEvent(t, recipe, type) {
  const reached = Promise.withResolvers();
  const watcher = watch(dirname(recipe.countFile), () => {
    if (fakeEvents(recipe).some((event) => event.type === type)) reached.resolve();
  });
  t.after(() => watcher.close());
  return reached.promise;
}

async function heldTool(t, ignoreCancel) {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const trace = [];
  const slow = tool('slow', async (_, { signal }) => {
    signal.addEventListener('abort', () => trace.push('stop tool'), { once: true });
    started.resolve();
    await release.promise;
    trace.push('tool returned');
    return 'done';
  });
  const recipe = fakeRecipe(scratch(), {
    script: [{ call: 'slow' }, { hang: true }], keepMcpOnCancel: true, askMcp: false, ignoreCancel,
  });
  t.after(() => release.resolve());
  const { session, store } = await openSession(t, recipe, { tools: [slow] });
  await session.send('go');
  const result = session.turnEnd();
  await Promise.race([started.promise, result.then(() => assert.fail('tool never started'))]);
  return { session, store, trace, recipe, result, release: release.resolve };
}

test('a cooperative session/cancel drains the running tool before interrupt returns', async (t) => {
  const { session, store, trace, recipe, result, release } = await heldTool(t, false);
  const draining = Promise.withResolvers();
  // Control both deadlines. The agent has answered cancelled when the harness
  // starts waiting for its outstanding tool calls.
  const original = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms === 3_000) return;
    if (ms === CALL_STOP_MS) return draining.resolve();
    return original(fn, ms, ...args);
  });
  const stopping = session.interrupt().then(() => trace.push('interrupt returned'));
  await Promise.race([draining.promise, stopping]);
  assert.deepEqual(trace, ['stop tool']);
  assert.equal(fakeEvents(recipe).filter((e) => e.type === 'cancel').length, 1);
  release();
  await stopping;
  assert.deepEqual(trace, ['stop tool', 'tool returned', 'interrupt returned']);
  assert.deepEqual(await result, { status: 'interrupted' });
  assert.equal(session.state, 'open_turn');
  assert.deepEqual((await streamRecords(store, 'acp.call')).map((r) => r.type), ['seen', 'answered']);
});

test('session/cancel reaches the agent before a fallback halt', async (t) => {
  const { session, trace, recipe, result, release } = await heldTool(t, true);
  const deadline = Promise.withResolvers();
  const original = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms === 3_000) return deadline.resolve(fn);
    return original(fn, ms, ...args);
  });
  const abort = AbortController.prototype.abort;
  t.mock.method(AbortController.prototype, 'abort', function (reason) {
    if (reason instanceof SessionHalt) {
      trace.push(reason.kind);
      release();
    }
    return abort.call(this, reason);
  });
  // Observe the notification at the other end of the pipe before advancing
  // the interrupt deadline. The fake deliberately ignores the request.
  const cancelled = agentEvent(t, recipe, 'cancel');
  const stopping = session.interrupt();
  const ready = Promise.all([cancelled, deadline.promise]);
  const [, expire] = await Promise.race([ready, stopping.then(() => assert.fail('no cancellation grace period'))]);
  assert.deepEqual(trace, ['stop tool']);
  trace.push('session/cancel');
  expire();
  await stopping;
  assert.deepEqual(trace, ['stop tool', 'session/cancel', 'interrupted', 'tool returned']);
  assert.deepEqual(await result, { status: 'interrupted' });
  assert.equal(session.state, 'open_turn');
});

test('a fresh ACP session recovers a completed tool from the journal without replay', async (t) => {
  let calls = 0;
  const tools = [tool('once', () => `receipt-${++calls}`)];
  const recipe = fakeRecipe(scratch(), { script: [{ call: 'once' }, { hang: true }], load: false });
  const { session, store, io } = await openSession(t, recipe, { tools });
  const hung = agentEvent(t, recipe, 'hang');
  await session.send('go');
  await Promise.race([hung, session.turnEnd().then(() => assert.fail('expected the agent to wait'))]);
  await session.interrupt();
  assert.deepEqual(await session.turnEnd(), { status: 'interrupted' });
  await session.close();
  assert.deepEqual(await journal(io.writer), {
    prompts: ['go'], placed: ['go'], pending: [], turns: [], recovery: true,
  });

  const resumed = fakeRecipe(scratch(), { script: [{ call: 'once' }, { sayLastResult: true }], load: false });
  const next = await openSession(t, resumed, { store, tools });
  assert.equal(next.session.state, 'open_turn');
  await next.session.recover();
  assert.deepEqual(await next.session.turnEnd(), { status: 'completed' });
  assert.equal(next.session.state, 'idle');
  assert.equal(calls, 1);
  assert.equal((await toolEffects(store, 'once')).length, 1);
  assert.deepEqual(next.events.filter((e) => e.type === 'text').map((e) => e.delta), ['receipt-1']);
  assert.deepEqual(await journal(next.io.writer), {
    prompts: ['go'], placed: ['go'], pending: [], turns: ['completed'], recovery: false,
  });
});
