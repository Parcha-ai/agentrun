// The proxy tells its host how many requests it has taken and not yet answered to their end (onInflight): a harness that
// bounds its client's silence counts each as work. A request counts from its arrival, so one the host holds before it is
// forwarded (beforeRequest, waiting for room under a cap) is work too, and it stops counting only once its answer has
// ended. No network: the provider is a scripted fetch.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { startModelProxy } from '@parcha/agentrun-kernel/host';

const KEY = 'session-key-for-tests';
const policy = {
  id: 'test',
  routes: [{ method: 'POST', path: '/v1/test' }],
  keyOf: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
  authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
  apply: (body) => ({ ...body, model: 'session-model' }),
  usageOf: () => ({ input: 7, output: 2, cacheRead: 0 }),
};
const encoder = new TextEncoder();

function send(url, headers = {}) {
  const { hostname, port } = new URL(url);
  return new Promise((resolve) => {
    const req = request({ host: hostname, port, method: 'POST', path: '/v1/test', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}`, ...headers } }, (res) => {
      let text = '';
      res.on('data', (chunk) => (text += chunk));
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

test("a request counts as open from its arrival, through the host's wait before it is forwarded and its answer, to its answer's end", async (t) => {
  const counts = [];
  const room = Promise.withResolvers();
  let asked = false;
  let stream;
  const fetch = async () => new Response(new ReadableStream({ start: (controller) => (stream = controller) }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const p = await startModelProxy({
    policy, model: 'session-model', origin: 'https://provider.invalid', credential: () => 'provider-secret',
    // The host holds the request until there is room under its cap.
    hooks: { beforeRequest: async () => { asked = true; await room.promise; return { turn: 1 }; }, afterRequest: async () => {} },
    price: () => 0.001, fetch, onInflight: (open) => counts.push(open),
  }, KEY);
  t.after(() => p.close());
  const sent = send(p.url);
  await until(() => asked, 'the host asked about the request');
  assert.deepEqual(counts, [1], "open while the host holds it, before anything is forwarded");
  room.resolve();
  await until(() => stream !== undefined, 'the request reached its provider');
  stream.enqueue(encoder.encode('data: {"delta":"hi"}\n\n'));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(counts.at(-1), 1, 'still open while its answer streams');
  stream.close();
  const r = await sent;
  assert.equal(r.status, 200);
  await until(() => counts.at(-1) === 0, 'the count back at 0');
  assert.deepEqual(counts, [1, 0], 'one arrival, one end: never counted twice');
});

test('a request the proxy refuses counts while it is answered and ends at 0', async (t) => {
  const counts = [];
  const p = await startModelProxy({
    policy, model: 'session-model', origin: 'https://provider.invalid', credential: () => 'provider-secret',
    hooks: { beforeRequest: async () => ({ turn: 1 }), afterRequest: async () => {} }, price: () => 0.001,
    fetch: async () => new Response('', { status: 200 }), onInflight: (open) => counts.push(open),
  }, KEY);
  t.after(() => p.close());
  const { hostname, port } = new URL(p.url);
  const status = await new Promise((resolve) => {
    const req = request({ host: hostname, port, method: 'POST', path: '/v1/test', headers: { authorization: 'Bearer not-the-key' } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.end('{}');
  });
  assert.equal(status, 401);
  await until(() => counts.at(-1) === 0, 'the count back at 0');
  assert.deepEqual(counts, [1, 0]);
});

test("a host count that throws never breaks a request", async (t) => {
  const p = await startModelProxy({
    policy, model: 'session-model', origin: 'https://provider.invalid', credential: () => 'provider-secret',
    hooks: { beforeRequest: async () => ({ turn: 1 }), afterRequest: async () => {} }, price: () => 0.001,
    fetch: async () => new Response(new ReadableStream({ start: (c) => { c.enqueue(encoder.encode('data: {"delta":"hi"}\n\n')); c.close(); } }), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    onInflight: () => { throw new Error('the host count failed'); },
  }, KEY);
  t.after(() => p.close());
  const r = await send(p.url);
  assert.equal(r.status, 200);
  assert.match(r.text, /"delta":"hi"/);
});

test("a sub-agent's request counts among all, and not among the session's own", async (t) => {
  const counts = [];
  const streams = [];
  const fetch = async () => new Response(new ReadableStream({ start: (controller) => void streams.push(controller) }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const p = await startModelProxy({
    policy, model: 'session-model', origin: 'https://provider.invalid', credential: () => 'provider-secret', hooks: { beforeRequest: async () => ({ turn: 1 }), afterRequest: async () => {} },
    price: () => 0.001, fetch, onInflight: (open, own) => counts.push([open, own]), ofSubagent: (headers) => headers['x-parent'] !== undefined,
  }, KEY);
  t.after(() => p.close());
  const child = send(p.url, { 'x-parent': 'main' });
  await until(() => streams.length === 1, 'the sub-agent\'s request at its provider');
  const main = send(p.url);
  await until(() => streams.length === 2, 'the main one too');
  streams[1].close();
  await main;
  await until(() => counts.length === 3, 'the main one\'s end');
  streams[0].close();
  await child;
  await until(() => counts.length === 4, 'both over');
  assert.deepEqual(counts, [[1, 0], [2, 1], [1, 0], [0, 0]]);
});
