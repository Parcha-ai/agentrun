// letGoAfter: a host call told to stop is waited for HOST_CALL_STOP_MS after its stop, then answered as let go; with no
// stop it is waited for as long as it takes. On a mocked clock.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HOST_CALL_STOP_MS, LET_GO_TEXT, letGoAfter } from '@parcha/agentrun-kernel';

const LET_GO = { text: LET_GO_TEXT, isError: true };
/** Where `promise` stands now: its value, its error, or "pending". */
const state = async (promise) => {
  const pending = Symbol('pending');
  try {
    const value = await Promise.race([promise, Promise.resolve().then(() => Promise.resolve(pending))]);
    return value === pending ? 'pending' : { value };
  } catch (error) {
    return { error: error.message };
  }
};

test('with no stop, a call is waited for however long it takes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const work = Promise.withResolvers();
  const answer = letGoAfter(new AbortController().signal, work.promise, LET_GO);
  t.mock.timers.tick(HOST_CALL_STOP_MS * 10);
  assert.equal(await state(answer), 'pending');
  work.resolve({ text: 'found' });
  assert.deepEqual(await answer, { text: 'found' });
});

test("a call that settles inside the bound after its stop keeps its own answer, or its own error", async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [settle, expected] of [[(w) => w.resolve({ text: 'paid' }), { value: { text: 'paid' } }], [(w) => w.reject(new Error('refused')), { error: 'refused' }]]) {
    const stop = new AbortController();
    const work = Promise.withResolvers();
    const answer = letGoAfter(stop.signal, work.promise, LET_GO);
    stop.abort();
    t.mock.timers.tick(HOST_CALL_STOP_MS - 1);
    settle(work);
    assert.deepEqual(await state(answer), expected);
  }
});

test('a call that ignores its stop is answered as let go at the bound, counted from the stop, and its late answer goes nowhere', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stop = new AbortController();
  const work = Promise.withResolvers();
  const answer = letGoAfter(stop.signal, work.promise, LET_GO);
  t.mock.timers.tick(HOST_CALL_STOP_MS);
  assert.equal(await state(answer), 'pending', 'the bound runs from the stop, not from the call');
  stop.abort();
  t.mock.timers.tick(HOST_CALL_STOP_MS - 1);
  assert.equal(await state(answer), 'pending');
  t.mock.timers.tick(1);
  assert.deepEqual(await answer, LET_GO);
  work.resolve({ text: 'late' });
  assert.deepEqual(await answer, LET_GO);
});

test('a call already stopped when it is asked about is let go at the bound', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const answer = letGoAfter(AbortSignal.abort(), new Promise(() => {}), LET_GO, 1_000);
  t.mock.timers.tick(999);
  assert.equal(await state(answer), 'pending');
  t.mock.timers.tick(1);
  assert.deepEqual(await answer, LET_GO);
});
