// Every line a session's model proxy logs names the session its host named (peers.session): a runner holds many sessions'
// proxies in one process, and a line without it (a request that did not complete, an input bound, a refusal) can't be
// told from another run's. A request that did not complete also says what ended it: the proxy's stall bound (a provider
// gone silent), its client (a stop of its own), or an error on the way (a provider that failed mid-answer), which can read
// alike in the error's words. No network: the provider is a scripted fetch.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { startModelProxy } from '@parcha/agentrun-kernel/host';

const KEY = 'session-key-for-tests';
const SESSION = 'run:session-under-test';
const policy = {
  id: 'test',
  routes: [{ method: 'POST', path: '/v1/test' }],
  keyOf: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
  authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
  apply: (body) => ({ ...body, model: 'session-model' }),
  usageOf: () => ({ input: 7, output: 2, cacheRead: 0 }),
};
const encoder = new TextEncoder();

/** A proxy whose provider answers each request with `answer(signal)` (a stream's start), logging into `logged`. */
async function proxy(t, answer, extra = {}) {
  const logged = [];
  const fetch = async (_url, init) => {
    const body = new ReadableStream({ start: (controller) => answer(controller, init.signal) });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const p = await startModelProxy({
    policy, model: 'session-model', origin: 'https://provider.invalid', credential: () => 'provider-secret',
    hooks: { beforeRequest: async () => ({ turn: 1 }), afterRequest: async () => {} }, price: () => 0.001,
    log: (message, detail) => logged.push({ message, ...detail }), fetch, ...extra,
  }, KEY);
  t.after(() => p.close());
  return { p, logged };
}

/** Sends one paid request; resolves with its status and text, or with what it read when `leaveAfterFirst` drops it. */
function send(url, { path = '/v1/test', leaveAfterFirst = false } = {}) {
  const { hostname, port } = new URL(url);
  return new Promise((resolve) => {
    const req = request({ host: hostname, port, method: 'POST', path, headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, (res) => {
      let text = '';
      res.on('data', (chunk) => {
        text += chunk;
        if (leaveAfterFirst) { req.destroy(); resolve({ status: res.statusCode, text, left: true }); }
      });
      res.on('end', () => resolve({ status: res.statusCode, text }));
      res.on('error', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', () => resolve({ status: 0, text: '' }));
    req.end(JSON.stringify({ model: 'session-model', input: 'hello' }));
  });
}

async function until(ready, what, ms = 5_000) {
  for (const end = Date.now() + ms; !ready(); await new Promise((resolve) => setTimeout(resolve, 5))) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
  }
}

const incomplete = (logged) => logged.find((line) => /the request did not complete/.test(line.message));
/** A provider that sends its first event, then nothing until the request is stopped. */
const firstThenWait = (controller, signal) => {
  controller.enqueue(encoder.encode('data: {"delta":"hi"}\n\n'));
  signal?.addEventListener('abort', () => controller.error(signal.reason ?? new Error('aborted')), { once: true });
};

// Under `enforce` this test's own process is not the session's (it admitted none), so its request is refused before it
// is sent; `off` and `log` both send it.
for (const mode of ['off', 'log']) {
  test(`under peer mode ${mode}, a request whose client left mid-answer is logged with its session, ended by the client`, async (t) => {
    const { p, logged } = await proxy(t, firstThenWait, { peers: { mode, session: SESSION } });
    const r = await send(p.url, { leaveAfterFirst: true });
    assert.equal(r.left, true);
    await until(() => incomplete(logged), 'the did-not-complete line');
    const line = incomplete(logged);
    assert.deepEqual([line.session, line.ended_by, line.request], [SESSION, 'client', 1], JSON.stringify(line));
  });
}

test('a request the stall bound stopped is logged with its session, ended by the stall', async (t) => {
  const { p, logged } = await proxy(t, firstThenWait, { peers: { mode: 'off', session: SESSION }, stallMs: 150 });
  await send(p.url);
  await until(() => incomplete(logged), 'the did-not-complete line');
  const line = incomplete(logged);
  assert.deepEqual([line.session, line.ended_by, line.request], [SESSION, 'stall', 1], JSON.stringify(line));
});

test('a request whose provider failed mid-answer is logged with its session, ended by an error', async (t) => {
  const { p, logged } = await proxy(t, (controller) => {
    controller.enqueue(encoder.encode('data: {"delta":"hi"}\n\n'));
    setTimeout(() => controller.error(new Error('upstream reset')), 20);
  }, { peers: { mode: 'off', session: SESSION } });
  await send(p.url);
  await until(() => incomplete(logged), 'the did-not-complete line');
  const line = incomplete(logged);
  assert.deepEqual([line.session, line.ended_by, line.error], [SESSION, 'error', 'upstream reset'], JSON.stringify(line));
});

test('a refusal, and every other line the proxy logs, names the session', async (t) => {
  const { p, logged } = await proxy(t, (controller) => {
    controller.enqueue(encoder.encode('data: {"done":true}\n\n'));
    controller.close();
  }, { peers: { mode: 'off', session: SESSION } });
  assert.equal((await send(p.url, { path: '/v1/other' })).status, 403);
  await until(() => logged.some((line) => /: refused$/.test(line.message)), 'the refusal line');
  const refused = logged.find((line) => /: refused$/.test(line.message));
  assert.equal(refused.session, SESSION, JSON.stringify(refused));
  assert.ok(logged.length > 0 && logged.every((line) => line.session === SESSION), JSON.stringify(logged));
});

test('a proxy whose host named no session logs as before, with no session field', async (t) => {
  const { p, logged } = await proxy(t, firstThenWait);
  await send(p.url, { leaveAfterFirst: true });
  await until(() => incomplete(logged), 'the did-not-complete line');
  const line = incomplete(logged);
  assert.equal('session' in line, false, JSON.stringify(line));
  assert.equal(line.ended_by, 'client');
});
