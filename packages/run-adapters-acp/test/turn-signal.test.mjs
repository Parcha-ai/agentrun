// A call's signal after its answer. The adapter aborts the turn's own signal once the prompt is over: after a prompt that
// was answered well an answered call's signal stays as it was, so a host does not take its caller for gone. After any
// other end it is aborted.
import assert from 'node:assert/strict';
import { test as nodeTest } from 'node:test';
import { fakeEvents, fakeRecipe, openSession, scratch, tool, until } from './helpers.mjs';

const test = (name, fn) => nodeTest(name, { timeout: 60_000 }, fn);
const note = { call: 'note' };

async function signalAfter(t, script, { maxToolCalls = 50, interrupt = false, status }) {
  const dir = scratch();
  const recipe = fakeRecipe(dir, { script, askMcp: false }, { billing: { kind: 'plan', maxTurns: 50, maxToolCalls } });
  let signal;
  const { session } = await openSession(t, recipe, { tools: [tool('note', (_args, context) => ((signal ??= context.signal), 'noted'))] });
  await session.send('go');
  if (interrupt) {
    await until(() => fakeEvents(recipe).some((event) => event.type === 'hang'), 'the agent waiting');
    await session.interrupt();
  }
  const end = await session.turnEnd();
  assert.equal(end.status, status, end.error);
  return signal.aborted;
}

test('a turn answered well leaves an answered call\'s signal unaborted', async (t) => {
  assert.equal(await signalAfter(t, [note, { say: 'done' }], { status: 'completed' }), false);
});

test('an interrupt aborts an answered call\'s signal', async (t) => {
  assert.equal(await signalAfter(t, [note, { hang: true }], { interrupt: true, status: 'interrupted' }), true);
});

test('an agent that dies in the turn aborts an answered call\'s signal', async (t) => {
  assert.equal(await signalAfter(t, [note, { die: true }], { status: 'failed' }), true);
});

test('a turn past the plan\'s tool-call limit aborts an answered call\'s signal', async (t) => {
  assert.equal(await signalAfter(t, [note, note], { maxToolCalls: 1, status: 'failed' }), true);
});
