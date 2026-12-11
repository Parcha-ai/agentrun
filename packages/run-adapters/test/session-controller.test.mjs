import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as kernel from '@parcha/agentrun-kernel/kernel';

function controller(options = {}) {
  return kernel.createSessionController({
    name: 'test',
    initial: 'new',
    halt: () => {},
    holdsTurn: () => false,
    closeHost: async () => {},
    ...options,
  });
}

test('a turning and draining session still reports idle until the interrupted result', async () => {
  const stops = [];
  const session = controller({ halt: (reason) => stops.push(reason.kind), holdsTurn: () => true });
  const gate = Promise.withResolvers();
  const trace = [];
  const sample = () => trace.push([session.phase, session.state]);
  sample();
  await assert.rejects(session.turnEnd(), /test: no turn is in flight/);
  session.start(async (finish) => {
    await gate.promise;
    finish('open_turn');
    return { status: 'interrupted' };
  });
  sample();
  const result = session.turnEnd();
  const stopping = session.interrupt();
  sample();
  assert.deepEqual(stops, ['interrupted']);
  gate.resolve();
  await stopping;
  sample();
  session.settled();
  sample();
  await session.close();
  sample();
  assert.deepEqual(trace, [
    ['new', 'new'],
    ['turning', 'idle'],
    ['draining', 'idle'],
    ['open_turn', 'open_turn'],
    ['idle', 'idle'],
    ['closed', 'idle'],
  ]);
  assert.deepEqual(await result, { status: 'interrupted' });
  assert.deepEqual(await session.turnEnd(), { status: 'interrupted' });
});

test('close owns one promise and waits for the last turn and warm release before the host', async () => {
  const trace = [];
  const turn = Promise.withResolvers();
  const warm = Promise.withResolvers();
  const releasing = Promise.withResolvers();
  const session = controller({
    halt: (reason) => trace.push(reason.kind),
    releaseWarm: async () => {
      trace.push('release');
      releasing.resolve();
      await warm.promise;
    },
    closeHost: async () => { trace.push('host'); },
  });
  session.start(async (finish) => {
    await turn.promise;
    trace.push('result');
    finish('open_turn');
    return { status: 'interrupted' };
  });
  const closing = session.close();
  assert.strictEqual(session.close(), closing);
  assert.deepEqual(trace, ['closed']);
  turn.resolve();
  await Promise.race([closing, releasing.promise]);
  assert.deepEqual(trace, ['closed', 'result', 'release']);
  assert.equal(session.phase, 'closed');
  assert.equal(session.state, 'open_turn');
  warm.resolve();
  await closing;
  assert.strictEqual(session.close(), closing);
  assert.deepEqual(trace, ['closed', 'result', 'release', 'host']);
});

test('a late finish from the previous turn cannot replace the active result', async () => {
  const session = controller();
  let previous;
  await session.start(async (finish) => {
    previous = finish;
    finish('idle');
    return { status: 'completed' };
  });
  const gate = Promise.withResolvers();
  const current = session.start(async (finish) => {
    await gate.promise;
    finish('idle');
    return { status: 'failed', error: 'disconnected' };
  });
  previous('open_turn');
  assert.strictEqual(session.running, current);
  assert.equal(session.phase, 'turning');
  assert.equal(session.state, 'idle');
  gate.resolve();
  assert.deepEqual(await session.turnEnd(), { status: 'failed', error: 'disconnected' });
  assert.equal(session.phase, 'idle');
});

test('an interrupt after the drive took its restart checkpoint changes its halt epoch', async () => {
  const session = controller({ initial: 'open_turn' });
  const reopening = Promise.withResolvers();
  const resume = Promise.withResolvers();
  session.start(async (finish) => {
    const seen = session.haltEpoch;
    reopening.resolve();
    await resume.promise;
    assert.notEqual(session.haltEpoch, seen);
    finish('open_turn');
    return { status: 'interrupted' };
  });
  await reopening.promise;
  const stopped = session.interrupt();
  resume.resolve();
  await stopped;
  assert.deepEqual(await session.turnEnd(), { status: 'interrupted' });
  assert.equal(session.phase, 'open_turn');
});
