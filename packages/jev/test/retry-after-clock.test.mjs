import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

// The runner's waits on node's timer clock, which this file fakes: a wait is then exactly the time ticked, never a wall-clock
// reading. Wall time and the timer clock are floored to the millisecond separately, so a real 1000 ms timer can read as 999
// ms of Date.now. The fake is enabled before the runner is imported, because it binds node:timers/promises' setTimeout
// when it loads; node runs each test file in a process of its own, so no other file sees it.
mock.timers.enable({ apis: ['setTimeout', 'Date'] });
const { createJevRunner, JevError } = await import('../dist/index.js');

const questions = { urgent: { type: 'noul', instructions: 'Is action urgent?' } };
const answers = { urgent: { type: 'noul', noul: 0.9 } };
const params = { label: 'test', kind: 'judge', state: { ticket: 'Invoice issue' }, questions };
const response = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const settings = { apiKey: 'fake-test-key', baseURL: 'https://fake.invalid/gateway', retryBaseMs: 10, retryMaxMs: 20 };
// Each fetch is answered by the next entry; the count of calls is kept.
const scripted = answersInOrder => {
  const t = { calls: 0, fetch: async () => { t.calls += 1; return answersInOrder[Math.min(t.calls, answersInOrder.length) - 1](); } };
  return t;
};
// Lets the runner run every step that does not wait on a timer: the answer read, the retry decision, the next fetch.
const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve)); };
// One Retry-After of 1 s: no retry 1 ms before it, the retry at it.
const waitsOneSecond = async (t, before) => {
  mock.timers.tick(999);
  await settle();
  assert.equal(t.calls, before, `no retry 999 ms into a 1000 ms Retry-After (call ${before})`);
  mock.timers.tick(1);
  await settle();
  assert.equal(t.calls, before + 1, `the retry is sent at 1000 ms (call ${before + 1})`);
};

test('a 429 with Retry-After in seconds waits that long, past the backoff, then succeeds', async () => {
  const t = scripted([() => response({}, 429, { 'retry-after': '1' }), () => response({ answers })]);
  const done = createJevRunner({ ...settings, fetch: t.fetch })(params);
  await settle();
  assert.equal(t.calls, 1);
  await waitsOneSecond(t, 1);
  assert.deepEqual((await done).answers, answers);
  assert.equal(t.calls, 2);
});

test('a persistent 429 waits Retry-After before every retry and gives up as today at maxAttempts', async () => {
  const t = scripted([() => response({}, 429, { 'retry-after': '1' })]);
  const done = createJevRunner({ ...settings, maxAttempts: 3, fetch: t.fetch })(params);
  const gaveUp = assert.rejects(done, error => {
    assert.ok(error instanceof JevError);
    assert.equal(error.code, 'http');
    assert.equal(error.status, 429);
    assert.equal(error.attempts, 3);
    assert.equal(error.message, 'Jev returned HTTP 429.');
    return true;
  });
  await settle();
  assert.equal(t.calls, 1);
  await waitsOneSecond(t, 1);
  await waitsOneSecond(t, 2);
  await gaveUp;
  assert.equal(t.calls, 3);
});
