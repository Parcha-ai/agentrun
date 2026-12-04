// The provider-neutral model proxy, attacked from the side a harness sits on, under a test policy; and the copied
// layer's pieces a harness waits and builds tools with. No network: the provider is a scripted fetch.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { connect } from 'node:net';
import { networkInterfaces } from 'node:os';
import { test } from 'node:test';
import { z } from 'zod';
import { hostHeaderProblems, ProxyRefusal, startModelProxy } from '@parcha/agentrun-kernel/host';
import { matchRoute, parseStrict, reportedCostOf } from '@parcha/agentrun-kernel/testing';
import { openDrive } from '@parcha/agentrun-kernel/kernel';
import { waitForSubmissions, zodShapeFromJsonSchema } from '@parcha/agentrun-kernel/process';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';

const KEY = 'session-key-for-tests';
/** A provider's rules, for the tests: one route, a bearer key, the model fixed, a `hosted` tool refused. */
const policy = {
  id: 'test',
  routes: [
    { method: 'POST', path: '/v1/test', query: ['beta=true'], headers: ['x-request-id', 'x-beta'] },
    { method: 'HEAD', path: '/v1/hello', local: 200 },
    { method: 'POST', path: '/v1/count', free: true },
  ],
  // A beta the policy knows passes; any other is dropped from the list, and an empty list drops the header.
  header: (name, value) => {
    if (name !== 'x-beta') return value;
    const known = value.split(',').map((v) => v.trim()).filter((v) => ['b1', 'b2'].includes(v));
    return known.length ? known.join(',') : undefined;
  },
  keyOf: (headers) => { const auth = String(headers.authorization ?? ''); return auth.startsWith('Bearer ') ? auth.slice(7) : ''; },
  authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
  apply(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ProxyRefusal(400, 'the body is not an object');
    if ((body.tools ?? []).some((t) => t.type === 'hosted')) throw new ProxyRefusal(403, 'a hosted tool is not offered');
    return { ...body, model: 'session-model' };
  },
  usageOf(text) {
    const m = [...text.matchAll(/"usage":\{"in":(\d+),"out":(\d+)\}/g)].at(-1);
    return m ? { input: Number(m[1]), output: Number(m[2]), cacheRead: 0 } : undefined;
  },
};
const sse = (usage = { in: 7, out: 2 }) => `data: {"delta":"hi"}\n\ndata: {"done":true,"usage":${JSON.stringify(usage)}}\n\n`;

/** A proxy with recorded hooks and a provider that records what reached it. */
async function proxy(t, extra = {}) {
  const forwarded = [];
  const hooks = { before: [], after: [], logged: [], responses: [] };
  const p = await startModelProxy({
    onResponse: extra.onResponse ?? ((r) => hooks.responses.push(r)),
    log: extra.log ?? ((message, detail) => hooks.logged.push({ message, ...detail })),
    policy: extra.policy ?? policy,
    model: 'session-model',
    origin: 'https://provider.invalid',
    credential: extra.credential ?? (() => 'provider-secret'),
    hooks: { beforeRequest: async (r) => { hooks.before.push(r); if (extra.refuse) throw new Error(extra.refuse); }, afterRequest: async (u) => { hooks.after.push(u); if (extra.afterThrows) throw new Error(extra.afterThrows); } },
    price: extra.price ?? (() => 0.001),
    ...(extra.headers ? { headers: extra.headers } : {}),
    fetch: extra.fetch ?? (async (url, init) => { forwarded.push({ url, headers: init.headers, body: JSON.parse(init.body) }); return new Response(sse(), { status: 200, headers: { 'content-type': 'text/event-stream' } }); }),
  }, KEY);
  t.after(() => p.close());
  return { p, forwarded, hooks };
}

/** Until `ready()` holds, checked every few milliseconds; past `ms` it fails naming `what`. A wait on what the test
 *  needs to have happened, never a sleep that guesses how long it takes: a booking lands after its answer. */
async function until(ready, what, ms = 5_000) {
  for (const end = Date.now() + ms; !(await ready()); await new Promise((resolve) => setTimeout(resolve, 2))) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
  }
}

/** For a hook or a stub to say it was reached: `fire()` it, and `wait(what)` for it, which fails naming `what` past `ms`,
 *  so an event that never comes fails the test instead of hanging it. */
function signal() {
  let fire;
  const reached = new Promise((resolve) => { fire = resolve; });
  const wait = async (what, ms = 5_000) => {
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms); });
    try {
      await Promise.race([reached, late]);
    } finally {
      clearTimeout(timer);
    }
  };
  return { fire: () => fire(), wait };
}

/** A raw request to the proxy: any method, any path text, any key, any headers. */
function send(url, { method = 'POST', path = '/v1/test', key = KEY, headers = {}, body = { model: 'other', input: 'hi' } } = {}) {
  const { port } = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers: { 'content-type': 'application/json', ...(key === null ? {} : { authorization: `Bearer ${key}` }), ...headers } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, text, headers: res.headers }));
    });
    req.on('error', reject);
    req.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
}

/** Whether a TCP connection to `host:port` opens. */
const opens = (host, port) => new Promise((resolve) => {
  const socket = connect({ host, port }, () => { socket.destroy(); resolve(true); });
  socket.on('error', () => resolve(false));
  socket.setTimeout(2_000, () => { socket.destroy(); resolve(false); });
});

test('the proxy listens on loopback only and admits only the session key', async (t) => {
  const { p, forwarded } = await proxy(t);
  assert.match(p.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  // Bound to loopback, not every interface: this host's own non-loopback addresses do not reach it.
  const port = Number(new URL(p.url).port);
  assert.equal(await opens('127.0.0.1', port), true);
  for (const address of Object.values(networkInterfaces()).flat().filter((a) => a && !a.internal && a.family === 'IPv4').map((a) => a.address)) {
    assert.equal(await opens(address, port), false, `reachable on ${address}`);
  }
  for (const key of [null, '', 'wrong', `${KEY}x`, KEY.slice(0, -1)]) assert.equal((await send(p.url, { key })).status, 401, `key ${JSON.stringify(key)}`);
  assert.equal(forwarded.length, 0);
  assert.equal((await send(p.url)).status, 200);
  assert.equal(forwarded.length, 1);
  await assert.rejects(startModelProxy({ policy, model: 'm', origin: 'https://x.invalid', credential: () => 'c', hooks: {} }, ''), /needs the session's key/);
});

test("only the policy's routes, by their exact text: an absolute URL, a foreign path, an escape or a query is refused", async (t) => {
  const { p, forwarded, hooks } = await proxy(t);
  const refused = ['http://evil.example/v1/test', '//evil.example/v1/test', '/v1/test/../files', '/v1/%74est', '/v1/test?x=1', '/v1/files', '/v1/test/', '/v1//test', '/V1/test'];
  for (const path of refused) assert.equal((await send(p.url, { path })).status, 403, path);
  for (const method of ['GET', 'PUT']) assert.equal((await send(p.url, { method })).status, 403, method);
  // The probe a shared machine's service sends each new loopback listener: refused without the key, and not counted.
  assert.equal((await send(p.url, { method: 'GET', path: '/', key: null })).status, 401);
  assert.equal(forwarded.length, 0, 'nothing refused reached the provider');
  // Every refusal is reported, with what was asked: a client calling a route the table lacks is seen.
  // Each request here carries the session's key, so a keyless refusal is another local client's (a service on a shared
  // machine probes new loopback listeners with a bare `GET /`), not counted.
  const refusals = hooks.logged.filter((l) => /refused/.test(l.message) && l.reason !== "this session's key is required");
  assert.equal(refusals.length, refused.length + 2);
  assert.deepEqual(refusals.at(-1), { message: 'model proxy (test): refused', status: 403, method: 'PUT', path: '/v1/test', reason: 'PUT /v1/test is not in the table' });
  assert.ok(refusals.some((l) => l.path === '/v1/files' && l.method === 'POST'));
  assert.ok(!JSON.stringify(hooks.logged).includes(KEY), 'a report never carries the session key');
  assert.throws(() => matchRoute(policy.routes, 'POST', 'v1/test'), /not one the table can match/);
  // A colon in a route's path (Gemini's `models/<m>:generateContent`) matches by its exact text; a scheme never does.
  const colon = [{ method: 'POST', path: '/v1beta/models/m:generateContent' }];
  assert.equal(matchRoute(colon, 'POST', '/v1beta/models/m:generateContent').route, colon[0]);
  for (const path of ['/v1beta/models/m:countTokens', '/v1beta/models/m:generateContent:x', 'http:/v1beta/models/m:generateContent', 'http://h/v1beta/models/m:generateContent']) assert.throws(() => matchRoute(colon, 'POST', path), /not in the table|not one the table can match/, path);
  // A query the route lists exactly passes, and is forwarded as the table has it; any other is refused.
  for (const path of ['/v1/test?beta=false', '/v1/test?beta=true&x=1', '/v1/test?beta=true?', '/v1/count?beta=true']) assert.equal((await send(p.url, { path })).status, 403, path);
  assert.equal(forwarded.length, 0);
  assert.equal((await send(p.url, { path: '/v1/test?beta=true' })).status, 200);
  assert.equal(forwarded[0].url, 'https://provider.invalid/v1/test?beta=true');
});

test("a refusal names the client that called by its user-agent, cut to 120 characters, and none when it sent none", async (t) => {
  const { p, hooks } = await proxy(t);
  // Another local process that found the port: a keyless GET / with its own user-agent.
  assert.equal((await send(p.url, { method: 'GET', path: '/', key: null, headers: { 'user-agent': 'Go-http-client/1.1' }, body: '' })).status, 401);
  assert.equal((await send(p.url, { method: 'PUT', headers: { 'user-agent': `claude-cli/${'9'.repeat(200)}` } })).status, 403);
  assert.equal((await send(p.url, { method: 'GET', path: '/', key: null, body: '' })).status, 401);
  const refusals = hooks.logged.filter((l) => /refused/.test(l.message));
  assert.deepEqual(refusals.map((l) => l.userAgent), ['Go-http-client/1.1', `claude-cli/${'9'.repeat(109)}`, undefined]);
  assert.ok(!('userAgent' in refusals[2]), 'no user-agent sent, none reported');
  assert.equal(refusals[0].status, 401);
});

test("a local route with a body is answered by the proxy with it, only to the session's key or a side key, and nothing is forwarded or asked", async (t) => {
  const models = JSON.stringify({ data: [{ id: 'session-model', type: 'model' }], has_more: false });
  const { p, forwarded, hooks } = await proxy(t, { policy: { ...policy, routes: [...policy.routes, { method: 'GET', path: '/v1/models', local: 200, localJson: models }] } });
  for (const key of [null, 'wrong', `${KEY}x`]) assert.equal((await send(p.url, { method: 'GET', path: '/v1/models', key, body: '' })).status, 401, `key ${key}`);
  for (const key of [KEY, p.sideKey('learned_workflow')]) {
    const listed = await send(p.url, { method: 'GET', path: '/v1/models', key, body: '' });
    assert.deepEqual([listed.status, listed.text, listed.headers['content-type']], [200, models, 'application/json']);
  }
  // Its path text is matched as every route's: a query or another method is not it.
  assert.equal((await send(p.url, { method: 'GET', path: '/v1/models?limit=1000', body: '' })).status, 403);
  assert.equal((await send(p.url, { method: 'POST', path: '/v1/models' })).status, 403);
  assert.deepEqual([forwarded.length, hooks.before.length, hooks.after.length], [0, 0, 0]);
});

test("a local route is answered by the proxy with its status alone, with or without the key, and nothing is forwarded or asked", async (t) => {
  const { p, forwarded, hooks } = await proxy(t);
  // A client's connectivity check carries no key (the Claude Agent CLI's does not): it learns only that the proxy is up.
  for (const key of [null, 'wrong', KEY]) {
    const hello = await send(p.url, { method: 'HEAD', path: '/v1/hello', key, body: '' });
    assert.deepEqual([hello.status, hello.text, hello.headers['content-length']], [200, '', '0'], `key ${key}`);
  }
  assert.deepEqual([forwarded.length, hooks.before.length, hooks.after.length], [0, 0, 0]);
  // Every other route still needs it, a free one too; and without it a path the table lacks gets the same 401, so
  // the table can't be mapped without the key.
  assert.equal((await send(p.url, { path: '/v1/count', key: null })).status, 401);
  for (const path of ['/v1/files', '/v1/test?x=1', '/../etc']) assert.equal((await send(p.url, { path, key: null })).status, 401, path);
  assert.equal(forwarded.length, 0);
});

test("a provider that does not serve a free route answers it as it does (a 404 passes through), no turn is counted, and the status is told", async (t) => {
  const { p, forwarded, hooks } = await proxy(t, { fetch: async (url) => (url.endsWith('/v1/count') ? new Response('{"error":"not found"}', { status: 404 }) : new Response(sse(), { status: 200 })) });
  const counted = await send(p.url, { path: '/v1/count' });
  assert.equal(counted.status, 404);
  assert.deepEqual([hooks.before.length, hooks.after.length], [0, 0]);
  await send(p.url);
  assert.deepEqual(hooks.responses, [{ method: 'POST', path: '/v1/count', free: true, status: 404 }, { method: 'POST', path: '/v1/test', free: false, status: 200 }]);
  assert.equal(forwarded.length, 0, 'this test forwards through its own fetch');
});

test("an onResponse that throws loses neither the provider's answer nor its booking", async (t) => {
  const { p, hooks } = await proxy(t, { onResponse: () => { throw new Error('a host bug'); } });
  const r = await send(p.url);
  assert.equal(r.status, 200);
  assert.match(r.text, /"done":true/);
  assert.deepEqual(hooks.after, [{ input: 7, output: 2, cacheRead: 0, usd: 0.001, estimated: true }], 'the paid request is booked once');
  assert.ok(hooks.logged.some((l) => /onResponse threw/.test(l.message) && /a host bug/.test(l.error)));
});

test("no host callback that runs after a paid answer can turn it into an error or lose its booking", async (t) => {
  // A log that throws, beside an onResponse that throws: the answer and its booking go on.
  const noisy = await proxy(t, { onResponse: () => { throw new Error('host bug'); }, log: () => { throw new Error('log bug'); } });
  assert.equal((await send(noisy.p.url)).status, 200);
  assert.deepEqual(noisy.hooks.after, [{ input: 7, output: 2, cacheRead: 0, usd: 0.001, estimated: true }]);
  // A policy that cannot read the usage, or a price that throws: booked once, at an unknown cost.
  const unreadable = await proxy(t, { policy: { ...policy, usageOf: () => { throw new Error('policy bug'); } } });
  const answer = await send(unreadable.p.url);
  assert.deepEqual([answer.status, /"done":true/.test(answer.text)], [200, true]);
  assert.deepEqual(unreadable.hooks.after, [{ input: 0, output: 0, cacheRead: 0, usd: null, estimated: true }]);
  const unpriced = await proxy(t, { price: () => { throw new Error('price bug'); } });
  assert.equal((await send(unpriced.p.url)).status, 200);
  assert.deepEqual(unpriced.hooks.after, [{ input: 7, output: 2, cacheRead: 0, usd: null, estimated: true }]);
  // A booking that fails: the client still has the whole answer, and the failure is reported, not a 502.
  const unbooked = await proxy(t, { afterThrows: 'store down' });
  const kept = await send(unbooked.p.url);
  assert.deepEqual([kept.status, /"done":true/.test(kept.text)], [200, true]);
  assert.equal(unbooked.hooks.after.length, 1);
  assert.ok(unbooked.hooks.logged.some((l) => /afterRequest threw/.test(l.message) && /store down/.test(l.error)));
  assert.ok(!unbooked.hooks.logged.some((l) => /did not complete/.test(l.message)));
});

test('a free route is forwarded without asking the runner, and reports no usage', async (t) => {
  const { p, forwarded, hooks } = await proxy(t, { refuse: 'turn_limit' });
  assert.equal((await send(p.url, { path: '/v1/count' })).status, 200, 'the runner refusing paid requests does not refuse a free one');
  assert.deepEqual([forwarded.length, hooks.before.length, hooks.after.length], [1, 0, 0]);
  // Free is not unchecked: the body is still the policy's (the client asked for another model), and one it refuses is refused.
  assert.equal(forwarded[0].body.model, 'session-model');
  assert.equal((await send(p.url, { path: '/v1/count', body: { model: 'other', tools: [{ type: 'hosted' }] } })).status, 403);
  assert.equal(forwarded.length, 1);
});

test("a listed header's value is the policy's: unknown betas are dropped, and none left drops the header", async (t) => {
  const { p, forwarded } = await proxy(t);
  await send(p.url, { headers: { 'x-beta': 'b1, evil, b2' } });
  await send(p.url, { headers: { 'x-beta': 'evil' } });
  assert.equal(forwarded[0].headers['x-beta'], 'b1,b2');
  assert.equal(forwarded[1].headers['x-beta'], undefined);
  // A policy that refuses an unknown value refuses the request, before the runner is asked.
  const strict = await proxy(t, { policy: { ...policy, header: (name, value) => { if (name === 'x-beta' && value !== 'b1') throw new ProxyRefusal(403, `the beta ${value} is not listed`); return value; } } });
  const refused = await send(strict.p.url, { headers: { 'x-beta': 'evil' } });
  assert.deepEqual([refused.status, strict.forwarded.length, strict.hooks.before.length], [403, 0, 0]);
  assert.match(refused.text, /not listed/);
});

test("the provider gets the policy's body, its own credential, the route's path and only the route's listed headers", async (t) => {
  const { p, forwarded } = await proxy(t);
  const r = await send(p.url, { headers: { 'x-request-id': 'r1', 'x-other': 'leak', cookie: 'c=1' } });
  assert.equal(r.status, 200);
  const [f] = forwarded;
  assert.equal(f.url, 'https://provider.invalid/v1/test', "the origin's own path is never used");
  assert.deepEqual(f.headers, { 'content-type': 'application/json', 'x-request-id': 'r1', authorization: 'Bearer provider-secret' });
  assert.equal(f.body.model, 'session-model');
  assert.ok(!JSON.stringify(f).includes(KEY), 'the session key never reaches the provider');
  // The answer carries the provider's body and its content type, nothing else of the provider's: no header of its own,
  // and never the credential.
  assert.ok(!JSON.stringify(r).includes('provider-secret'), 'the credential never comes back');
  const chatty = await proxy(t, { fetch: async () => new Response(sse(), { status: 200, headers: { 'content-type': 'text/event-stream', 'set-cookie': 'session=1', 'x-provider-request': 'abc', 'x-echo-key': 'provider-secret' } }) });
  const answered = await send(chatty.p.url);
  assert.equal(answered.headers['content-type'], 'text/event-stream');
  for (const name of ['set-cookie', 'x-provider-request', 'x-echo-key']) assert.equal(answered.headers[name], undefined, name);
  assert.ok(!JSON.stringify(answered.headers).includes('provider-secret'));
});

test('a duplicate key at any depth, a second JSON value, bad UTF-8 or a policy refusal is refused before anything is asked', async (t) => {
  const { p, forwarded, hooks } = await proxy(t);
  for (const body of ['{"model":"a","model":"b"}', '{"input":[{"a":1,"a":2}]}', '{"model":"a"} {}', '[1]', '{"model":', '"text"']) {
    assert.equal((await send(p.url, { body })).status, 400, body);
  }
  assert.equal((await send(p.url, { body: { tools: [{ type: 'hosted' }] } })).status, 403);
  assert.throws(() => parseStrict('{"a":{"b":1,"b":2}}'), /appears twice/);
  assert.equal(hooks.before.length + forwarded.length, 0);
});

test('a request the runner refuses is never forwarded, and answers a status the client does not retry', async (t) => {
  const { p, forwarded, hooks } = await proxy(t, { refuse: 'turn_limit' });
  const r = await send(p.url);
  assert.equal(r.status, 400);
  assert.match(r.text, /turn_limit/);
  // The runner is asked with the client's signal (a client that goes leaves the cap's line), and nothing more.
  assert.ok(hooks.before.every((asked) => asked.signal instanceof AbortSignal), 'each ask carries its client signal');
  assert.deepEqual([forwarded.length, hooks.after.length, hooks.before.map(({ signal: _signal, ...asked }) => asked)], [0, 0, [{ model: 'session-model', inputTokensMax: Buffer.byteLength(JSON.stringify({ model: 'session-model', input: 'hi' })) }]]);
  const own = await proxy(t, { refuse: 'budget', policy: { ...policy, refusedStatus: 403 } });
  assert.equal((await send(own.p.url)).status, 403);
});

test('every paid request forwarded is booked once: its usage when it says it; an unknown cost when cut short, silent or unreachable; nothing for an error answer; no credential is a 500', async (t) => {
  const done = await proxy(t);
  await send(done.p.url);
  assert.deepEqual(done.hooks.after, [{ input: 7, output: 2, cacheRead: 0, usd: 0.001, estimated: true }]);

  const cut = await proxy(t, { fetch: async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('data: {"delta":"hi"}\n\n')); c.error(new Error('cut')); } }), { status: 200 }) });
  await send(cut.p.url).catch(() => {});
  await until(() => cut.hooks.after.length > 0, "the cut stream's booking");
  assert.deepEqual([cut.hooks.before.length, cut.hooks.after], [1, [{ input: 0, output: 0, cacheRead: 0, usd: null, estimated: true }]], 'a stream cut mid-body');

  const silent = await proxy(t, { fetch: async () => new Response('data: {"delta":"hi"}\n\n', { status: 200 }) });
  assert.equal((await send(silent.p.url)).status, 200);
  assert.deepEqual(silent.hooks.after, [{ input: 0, output: 0, cacheRead: 0, usd: null, estimated: true }], 'an answer that says no usage');

  const unreachable = await proxy(t, { fetch: async () => { throw new Error('connection reset'); } });
  assert.equal((await send(unreachable.p.url)).status, 502);
  assert.deepEqual(unreachable.hooks.after, [{ input: 0, output: 0, cacheRead: 0, usd: null, estimated: true }], 'a forward that failed may still have been paid');

  const failed = await proxy(t, { fetch: async () => new Response('{"error":"overloaded"}', { status: 529 }) });
  assert.equal((await send(failed.p.url)).status, 529);
  assert.deepEqual(failed.hooks.after, [{ input: 0, output: 0, cacheRead: 0, usd: 0 }]);

  // A request that could not be sent (no credential, one that could not be read, or headers the policy could not build)
  // is refused before the runner is asked: never admitted, never booked, no turn spent.
  for (const extra of [{ credential: () => '' }, { credential: () => { throw new Error('vault down'); } }, { policy: { ...policy, authHeaders: () => { throw new Error('policy bug'); } } }]) {
    const none = await proxy(t, extra);
    assert.equal((await send(none.p.url, { path: '/v1/test?beta=true' })).status, 500);
    assert.deepEqual([none.forwarded.length, none.hooks.before.length, none.hooks.after.length], [0, 0, 0]);
  }
});

test("a client that hangs up once it has read the usage the provider reported (the stream still open) is booked at that usage, and a hang-up before any usage at an unknown cost, with the bytes it was sent", async (t) => {
  // The provider sends its usage and then holds the stream open until the proxy aborts it; the client leaves at once.
  const holding = (text) => async (_url, init) => new Response(new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode(text)); init.signal.addEventListener('abort', () => c.error(new Error('aborted')), { once: true }); },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const hangUp = (url, seen) => new Promise((resolve, reject) => {
    const { hostname, port } = new URL(url);
    const req = request({ host: hostname, port, method: 'POST', path: '/v1/test', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, (res) => {
      res.once('data', () => { req.destroy(); resolve(); });
    });
    req.on('error', () => resolve());
    req.end(JSON.stringify({ model: 'other', input: 'hi' }));
    setTimeout(() => reject(new Error(`no answer arrived ${seen}`)), 5_000).unref();
  });
  const settled = async (hooks) => { for (let i = 0; i < 100 && hooks.after.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10)); };

  const reported = await proxy(t, { fetch: holding(sse({ in: 11, out: 4 })) });
  await hangUp(reported.p.url, 'with usage');
  await settled(reported.hooks);
  assert.deepEqual(reported.hooks.after, [{ input: 11, output: 4, cacheRead: 0, usd: 0.001, estimated: true }], 'the usage the provider reported is booked');

  // A piece outside ASCII: what it was sent is counted in bytes, never characters.
  const piece = 'data: {"delta":"hé ✓ 思考"}\n\n';
  const silent = await proxy(t, { fetch: holding(piece) });
  await hangUp(silent.p.url, 'without usage');
  await settled(silent.hooks);
  // The client left part way: the booking also says what it was sent (the one piece's bytes), which a host counts it by.
  assert.ok(Buffer.byteLength(piece) > piece.length);
  assert.deepEqual(silent.hooks.after, [{ input: 0, output: 0, cacheRead: 0, usd: null, estimated: true, stoppedAfterBytes: Buffer.byteLength(piece) }], 'no usage seen: an unknown cost, with what streamed');
});

test("a client that hangs up once the answer's last event reached it (policy.ends) had the answer whole: booked as answered, no stop and no failure logged; a hang-up before that event is still a stop", async (t) => {
  // The provider sends the answer, its last event (`event: done`) with the usage, and then holds the stream open until the
  // proxy aborts it, as OpenAI's Responses stream does past response.completed; the client leaves once it has that event.
  const ending = { ...policy, ends: (start) => /^event: done\s*$/.test(start) };
  const holding = (text) => async (_url, init) => new Response(new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode(text)); init.signal.addEventListener('abort', () => c.error(new Error('aborted')), { once: true }); },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const run = async (text, leaveAt) => {
    const booked = [];
    const logged = [];
    const p = await startModelProxy({ policy: ending, model: 'session-model', origin: 'https://provider.invalid', credential: () => 'provider-secret', hooks: { beforeRequest: async () => {}, afterRequest: async (usage, _ticket, ended) => { booked.push({ usage, ended }); } }, price: () => null, fetch: holding(text), log: (message) => logged.push(message) }, KEY);
    t.after(() => p.close());
    await new Promise((resolve) => {
      const { hostname, port } = new URL(p.url);
      let got = '';
      const req = request({ host: hostname, port, method: 'POST', path: '/v1/test', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, (res) => {
        res.on('data', (d) => { got += d; if (got.includes(leaveAt)) { req.destroy(); resolve(); } });
      });
      req.on('error', () => resolve());
      req.end(JSON.stringify({ model: 'other', input: 'hi' }));
    });
    await until(() => booked.length > 0, 'the booking');
    return { booked, logged };
  };
  const whole = 'data: {"delta":"hi"}\n\nevent: done\ndata: {"done":true,"usage":{"in":11,"out":4}}\n\n';
  const after = await run(whole, '"usage":{"in":11,"out":4}}\n\n');
  assert.deepEqual(after.booked.map((b) => [b.usage.input, b.usage.output, b.ended.end]), [[11, 4, 'answered']], 'the answer reached its client whole');
  assert.equal(after.booked[0].usage.stoppedAfterBytes, undefined, 'no stop counted');
  assert.deepEqual(after.logged.filter((m) => /did not complete/.test(m)), [], 'no failure logged for an answer its client had whole');

  // The same answer with no last event the policy reads: a hang-up is a stop, as before.
  const before = await run(whole.replace('event: done\n', ''), '"delta":"hi"');
  assert.equal(before.booked[0].ended.end, 'stopped', 'with no last event read, a hang-up is a stop');
});

/** A client that sends `body` to the test route and leaves once `leave()` says so (or at its first byte when no `leave`). */
const stopAt = (url, body, leave) => new Promise((resolve) => {
  const { hostname, port } = new URL(url);
  const req = request({ host: hostname, port, method: 'POST', path: '/v1/test', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, (res) => {
    res.once('data', () => { req.destroy(); resolve(); });
    res.on('error', resolve);
  });
  req.on('error', () => resolve());
  req.end(JSON.stringify(body));
  if (leave) void leave.then(() => { req.destroy(); resolve(); });
});
const settledAfter = async (hooks) => { for (let i = 0; i < 300 && hooks.after.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10)); };
/** A provider that streams `text` and holds the stream open until the proxy aborts it. */
const holdingStream = (text) => async (_url, init) => new Response(new ReadableStream({
  start(c) { c.enqueue(new TextEncoder().encode(text)); init.signal.addEventListener('abort', () => c.error(new Error('aborted')), { once: true }); },
}), { status: 200, headers: { 'content-type': 'text/event-stream' } });

test("a stopped request whose policy says its reasoning is hidden (only a summary streams) is booked with that reasoning's budget and the reasoning bytes it was sent (by the policy's reading of each event), beside all it was sent; one read whole, or with no hidden reasoning, says no such thing", async (t) => {
  // The policy reads a body's hidden reasoning budget (as codex's reads its effort, and claude-agent's its thinking budget),
  // and the reasoning in each event it streams (as codex's reads a summary delta, and claude-agent's a thinking delta).
  const reasoning = {
    ...policy,
    reasoningHidden: (body) => (typeof body.hidden === 'number' ? body.hidden : 0),
    reasoningBytesOf: (event) => { const data = JSON.parse(event.replace(/^data: /, '')); return typeof data.reasoning === 'string' ? Buffer.byteLength(data.reasoning) : 0; },
  };
  const thought = 'Weighing it: é ✓';
  const summary = `data: ${JSON.stringify({ reasoning: thought })}\n\ndata: {"delta":"The answer is"}\n\n`;
  const hidden = await proxy(t, { policy: reasoning, fetch: holdingStream(summary) });
  await stopAt(hidden.p.url, { model: 'other', input: 'hi', hidden: 8_192 });
  await settledAfter(hidden.hooks);
  assert.deepEqual(hidden.hooks.after, [{ input: 0, output: 0, cacheRead: 0, usd: null, estimated: true, stoppedAfterBytes: Buffer.byteLength(summary), stoppedHiddenTokens: 8_192, stoppedReasoningBytes: Buffer.byteLength(thought) }], 'stopped: all it was sent, its hidden reasoning budget, and the reasoning it was sent');
  // No hidden reasoning (the policy says 0): only what it was sent, as before.
  const none = await proxy(t, { policy: reasoning, fetch: holdingStream(summary) });
  await stopAt(none.p.url, { model: 'other', input: 'hi', hidden: 0 });
  await settledAfter(none.hooks);
  assert.deepEqual(none.hooks.after, [{ input: 0, output: 0, cacheRead: 0, usd: null, estimated: true, stoppedAfterBytes: Buffer.byteLength(summary) }]);
  // Read whole: its usage, with no stop figures.
  const whole = await proxy(t, { policy: reasoning });
  const res = await fetch(`${whole.p.url}/v1/test?beta=true`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }, body: JSON.stringify({ model: 'other', input: 'hi', hidden: 8_192 }) });
  await res.text();
  await settledAfter(whole.hooks);
  assert.equal(whole.hooks.after[0]?.stoppedHiddenTokens, undefined, 'read whole: no hidden budget');
});

test("a request its client stops before the provider's first header is booked as stopped with nothing streamed (its input and the allowance, as pi counts it), not at its whole hold; one the provider answered with an error status stays at its hold", async (t) => {
  // The provider has not answered yet when the client leaves.
  let asked;
  const reached = new Promise((resolve) => (asked = resolve));
  const silent = await proxy(t, { fetch: (_url, init) => new Promise((_resolve, reject) => { asked(); init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }); }) });
  await stopAt(silent.p.url, { model: 'other', input: 'hi' }, reached);
  await settledAfter(silent.hooks);
  assert.deepEqual(silent.hooks.after, [{ input: 0, output: 0, cacheRead: 0, usd: null, estimated: true, stoppedAfterBytes: 0 }], 'stopped before any header: stopped, with nothing streamed');
  // An error status (an overload) began the answer; the client leaves part way: at its hold, as before.
  const overloaded = await proxy(t, { fetch: async (_url, init) => new Response(new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode('{"error":{"type":"overloaded"')); init.signal.addEventListener('abort', () => c.error(new Error('aborted')), { once: true }); },
  }), { status: 529, headers: { 'content-type': 'application/json' } }) });
  await stopAt(overloaded.p.url, { model: 'other', input: 'hi' });
  await settledAfter(overloaded.hooks);
  assert.equal(overloaded.hooks.after.length, 1, 'booked once');
  assert.equal(overloaded.hooks.after[0].stoppedAfterBytes, undefined, 'an error status: no stop figure, so its hold');
});

/** A provider that streams `pieces` (bytes) as separate chunks and holds the stream open until the proxy aborts it. */
const holdingPieces = (pieces) => async (_url, init) => new Response(new ReadableStream({
  start(c) { for (const piece of pieces) c.enqueue(piece); init.signal.addEventListener('abort', () => c.error(new Error('aborted')), { once: true }); },
}), { status: 200, headers: { 'content-type': 'text/event-stream' } });
/** A client that sends `body` and leaves once `total` bytes of the answer have reached it. */
const stopAfter = (url, body, total) => new Promise((resolve) => {
  const { hostname, port } = new URL(url);
  const req = request({ host: hostname, port, method: 'POST', path: '/v1/test', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, (res) => {
    let read = 0;
    res.on('data', (chunk) => { read += chunk.length; if (read >= total) { req.destroy(); resolve(); } });
    res.on('error', resolve);
    res.on('close', resolve);
  });
  req.on('error', () => resolve());
  req.end(JSON.stringify(body));
});
/** A policy that reads each event's reasoning and content as the real ones do: its data lines, joined, as JSON. */
const crlfPolicy = {
  ...policy,
  reasoningHidden: () => 100,
  reasoningBytesOf: (event) => { const data = JSON.parse(event.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n')); return Buffer.byteLength(data.reasoning ?? ''); },
  contentBytesOf: (event) => { const data = JSON.parse(event.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n')); return Buffer.byteLength(data.reasoning ?? '') + Buffer.byteLength(data.text ?? ''); },
};
const [crlfThought, crlfText] = ['Weighing é ✓', 'The answer: 思考 done'];
/** Two events, each line ended "\r\n" and each event by a blank line, as a CRLF provider frames them. */
const CRLF_STREAM = Buffer.from(`event: reasoning\r\ndata: ${JSON.stringify({ reasoning: crlfThought })}\r\n\r\nevent: text\r\ndata: ${JSON.stringify({ text: crlfText })}\r\n\r\n`);
/** What a stop after `pieces` books: the content and the reasoning it was sent. */
async function crlfStop(t, pieces) {
  const run = await proxy(t, { policy: crlfPolicy, fetch: holdingPieces(pieces) });
  await stopAfter(run.p.url, { model: 'other', input: 'hi' }, CRLF_STREAM.length);
  await settledAfter(run.hooks);
  const [booked] = run.hooks.after;
  return { content: booked?.stoppedAfterBytes, reasoning: booked?.stoppedReasoningBytes };
}
const CRLF_WANT = { content: Buffer.byteLength(crlfThought) + Buffer.byteLength(crlfText), reasoning: Buffer.byteLength(crlfThought) };

test("a CRLF stream whose chunk ends between the two line ends of an event's blank line (\"\\r\\n\\r|\\n\") counts both events' content and reasoning, not 0", async (t) => {
  const cut = CRLF_STREAM.indexOf('\r\n\r\n') + 3;
  assert.equal(CRLF_STREAM.subarray(cut - 3, cut + 1).toString(), '\r\n\r\n', 'setup: the cut falls inside the first event\'s blank line');
  assert.deepEqual(await crlfStop(t, [CRLF_STREAM.subarray(0, cut), CRLF_STREAM.subarray(cut)]), CRLF_WANT, 'both events read whole across the cut');
});

test("a CRLF stream counts the same content and reasoning wherever a chunk boundary falls: at every byte offset of a two-event stream", async (t) => {
  const seen = [];
  for (let cut = 1; cut < CRLF_STREAM.length; cut += 1) {
    const got = await crlfStop(t, [CRLF_STREAM.subarray(0, cut), CRLF_STREAM.subarray(cut)]);
    if (got.content !== CRLF_WANT.content || got.reasoning !== CRLF_WANT.reasoning) seen.push({ cut, ...got });
  }
  assert.deepEqual(seen, [], `every cut counts ${JSON.stringify(CRLF_WANT)}`);
});

test('close() while a request waits for the runner: it is not sent, and it is released, booked once at nothing', async (t) => {
  let admit;
  const waiting = new Promise((resolve) => { admit = resolve; });
  const entered = signal();
  const forwarded = [];
  const after = [];
  // A credential that takes a while to read, as a loaded machine's does: the request reaches the runner only after it,
  // so the close waits for the hook to be entered, however long that takes.
  const credential = () => new Promise((resolve) => setTimeout(() => resolve('provider-secret'), 60));
  const p = await startModelProxy({ policy, model: 'session-model', origin: 'https://provider.invalid', credential, hooks: { beforeRequest: () => { entered.fire(); return waiting; }, afterRequest: async (u) => { after.push(u); } }, fetch: async (url, init) => { forwarded.push(url); return new Response(sse()); } }, KEY);
  const answer = send(p.url, { path: '/v1/test?beta=true' }).catch((error) => ({ error }));
  await entered.wait("the request inside the runner's admission");
  const closing = p.close();
  admit();
  await closing;
  await answer;
  await until(() => after.length > 0, "the admitted request's release");
  // A window for a second booking, which must not come; it can only miss one, never fail the test by itself.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(forwarded, [], 'nothing is sent after close()');
  assert.deepEqual(after, [{ input: 0, output: 0, cacheRead: 0, usd: 0 }], 'the admitted request is released once');
});

test('nothing is admitted once close() has begun: a request still reading its credential then is refused, and the runner is never asked', async (t) => {
  let release;
  const reading = new Promise((resolve) => { release = resolve; });
  const before = [];
  const after = [];
  const forwarded = [];
  const reached = signal();
  const p = await startModelProxy({ policy, model: 'session-model', origin: 'https://provider.invalid', credential: () => { reached.fire(); return reading.then(() => 'provider-secret'); }, hooks: { beforeRequest: async (r) => { before.push(r); }, afterRequest: async (u) => { after.push(u); } }, fetch: async (url) => { forwarded.push(url); return new Response(sse()); } }, KEY);
  const answer = send(p.url, { path: '/v1/test?beta=true' }).catch((error) => ({ error }));
  // Closed while the request is reading its credential: the credential says it was reached, so this is never a guess.
  await reached.wait('the request reading its credential');
  const closing = p.close();
  release();
  await closing;
  await answer;
  // A window for an admission, a booking or a send, none of which may come; it can only miss one, never fail by itself.
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual([before.length, after.length, forwarded.length], [0, 0, 0], 'never admitted, never booked, never sent: no turn spent');
});

test('a "__proto__" key in a body is an own field: the parsed object keeps its prototype, and no other object is touched', () => {
  const parsed = parseStrict('{"__proto__":{"polluted":true},"a":1}');
  assert.equal(Object.getPrototypeOf(parsed), Object.prototype);
  assert.ok(Object.hasOwn(parsed, '__proto__'));
  assert.deepEqual(parsed.__proto__, { polluted: true });
  assert.equal(parsed.polluted, undefined);
  assert.equal({}.polluted, undefined);
  assert.equal(JSON.stringify(parsed), '{"__proto__":{"polluted":true},"a":1}');
});

test("a client that reads slowly holds the provider back: the proxy reads no more of the answer until what it wrote drains", async (t) => {
  const CHUNK = 64 * 1024;
  const TOTAL = 1000;
  let pulled = 0;
  const body = new ReadableStream({ pull(controller) { if (pulled >= TOTAL) return controller.close(); pulled += 1; controller.enqueue(new Uint8Array(CHUNK).fill(120)); } }, { highWaterMark: 0 });
  const { p, hooks } = await proxy(t, { fetch: async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }) });
  // Each wait for the client to drain leaves nothing behind: a long answer that waits hundreds of times must not pile
  // listeners up on the response (Node warns past ten).
  const warnings = [];
  const onWarning = (w) => warnings.push(w.name);
  process.on('warning', onWarning);
  t.after(() => process.off('warning', onWarning));
  const { hostname, port } = new URL(p.url);
  let received = 0;
  const done = new Promise((resolve, reject) => {
    const req = request({ host: hostname, port, method: 'POST', path: '/v1/test?beta=true', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, (res) => {
      res.pause();
      setTimeout(() => {
        // Paused: the proxy has read only what the socket's buffers hold, not the whole answer.
        assert.ok(pulled < TOTAL / 2, `the proxy read ${pulled} of ${TOTAL} chunks for a client that read nothing`);
        res.on('data', (c) => { received += c.length; });
        res.on('end', resolve);
        res.resume();
      }, 300);
    });
    req.on('error', reject);
    req.end(JSON.stringify({ model: 'x', input: 'hi' }));
  });
  await done;
  assert.equal(received, CHUNK * TOTAL, 'the whole answer reaches the client once it reads');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(warnings.filter((name) => name === 'MaxListenersExceededWarning'), [], 'no listeners piled up on the response');
  await until(() => hooks.after.length > 0, 'the booking');
  // A window for a second booking, which must not come; it can only miss one, never fail the test by itself.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(hooks.after.length, 1, 'booked once');
});

test("a long answer's usage is read from both ends: input reported as it starts, output as it ends", async (t) => {
  const split = { ...policy, usageOf(text) {
    const input = [...text.matchAll(/"start":\{"in":(\d+)\}/g)].at(-1);
    const output = [...text.matchAll(/"end":\{"out":(\d+)\}/g)].at(-1);
    return input && output ? { input: Number(input[1]), output: Number(output[1]), cacheRead: 0 } : undefined;
  } };
  const middle = `data: {"delta":"${'x'.repeat(200 * 1024)}"}\n\n`;
  const long = await proxy(t, { policy: split, fetch: async () => new Response(`data: {"start":{"in":1200}}\n\n${middle}data: {"end":{"out":340}}\n\n`, { status: 200 }) });
  assert.equal((await send(long.p.url)).status, 200);
  assert.deepEqual(long.hooks.after, [{ input: 1200, output: 340, cacheRead: 0, usd: 0.001, estimated: true }]);
});

test('waitForSubmissions returns the pending input once it is submitted, and [] once stopped', async () => {
  const store = memorySessionStore();
  const drive = await openDrive({ writer: await store.open('s'), signal: new AbortController().signal });
  const waiting = waitForSubmissions(drive, { pollMs: 5_000 });
  await drive.submit({ id: 'p1', kind: 'prompt', text: 'go' });
  assert.deepEqual((await waiting).map((s) => s.id), ['p1'], 'the hint wakes it before the poll');
  const stop = new AbortController();
  const idle = await openDrive({ writer: await store.open('t'), signal: new AbortController().signal });
  const stopped = waitForSubmissions(idle, { signal: stop.signal, pollMs: 5_000 });
  stop.abort();
  assert.deepEqual(await stopped, []);
});

test('zodShapeFromJsonSchema builds the tool shape from a JSON Schema, with the zod it is given', () => {
  const shape = zodShapeFromJsonSchema({ type: 'object', properties: { path: { type: 'string' }, lines: { type: 'integer' }, mode: { enum: ['a', 'b'] } }, required: ['path'] }, z);
  const schema = z.object(shape);
  assert.deepEqual(schema.parse({ path: 'x', mode: 'a' }), { path: 'x', mode: 'a' });
  assert.throws(() => schema.parse({ lines: 1 }));
  assert.throws(() => schema.parse({ path: 'x', mode: 'c' }));
});

test("a request for the session's smaller model is asked about and priced as that model, not the session's", async (t) => {
  // A policy that lets a body name the session's small model, and says which model a checked body asks for.
  const small = { ...policy, apply: (body) => ({ ...body, model: body.model === 'small-model' ? 'small-model' : 'session-model' }), modelOf: (body) => body.model };
  const priced = [];
  const { p, hooks } = await proxy(t, { policy: small, price: (model, usage) => { priced.push(model); return model === 'small-model' ? 0.0001 : 0.001; } });
  assert.equal((await send(p.url, { path: '/v1/test?beta=true', body: { model: 'small-model', input: 'title' } })).status, 200);
  assert.equal((await send(p.url, { path: '/v1/test?beta=true', body: { model: 'big', input: 'work' } })).status, 200);
  await until(() => hooks.after.length === 2, 'both bookings');
  assert.deepEqual(hooks.before.map((r) => r.model), ['small-model', 'session-model']);
  assert.deepEqual(priced, ['small-model', 'session-model']);
  assert.deepEqual(hooks.after.map((u) => u.usd), [0.0001, 0.001]);
  // A policy without modelOf, or one that throws, books the session's model, as before.
  const throwing = await proxy(t, { policy: { ...small, modelOf: () => { throw new Error('policy bug'); } } });
  assert.equal((await send(throwing.p.url, { path: '/v1/test?beta=true', body: { model: 'small-model', input: 'title' } })).status, 200);
  // The runner is asked, and the policy's failure logged, before the request is sent: the answer orders both.
  assert.deepEqual(throwing.hooks.before.map((r) => r.model), ['session-model']);
  assert.ok(throwing.hooks.logged.some((l) => /could not name the request's model/.test(l.message)));
});

test('two paid requests in flight through the proxy, answered in reverse: each is booked under its own turn, once', async (t) => {
  const { createHarnessRunner, modelPortFor, RUNNER_RECORDS } = await import('@parcha/agentrun-kernel');
  const { memorySessionStore } = await import('@parcha/agentrun-kernel/testing');
  const store = memorySessionStore();
  const ends = [];
  // The order is forced, never timed: the slow request is with the provider (admitted, turn 1) before the fast one is
  // sent, and it answers only once the fast one (turn 2) is booked. Each answer reports its own size as input tokens.
  const slowSent = signal();
  const fastBooked = signal();
  const booking = await modelPortFor(await store.open('chat:proxy'), { key: 'chat:proxy', onEvent: (e) => { if (e.type === 'request_end') { ends.push([e.turn, e.usage.input]); if (e.turn === 2) fastBooked.fire(); } } });
  const fetchStub = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.input === 'slow') { slowSent.fire(); await fastBooked.wait('the fast request booked'); }
    return new Response(sse({ in: body.input === 'slow' ? 100 : 7, out: 1 }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const p = await startModelProxy({ policy, model: 'session-model', origin: 'https://provider.invalid', credential: () => 'provider-secret', hooks: booking.models, price: () => 0.001, fetch: fetchStub }, KEY);
  t.after(() => p.close());
  const first = send(p.url, { path: '/v1/test?beta=true', body: { model: 'x', input: 'slow' } });
  await slowSent.wait('the slow request with the provider');
  const second = send(p.url, { path: '/v1/test?beta=true', body: { model: 'x', input: 'fast' } });
  await Promise.all([first, second]);
  await until(() => ends.length === 2, 'both answers booked');
  assert.deepEqual(ends, [[2, 7], [1, 100]], 'the fast (turn 2) answer first, then the slow (turn 1), each under its own turn');
  const turnsOf = async () => (await store.read('chat:proxy')).filter((r) => r.kind === RUNNER_RECORDS.turn).map((r) => r.data.turn);
  await until(async () => (await turnsOf()).length === 2, 'both turns recorded');
  assert.deepEqual(await turnsOf(), [2, 1]);
  void createHarnessRunner;
});

test("close() while one request is in flight and another waits on the runner: each is booked once, under its own turn", async () => {
  const { modelPortFor } = await import('@parcha/agentrun-kernel');
  const { memorySessionStore } = await import('@parcha/agentrun-kernel/testing');
  const ends = [];
  const booking = await modelPortFor(await memorySessionStore().open('chat:close'), { key: 'chat:close', onEvent: (e) => { if (e.type === 'request_end') ends.push([e.turn, e.usage.usd]); } });
  let admitSecond;
  const secondWaits = new Promise((resolve) => { admitSecond = resolve; });
  let n = 0;
  // The second request is admitted (its turn taken) and then waits, as a slow runner hook would, while close() begins.
  const hooks = { beforeRequest: async (r) => { const ticket = await booking.models.beforeRequest(r); if (++n === 2) await secondWaits; return ticket; }, afterRequest: (u, t) => booking.models.afterRequest(u, t) };
  // The first request's provider answer is still streaming when close() aborts it, and its teardown takes a moment, so it is
  // still in flight when the second is released.
  const fetchStub = async (_url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => setTimeout(() => reject(new Error('aborted')), 50), { once: true }));
  const p = await startModelProxy({ policy, model: 'session-model', origin: 'https://provider.invalid', credential: () => 'provider-secret', hooks, price: () => 0.001, fetch: fetchStub }, KEY);
  const first = send(p.url, { path: '/v1/test?beta=true' }).catch(() => {});
  while (n < 1) await new Promise((resolve) => setTimeout(resolve, 2));
  const second = send(p.url, { path: '/v1/test?beta=true' }).catch(() => {});
  while (n < 2) await new Promise((resolve) => setTimeout(resolve, 2));
  const closing = p.close();
  admitSecond();
  await closing;
  await Promise.all([first, second]);
  // Both bookings, the first after its teardown: bounded, never a fixed sleep.
  for (const end = Date.now() + 2000; ends.length < 2 && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 10));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(ends.sort((a, b) => a[0] - b[0]), [[1, null], [2, 0]], 'turn 1 cut by the close (unknown), turn 2 released at nothing: each once, under its own turn');
});

test("a stop that comes while a paid request's record is being written: the request never leaves, and it is booked withdrawn at a known $0, never cut", async (t) => {
  const { modelPortFor, RUNNER_RECORDS } = await import('@parcha/agentrun-kernel');
  const { memorySessionStore } = await import('@parcha/agentrun-kernel/testing');
  const store = memorySessionStore();
  const writer = await store.open('chat:stop');
  // The check before the write has passed; the stop comes while the request's record is held in its write.
  const writing = signal();
  const stopping = signal();
  const append = async (records) => {
    if (records.some((r) => r.kind === RUNNER_RECORDS.request)) { writing.fire(); await stopping.wait('the stop'); }
    return writer.append(records);
  };
  let stopped;
  const booking = await modelPortFor(writer, { key: 'chat:stop', append, stopped: () => stopped });
  let upstream = 0;
  const fetchStub = async () => { upstream++; return new Response(sse(), { status: 200, headers: { 'content-type': 'text/event-stream' } }); };
  const p = await startModelProxy({ policy, model: 'session-model', origin: 'https://provider.invalid', credential: () => 'provider-secret', hooks: booking.models, price: () => 0.001, fetch: fetchStub }, KEY);
  t.after(() => p.close());
  const sent = send(p.url, { path: '/v1/test?beta=true' });
  await writing.wait("the request's record in its write");
  stopped = new Error('the run was cancelled');
  stopping.fire();
  const res = await sent;
  assert.equal(upstream, 0, 'nothing reached the provider');
  assert.match(res.text, /the run was cancelled/, 'refused, by the stop');
  const turns = (await store.read('chat:stop')).filter((r) => r.kind === RUNNER_RECORDS.turn).map((r) => r.data);
  assert.deepEqual(turns, [{ turn: 1, usd: 0, unsent: true }], 'withdrawn, at $0');
  // A later process: nothing to book as cut, and the session's spend is known.
  const asked = [];
  const next = await modelPortFor(writer, { key: 'chat:stop', beforeRequest: ({ spentUsd, turn }) => void asked.push({ turn, spentUsd }) });
  await next.bookCut();
  assert.equal((await store.read('chat:stop')).filter((r) => r.kind === RUNNER_RECORDS.turn && r.data.cut).length, 0, 'never booked as cut');
  await next.models.beforeRequest({ model: 'session-model' });
  assert.deepEqual(asked, [{ turn: 2, spentUsd: 0 }], 'the next request is turn 2, at a known $0 spent');
});

test("a provider base with a path prefix: each request goes to the base's path plus the route's, in one hop, with its key, and nowhere else", async (t) => {
  const { modelPortFor } = await import('@parcha/agentrun-kernel');
  const { memorySessionStore } = await import('@parcha/agentrun-kernel/testing');
  const asked = [];
  const fetchStub = async (url, init) => {
    asked.push({ url: String(url), authorization: new Headers(init.headers).get('authorization') });
    return new Response(sse(), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  for (const [base, sent] of [['https://provider.invalid', 'https://provider.invalid/v1/test?beta=true'], ['https://provider.invalid/api', 'https://provider.invalid/api/v1/test?beta=true'], ['https://provider.invalid/api/', 'https://provider.invalid/api/v1/test?beta=true']]) {
    asked.length = 0;
    const booking = await modelPortFor(await memorySessionStore().open('base:path'), { key: 'base:path' });
    const p = await startModelProxy({ policy, model: 'session-model', origin: base, credential: () => 'provider-secret', hooks: booking.models, price: () => 0.001, fetch: fetchStub }, KEY);
    t.after(() => p.close());
    assert.equal((await send(p.url, { path: '/v1/test?beta=true' })).status, 200, base);
    assert.deepEqual(asked, [{ url: sent, authorization: 'Bearer provider-secret' }], base);
  }
});

test("a provider base with userinfo, a query, a fragment or a backslash is refused when the proxy starts: a key goes only where the base reads", async () => {
  const { modelPortFor } = await import('@parcha/agentrun-kernel');
  const { memorySessionStore } = await import('@parcha/agentrun-kernel/testing');
  // A base naming a user, built in two parts so the source holds no URL with a credential in it.
  for (const base of ['https://user' + ':pw@provider.invalid/api', 'https://provider.invalid/api?x=1', 'https://provider.invalid/api#y', 'https://provider.invalid/api\\..\\other']) {
    const booking = await modelPortFor(await memorySessionStore().open('base:bad'), { key: 'base:bad' });
    await assert.rejects(startModelProxy({ policy, model: 'session-model', origin: base, credential: () => 'provider-secret', hooks: booking.models, fetch: async () => { throw new Error('never sent'); } }, KEY), /base/, base);
  }
});

test("each booked request carries the ids its response headers gave (a gateway's call id, the provider's request id), recorded when the headers arrive: a request a crash cut after them keeps them, one cut before them has none, and nothing else of the response is kept", async (t) => {
  const { modelPortFor, RUNNER_RECORDS } = await import('@parcha/agentrun-kernel');
  const { memorySessionStore } = await import('@parcha/agentrun-kernel/testing');
  const store = memorySessionStore();
  const key = 'chat:ids';
  const ends = [];
  const onEvent = (e) => { if (e.type === 'request_end') ends.push([e.turn, e.usage.providerIds ?? null, e.usage.cut ?? false]); };
  const booking = await modelPortFor(await store.open(key), { key, onEvent });
  // As a LiteLLM gateway answers: its own call id (what its spend log records), and the provider's request id passed on.
  const ids = (n) => ({ 'x-litellm-call-id': `7a6d0296-8607-4ead-bddd-ac09e92c6c3${n}`, 'request-id': `req_011CUa${n}` });
  // Headers that are not ids, or not id-shaped, and must never be kept.
  const noise = { 'content-type': 'text/event-stream', 'set-cookie': 'session=provider-secret', 'anthropic-organization-id': 'org-1', 'x-request-id': 'has space, not an id' };
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const fetchStub = async (_url, init) => {
    const { input } = JSON.parse(init.body);
    if (input === 'answered') return new Response(sse(), { status: 200, headers: { ...noise, ...ids(1) } });
    // Its headers arrive, and the answer never ends: the provider saw it, and may bill it.
    if (input === 'cut-after-headers') return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('data: {"delta":"hi"}\n\n')); } }), { status: 200, headers: { ...noise, ...ids(2) } });
    // No answer at all before the crash.
    await held;
    throw new Error('never answered');
  };
  const p = await startModelProxy({ policy, model: 'session-model', origin: 'https://provider.invalid', credential: () => 'provider-secret', hooks: booking.models, price: () => 0.001, fetch: fetchStub }, KEY);
  t.after(async () => { release(); await p.close(); });
  await send(p.url, { path: '/v1/test?beta=true', body: { model: 'x', input: 'answered' } });
  send(p.url, { path: '/v1/test?beta=true', body: { model: 'x', input: 'cut-after-headers' } }).catch(() => {});
  send(p.url, { path: '/v1/test?beta=true', body: { model: 'x', input: 'cut-before-headers' } }).catch(() => {});
  const read = () => store.read(key);
  for (const end = Date.now() + 2_000; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 5))) {
    const records = await read();
    if (records.filter((r) => r.kind === RUNNER_RECORDS.request).length === 3 && records.some((r) => r.kind === RUNNER_RECORDS.response && r.data.turn === 2)) break;
  }
  // The crash: the next process books the two requests that never came back, once each.
  await (await modelPortFor(await store.open(key), { key, onEvent })).bookCut();
  const booked = (await read()).filter((r) => r.kind === RUNNER_RECORDS.turn).map((r) => [r.data.turn, r.data.providerIds ?? null, r.data.cut ?? false]);
  assert.deepEqual(booked, [[1, ids(1), false], [2, ids(2), true], [3, null, true]], 'answered with its ids; cut after the headers, with them (the provider saw it); cut before them, without');
  assert.deepEqual(ends, booked, 'request_end says the same');
  const text = JSON.stringify(await read());
  for (const kept of ['provider-secret', 'session=', 'org-1', 'has space']) assert.ok(!text.includes(kept), `${kept} is not in the records`);
});

test("two requests in flight, answered in reverse: each is booked with its own response's ids, under its own turn, never another's", async (t) => {
  const { modelPortFor, RUNNER_RECORDS } = await import('@parcha/agentrun-kernel');
  const { memorySessionStore } = await import('@parcha/agentrun-kernel/testing');
  const store = memorySessionStore();
  const key = 'chat:ids-overlap';
  // The provider's own id for each request, from its response. The order is forced, never timed: the slow request is
  // with the provider (admitted, turn 1) before the fast one is sent, and it answers only once the fast one is booked.
  const slowSent = signal();
  const fastBooked = signal();
  const booking = await modelPortFor(await store.open(key), { key, onEvent: (e) => { if (e.type === 'request_end' && e.turn === 2) fastBooked.fire(); } });
  const fetchStub = async (_url, init) => {
    const { input } = JSON.parse(init.body);
    if (input === 'slow') { slowSent.fire(); await fastBooked.wait('the fast request booked'); }
    return new Response(sse(), { status: 200, headers: { 'content-type': 'text/event-stream', 'request-id': `req_${input}`, 'x-litellm-call-id': `call-${input}` } });
  };
  const p = await startModelProxy({ policy, model: 'session-model', origin: 'https://provider.invalid', credential: () => 'provider-secret', hooks: booking.models, price: () => 0.001, fetch: fetchStub }, KEY);
  t.after(() => p.close());
  const first = send(p.url, { path: '/v1/test?beta=true', body: { model: 'x', input: 'slow' } });
  await slowSent.wait('the slow request with the provider');
  const second = send(p.url, { path: '/v1/test?beta=true', body: { model: 'x', input: 'fast' } });
  await Promise.all([first, second]);
  const count = async (kind) => (await store.read(key)).filter((r) => r.kind === kind).length;
  await until(async () => (await count(RUNNER_RECORDS.turn)) === 2 && (await count(RUNNER_RECORDS.response)) === 2, "both turns' records");
  const records = await store.read(key);
  const of = (kind) => records.filter((r) => r.kind === kind).map((r) => [r.data.turn, r.data.providerIds?.['request-id'], r.data.providerIds?.['x-litellm-call-id']]);
  assert.deepEqual(of(RUNNER_RECORDS.turn), [[2, 'req_fast', 'call-fast'], [1, 'req_slow', 'call-slow']], 'each turn has the ids its own response gave');
  assert.deepEqual(of(RUNNER_RECORDS.response), [[2, 'req_fast', 'call-fast'], [1, 'req_slow', 'call-slow']]);
});

// What a gateway (LiteLLM) says a response cost, as the broker sent it on 2026-10-28: a plain answer carries the figure;
// a streamed one's headers leave before it is priced, and say 0.0.
const LITELLM_PLAIN = { 'x-litellm-response-cost-original': '3.6999999999999997e-06', 'x-litellm-response-cost-discount-amount': '0.0', 'x-litellm-response-cost-margin-amount': '0.0', 'x-litellm-response-cost-margin-percent': '0.0', 'x-litellm-call-id': 'call-plain' };
const LITELLM_STREAMED = { 'x-litellm-response-cost-original': '0.0', 'x-litellm-response-cost-discount-amount': '0.0', 'x-litellm-response-cost-margin-amount': '0.0', 'x-litellm-response-cost-margin-percent': '0.0', 'x-litellm-call-id': 'call-streamed' };
const answering = (headers, body = sse()) => async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream', ...headers } });

test("a response's reported cost: only a positive number its gateway wrote, else unknown, never 0", () => {
  const cost = (headers) => reportedCostOf(new Headers(headers));
  assert.equal(cost({ 'x-litellm-response-cost': '0.0042' }), 0.0042);
  assert.equal(cost(LITELLM_PLAIN), 3.6999999999999997e-06, 'the figure before discount and margin, both reported 0');
  assert.equal(cost(LITELLM_STREAMED), undefined, 'a streamed answer\'s 0.0 is not a price');
  assert.equal(cost({ 'x-litellm-response-cost': '0.0042', 'x-litellm-response-cost-original': '0.0050' }), 0.0042, 'the gateway\'s own figure first');
  assert.equal(cost({ 'x-litellm-response-cost-original': '0.0050', 'x-litellm-response-cost-margin-amount': '0.001', 'x-litellm-response-cost-discount-amount': '0.0' }), undefined, 'a margin makes the original not what was paid');
  assert.equal(cost({ 'x-litellm-response-cost-original': '0.0050', 'x-litellm-response-cost-discount-amount': '0.001', 'x-litellm-response-cost-margin-amount': '0.0' }), undefined, 'a discount makes the original not what was paid');
  assert.equal(cost({ 'x-litellm-response-cost-original': '0.0050' }), undefined, 'without the discount and margin, the original says nothing of what was paid');
  for (const bad of ['0', '0.0', '-0.01', '1,5', 'NaN', 'Infinity', '1e400', '0x10', '', 'abc', '1001', '.5']) assert.equal(cost({ 'x-litellm-response-cost': bad }), undefined, bad);
  assert.equal(cost({}), undefined);
});

test('a response whose gateway reported its cost is booked at that figure, with the price table\'s beside it', async (t) => {
  const { p, hooks } = await proxy(t, { fetch: answering(LITELLM_PLAIN), price: () => 0.00375 });
  assert.equal((await send(p.url, { path: '/v1/test?beta=true' })).status, 200);
  assert.deepEqual(hooks.after, [{ input: 7, output: 2, cacheRead: 0, usd: 3.6999999999999997e-06, tableUsd: 0.00375, providerIds: { 'x-litellm-call-id': 'call-plain' } }]);
});

test('a streamed response, whose gateway reports 0.0 before pricing it, is booked at the price table\'s figure, estimated, never $0', async (t) => {
  const { p, hooks } = await proxy(t, { fetch: answering(LITELLM_STREAMED), price: () => 0.00375 });
  assert.equal((await send(p.url, { path: '/v1/test?beta=true' })).status, 200);
  assert.deepEqual(hooks.after, [{ input: 7, output: 2, cacheRead: 0, usd: 0.00375, estimated: true, providerIds: { 'x-litellm-call-id': 'call-streamed' } }]);
});

test("a provider's error answer costs nothing, whatever cost its headers name", async (t) => {
  const { p, hooks } = await proxy(t, { fetch: async () => new Response('{"error":"overloaded"}', { status: 529, headers: { 'x-litellm-response-cost': '0.5' } }) });
  await send(p.url, { path: '/v1/test?beta=true' });
  assert.deepEqual(hooks.after, [{ input: 0, output: 0, cacheRead: 0, usd: 0 }]);
});

test("an error answer the policy ends the run on (a plan's limit reached) is answered in the policy's words and keeps the provider's request ids for its records", async (t) => {
  const finalError = (status, text) => (status === 429 && /usage_limit_exceeded/.test(text) ? { message: 'The plan limit is reached.', code: 'plan_limit_reached' } : undefined);
  const ids = { 'x-request-id': 'req_plan_1', 'openai-request-id': 'req-openai-1' };
  const { p, hooks } = await proxy(t, {
    policy: { ...policy, finalError },
    fetch: async () => new Response('{"error":{"code":"usage_limit_exceeded"}}', { status: 429, headers: { 'content-type': 'application/json', ...ids, 'set-cookie': 'session=provider-secret' } }),
  });
  const r = await send(p.url, { path: '/v1/test?beta=true' });
  assert.equal(r.status, 400, 'answered at the refused status, which no client asks again on');
  assert.deepEqual(JSON.parse(r.text), { error: { message: 'The plan limit is reached.', type: 'agentrun_proxy', code: 'plan_limit_reached' } });
  await until(() => hooks.after.length === 1, "the request's booking");
  assert.deepEqual(hooks.after, [{ input: 0, output: 0, cacheRead: 0, usd: 0, providerIds: ids }], 'booked at nothing, with the ids the provider gave it');
  assert.equal(r.headers['set-cookie'], undefined, "nothing else of the provider's headers reaches the client");
});

test("the run's books keep each turn's figure and where it came from: the gateway's, with the table's beside it, or the table's, estimated", async (t) => {
  const { modelPortFor, RUNNER_RECORDS } = await import('@parcha/agentrun-kernel');
  const { memorySessionStore } = await import('@parcha/agentrun-kernel/testing');
  const store = memorySessionStore();
  const key = 'chat:reported-cost';
  const booking = await modelPortFor(await store.open(key), { key });
  const fetchStub = async (_url, init) => answering(JSON.parse(init.body).input === 'plain' ? LITELLM_PLAIN : LITELLM_STREAMED)();
  const p = await startModelProxy({ policy, model: 'session-model', origin: 'https://provider.invalid', credential: () => 'provider-secret', hooks: booking.models, price: () => 0.00375, fetch: fetchStub }, KEY);
  t.after(() => p.close());
  await send(p.url, { path: '/v1/test?beta=true', body: { model: 'x', input: 'plain' } });
  await send(p.url, { path: '/v1/test?beta=true', body: { model: 'x', input: 'streamed' } });
  await until(async () => (await store.read(key)).filter((r) => r.kind === RUNNER_RECORDS.turn).length === 2, 'both turns recorded');
  const turns = (await store.read(key)).filter((r) => r.kind === RUNNER_RECORDS.turn).map(({ data: { turn, usd, estimated, tableUsd } }) => ({ turn, usd, estimated, tableUsd }));
  assert.deepEqual(turns, [
    { turn: 1, usd: 3.6999999999999997e-06, estimated: undefined, tableUsd: 0.00375 },
    { turn: 2, usd: 0.00375, estimated: true, tableUsd: undefined },
  ]);
});

test("the host's own headers go on every forwarded request, paid and free, over any the client sent by that name, and never the credential's", async (t) => {
  const tags = 'job:j1,purpose:research,run:r1';
  const { p, forwarded } = await proxy(t, { headers: { 'x-litellm-tags': tags, 'X-Beta': 'host-value' } });
  // The client's x-beta is one the route forwards and the policy keeps (b1), so it reaches the host's headers: the host's wins.
  assert.equal((await send(p.url, { path: '/v1/test?beta=true', headers: { 'x-beta': 'b1', 'x-litellm-tags': 'job:forged' } })).status, 200);
  assert.equal((await send(p.url, { path: '/v1/test?beta=true' })).status, 200);
  // A free route (count_tokens, on Anthropic's policy) is forwarded with them too.
  assert.equal((await send(p.url, { path: '/v1/count' })).status, 200);
  assert.equal(forwarded.length, 3);
  for (const { headers } of forwarded) {
    const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    assert.equal(lower['x-litellm-tags'], tags, 'the host\'s tags, never the client\'s');
    assert.equal(lower['x-beta'], 'host-value', 'the host\'s value over the client\'s, whatever its case');
    assert.equal(Object.keys(headers).filter((k) => k.toLowerCase() === 'x-beta').length, 1, 'one header by that name');
    assert.equal(lower.authorization, 'Bearer provider-secret', 'the credential is the proxy\'s own');
  }
  const { p: plain, forwarded: none } = await proxy(t);
  await send(plain.url, { path: '/v1/test?beta=true' });
  assert.equal(Object.keys(none[0].headers).some((k) => k.toLowerCase() === 'x-litellm-tags'), false, 'without host headers, none is added');
});

test("a host's header is checked when the proxy starts: a name that is a token and not the proxy's own, a one-line value", async () => {
  assert.deepEqual(hostHeaderProblems({ 'x-litellm-tags': 'job:1' }), []);
  for (const [headers, said] of [
    [{ Authorization: 'Bearer x' }, /the header Authorization is the proxy's own/],
    [{ 'x-api-key': 'k' }, /x-api-key is the proxy's own/],
    [{ 'anthropic-beta': 'b' }, /anthropic-beta is the proxy's own/],
    [{ 'bad name': 'v' }, /not a token/],
    [{ 'x-tags': 'a\r\nInjected: 1' }, /one line of text/],
    [{ 'x-tags': 'v'.repeat(1025) }, /at most 1024/],
    [{ 'x-litellm-tags': 'job:東京' }, /one line of text an HTTP header can carry/],
    [{ 'x-tags': 'a\tb\u0007c' }, /one line of text an HTTP header can carry/],
    [{ 'x-tags': 'a\x7fb' }, /one line of text an HTTP header can carry/],
  ]) assert.match(hostHeaderProblems(headers).join('; '), said, JSON.stringify(headers).slice(0, 60));
  await assert.rejects(startModelProxy({ policy, model: 'm', origin: 'https://x.invalid', credential: () => 'c', hooks: {}, headers: { host: 'evil' } }, KEY), /the header host is the proxy's own/);
});

test("a header value an HTTP header can carry passes the check and is forwarded as given; one it cannot is refused before the proxy starts", async (t) => {
  assert.deepEqual(hostHeaderProblems({ 'x-tags': 'job:café\tteam' }), [], 'Latin-1 and a tab are header text');
  await assert.rejects(startModelProxy({ policy, model: 'm', origin: 'https://x.invalid', credential: () => 'c', hooks: {}, headers: { 'x-litellm-tags': 'job:東京' } }, KEY), /x-litellm-tags's value must be one line of text an HTTP header can carry/);
  const { p, forwarded } = await proxy(t, { headers: { 'x-tags': 'job:café' } });
  assert.equal((await send(p.url, { path: '/v1/test?beta=true' })).status, 200);
  assert.equal(Object.entries(forwarded[0].headers).find(([k]) => k.toLowerCase() === 'x-tags')?.[1], 'job:café');
});

test("the credential's header replaces a host's header of the same name in any case, so the provider gets one value, the credential", async (t) => {
  const gateway = { ...policy, authHeaders: (credential) => ({ 'x-gateway-key': credential }) };
  const { p, forwarded } = await proxy(t, { policy: gateway, headers: { 'X-Gateway-Key': 'host-value' } });
  assert.equal((await send(p.url, { path: '/v1/test?beta=true' })).status, 200);
  const keys = Object.entries(forwarded[0].headers).filter(([k]) => k.toLowerCase() === 'x-gateway-key');
  assert.deepEqual(keys, [['x-gateway-key', 'provider-secret']]);
});

// A response's ids are booked as its headers arrive (runner.response), before the client gets anything. These pin what
// a request is booked as when that write is held or refused: the money always once, the ids whenever this process could
// still write them. The residual is stated in the names: a process that dies inside the held write, or that writes only
// records other than the booking's own after a refused one, loses the ids, and the request is still booked once, cut,
// at an unknown cost. The provider is an injectable fetch and the store a memory one, as for the proxy's other tests.
const carriedIds = (n) => ({ 'x-litellm-call-id': `call-carry-${n}`, 'request-id': `req_carry${n}` });
/** A booking whose writes of runner.response can be held (`hold`) or refused (`refuse` returns true), the proxy over it
 *  with its log kept, and `reopen()`: the next process on the same store, which books what a crash cut off. */
async function carrySetup(t, key, { fetch, hold, refuse, holdRequest, stopped }) {
  const { modelPortFor, RUNNER_RECORDS } = await import('@parcha/agentrun-kernel');
  const { memorySessionStore } = await import('@parcha/agentrun-kernel/testing');
  const store = memorySessionStore();
  const writer = await store.open(key);
  const append = async (records) => {
    if (holdRequest && records.some((r) => r.kind === RUNNER_RECORDS.request)) await holdRequest(records);
    if (records.some((r) => r.kind === RUNNER_RECORDS.response)) {
      if (hold) await hold();
      if (refuse?.(records)) throw new Error('commit timed out');
    }
    return writer.append(records);
  };
  const booking = await modelPortFor(writer, { key, append, ...(stopped ? { stopped } : {}) });
  const logged = [];
  const p = await startModelProxy({ policy, model: 'session-model', origin: 'https://provider.invalid', credential: () => 'provider-secret', hooks: booking.models, price: () => 0.001, fetch, log: (message, detail) => logged.push({ message, ...detail }) }, KEY);
  const read = () => store.read(key);
  const of = async (kind) => (await read()).filter((r) => r.kind === kind).map((r) => r.data);
  const reopen = async () => (await modelPortFor(await store.open(key), { key })).bookCut();
  return { p, logged, read, of, reopen, RUNNER_RECORDS };
}
const answered = (n) => new Response(sse(), { status: 200, headers: { 'content-type': 'text/event-stream', ...carriedIds(n) } });
const neverEnds = (n) => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('data: {"delta":"hi"}\n\n')); } }), { status: 200, headers: { 'content-type': 'text/event-stream', ...carriedIds(n) } });

test("residual: a process that dies while its response's ids are being written loses them; the client had nothing yet, and the request is booked once, cut, at an unknown cost", async (t) => {
  const holding = signal();
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const { p, of, reopen, RUNNER_RECORDS } = await carrySetup(t, 'chat:carry-held', { fetch: async () => neverEnds(1), hold: async () => { holding.fire(); await held; }, refuse: () => true });
  t.after(async () => { release(); await p.close(); });
  // A raw client, to see whether anything of the response reached it while the write is held.
  let got = false;
  const { port } = new URL(p.url);
  const req = request({ host: '127.0.0.1', port, method: 'POST', path: '/v1/test?beta=true', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, (res) => { got = true; res.resume(); });
  req.on('error', () => {});
  req.end(JSON.stringify({ model: 'x', input: 'held' }));
  await holding.wait('the write of the response ids, held');
  // Nothing is forwarded before that write resolves (the proxy awaits it before writing the head): a client that has the
  // answer before its ids are booked would hold a response the booking can't name.
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(got, false, 'the client has nothing while the ids are being written');
  // The process dies there: the next one books the request, once, cut, with no ids (they were never written).
  await reopen();
  assert.deepEqual(await of(RUNNER_RECORDS.turn), [{ usd: null, cut: true, turn: 1 }], 'booked once, cut, unknown, no ids');
  assert.deepEqual(await of(RUNNER_RECORDS.response), [], 'no response record');
});

test("a refused write of a response's ids: the stream completes, the proxy says so once, and the request is booked once with its ids in its answer's record, which carries them so they are not written again", async (t) => {
  let first = true;
  const { p, logged, of, RUNNER_RECORDS } = await carrySetup(t, 'chat:carry-refused', { fetch: async (_url, init) => answered(JSON.parse(init.body).input), refuse: () => { const refused = first; first = false; return refused; } });
  t.after(() => p.close());
  const r = await send(p.url, { path: '/v1/test?beta=true', body: { model: 'x', input: 1 } });
  assert.equal(r.status, 200);
  assert.match(r.text, /"done":true/, 'the whole answer reached the client');
  assert.deepEqual(logged.filter((l) => /responded threw/.test(l.message)).map((l) => l.message), ["model proxy (test): responded threw; the request's ids are kept with its booking only"]);
  // A second request: its own records are written, and the first's refused response record is not among them, since
  // the first's runner.turn already carried its ids.
  assert.equal((await send(p.url, { path: '/v1/test?beta=true', body: { model: 'x', input: 2 } })).status, 200);
  await until(async () => (await of(RUNNER_RECORDS.turn)).length === 2, 'both answers booked');
  const usage = { input: 7, output: 2, cacheRead: 0, cacheWrite: 0 };
  assert.deepEqual(await of(RUNNER_RECORDS.turn), [{ turn: 1, usd: 0.001, usage, estimated: true, providerIds: carriedIds(1), bookedUsd: 0.001, rule: 'answered' }, { turn: 2, usd: 0.001, usage, estimated: true, providerIds: carriedIds(2), bookedUsd: 0.001, rule: 'answered' }], 'each booked once, with its tokens, its ids, and the figure the booking rule gave it');
  assert.deepEqual((await of(RUNNER_RECORDS.response)).map((d) => d.turn), [2], "turn 1's ids are in its runner.turn only, never written twice");
});

test("a refused write of a response's ids, then the stream cut with the process alive: booked once at an unknown cost, with its ids", async (t) => {
  const { p, of, reopen, RUNNER_RECORDS } = await carrySetup(t, 'chat:carry-cut', {
    fetch: async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('data: {"delta":"hi"}\n\n')); c.error(new Error('cut')); } }), { status: 200, headers: { 'content-type': 'text/event-stream', ...carriedIds(1) } }),
    refuse: () => true,
  });
  t.after(() => p.close());
  await send(p.url, { path: '/v1/test?beta=true', body: { model: 'x', input: 'cut' } }).catch(() => {});
  await until(async () => (await of(RUNNER_RECORDS.turn)).length === 1, 'the cut request booked');
  await reopen();
  assert.deepEqual(await of(RUNNER_RECORDS.turn), [{ turn: 1, usd: null, estimated: true, providerIds: carriedIds(1), bookedUsd: null, rule: 'lost:error_after' }], 'once, unknown, with its ids and the booking rule (no hold here: unknown); the next process books nothing more');
});

test("a refused write of a response's ids is carried into the booking's next write: a process that dies before that request ends still leaves its ids for the cut (residual: one that writes nothing more of its own booking first loses them)", async (t) => {
  let first = true;
  const { p, logged, of, reopen, RUNNER_RECORDS } = await carrySetup(t, 'chat:carry-next', {
    fetch: async (_url, init) => (JSON.parse(init.body).input === 'hangs' ? neverEnds(1) : answered(2)),
    refuse: () => { const refused = first; first = false; return refused; },
  });
  t.after(() => p.close());
  send(p.url, { path: '/v1/test?beta=true', body: { model: 'x', input: 'hangs' } }).catch(() => {});
  await until(() => logged.some((l) => /responded threw/.test(l.message)), "the refused write of turn 1's ids");
  // The booking writes again for a request of its own: the next request's runner.request carries turn 1's ids first.
  assert.equal((await send(p.url, { path: '/v1/test?beta=true', body: { model: 'x', input: 'answered' } })).status, 200);
  await until(async () => (await of(RUNNER_RECORDS.turn)).length === 1, 'turn 2 booked');
  assert.deepEqual(await of(RUNNER_RECORDS.response), [{ turn: 1, providerIds: carriedIds(1), late: true }, { turn: 2, providerIds: carriedIds(2) }], "turn 1's ids, carried and marked late");
  // The process dies with turn 1 still open: the next one books it once, cut, unknown, under the ids it carried.
  await reopen();
  assert.deepEqual((await of(RUNNER_RECORDS.turn)).filter((d) => d.turn === 1), [{ usd: null, cut: true, turn: 1, providerIds: carriedIds(1) }], 'the cut keeps the ids');
});

test("a carried response record whose own next write is refused stays carried: that request is refused, the next write carries it, and a later crash's cut keeps the ids", async (t) => {
  // The writes that hold a response record, in order: turn 1's ids (refused), the next request's record carrying them
  // (refused too), then everything after (written).
  let writes = 0;
  const { p, logged, of, reopen, RUNNER_RECORDS } = await carrySetup(t, 'chat:carry-restored', {
    fetch: async (_url, init) => (JSON.parse(init.body).input === 'hangs' ? neverEnds(1) : answered(3)),
    refuse: () => ++writes <= 2,
  });
  t.after(() => p.close());
  send(p.url, { path: '/v1/test?beta=true', body: { model: 'x', input: 'hangs' } }).catch(() => {});
  await until(() => logged.some((l) => /responded threw/.test(l.message)), "the refused write of turn 1's ids");
  // The next request's record can't be written: it is refused, never sent, and costs no turn.
  const refused = await send(p.url, { path: '/v1/test?beta=true', body: { model: 'x', input: 'refused' } });
  assert.notEqual(refused.status, 200, 'a request whose record could not be written is refused');
  assert.equal(writes, 2, 'its write carried turn 1 ids and was refused');
  // The one after carries them, and is written.
  assert.equal((await send(p.url, { path: '/v1/test?beta=true', body: { model: 'x', input: 'third' } })).status, 200);
  await until(async () => (await of(RUNNER_RECORDS.turn)).length === 1, 'the third request booked');
  assert.deepEqual(await of(RUNNER_RECORDS.response), [{ turn: 1, providerIds: carriedIds(1), late: true }, { turn: 2, providerIds: carriedIds(3) }], "turn 1's ids, carried past the refused write");
  await reopen();
  assert.deepEqual((await of(RUNNER_RECORDS.turn)).filter((d) => d.turn === 1), [{ usd: null, cut: true, turn: 1, providerIds: carriedIds(1) }], 'the cut keeps the ids');
});

test("a response's ids refused while the next request's record is written, then a stop: the withdrawal of that request carries them, and a later crash's cut keeps them", async (t) => {
  // The order is forced: request 2's record is being written (held) when request 1's headers arrive and their write is
  // refused; the stop comes before request 2's record resolves, so request 2 is withdrawn, never sent.
  const turn1Headers = signal();
  let releaseHeaders;
  const headersHeld = new Promise((resolve) => { releaseHeaders = resolve; });
  const request2Writing = signal();
  let releaseRequest2;
  const request2Held = new Promise((resolve) => { releaseRequest2 = resolve; });
  let stop;
  const { p, logged, of, reopen, RUNNER_RECORDS } = await carrySetup(t, 'chat:carry-withdrawn', {
    fetch: async (_url, init) => { if (JSON.parse(init.body).input === 'first') { turn1Headers.fire(); await headersHeld; return neverEnds(1); } return answered(2); },
    holdRequest: async (records) => { if (records.some((r) => r.kind === RUNNER_RECORDS.request && r.data.turn === 2)) { request2Writing.fire(); await request2Held; } },
    // Only turn 1's own write of its ids is refused; the write that carries them is not.
    refuse: (records) => records.some((r) => r.kind === RUNNER_RECORDS.response && r.data.turn === 1 && !r.data.late),
    stopped: () => stop,
  });
  t.after(async () => { releaseHeaders(); releaseRequest2(); await p.close(); });
  send(p.url, { path: '/v1/test?beta=true', body: { model: 'x', input: 'first' } }).catch(() => {});
  await turn1Headers.wait('request 1 with the provider');
  const second = send(p.url, { path: '/v1/test?beta=true', body: { model: 'x', input: 'second' } }).catch((e) => e);
  await request2Writing.wait("request 2's record being written");
  releaseHeaders();
  await until(() => logged.some((l) => /responded threw/.test(l.message)), "turn 1's ids refused");
  stop = new Error('the session has stopped');
  releaseRequest2();
  const refused = await second;
  assert.ok(refused instanceof Error || refused.status !== 200, 'request 2 is withdrawn, never answered');
  await until(async () => (await of(RUNNER_RECORDS.turn)).some((d) => d.unsent), 'request 2 withdrawn');
  assert.deepEqual(await of(RUNNER_RECORDS.response), [{ turn: 1, providerIds: carriedIds(1), late: true }], "turn 1's ids, carried by the withdrawal's write");
  // The process dies with turn 1 open: the next one books it once, cut, with the ids the withdrawal carried.
  await reopen();
  const turns = await of(RUNNER_RECORDS.turn);
  assert.deepEqual(turns.filter((d) => d.turn === 2), [{ turn: 2, usd: 0, unsent: true }], 'request 2 withdrawn at $0');
  assert.deepEqual(turns.filter((d) => d.turn === 1), [{ usd: null, cut: true, turn: 1, providerIds: carriedIds(1) }], 'the cut keeps the ids');
});

// The deployment a gateway says served a request: LiteLLM's x-litellm-model-api-base, kept as its host alone (servedHost),
// so the host can say whose money the request drew; never the rest of the address, and nothing that is no host.
const AZURE_BASE = { 'x-litellm-model-api-base': 'https://acme-east.openai.azure.com/openai/deployments/gpt-5-mini?api-version=2025-01-01' };
const OPENAI_BASE = { 'x-litellm-model-api-base': 'https://api.openai.com/v1' };

test("a response's served host: the host of its gateway's api_base, lowercased, else none", async () => {
  const { servedHostOf } = await import('@parcha/agentrun-kernel/host');
  const host = (headers) => servedHostOf(new Headers(headers));
  assert.equal(host(AZURE_BASE), 'acme-east.openai.azure.com');
  assert.equal(host(OPENAI_BASE), 'api.openai.com');
  assert.equal(host({ 'x-litellm-model-api-base': 'API.Anthropic.COM' }), 'api.anthropic.com', 'a bare host');
  for (const bad of ['', 'not a host', 'https://user@api.openai.com', 'javascript:alert(1)', 'https://', `https://${'a'.repeat(300)}.com`]) assert.equal(host({ 'x-litellm-model-api-base': bad }), undefined, JSON.stringify(bad));
  assert.equal(host({}), undefined);
});

test("a response its gateway says an azure deployment served is booked with that host; the same model served by openai with openai's; one that names none with none", async (t) => {
  for (const [headers, served] of [[AZURE_BASE, 'acme-east.openai.azure.com'], [OPENAI_BASE, 'api.openai.com'], [{}, undefined]]) {
    const streamed = await proxy(t, { fetch: answering({ ...LITELLM_STREAMED, ...headers }), price: () => 0.00375 });
    assert.equal((await send(streamed.p.url, { path: '/v1/test?beta=true' })).status, 200);
    assert.equal(streamed.hooks.after.length, 1);
    assert.equal(streamed.hooks.after[0].servedHost, served, `streamed: ${served}`);
    const plain = await proxy(t, { fetch: async () => new Response(JSON.stringify({ usage: { in: 7, out: 2 } }), { status: 200, headers: { 'content-type': 'application/json', ...LITELLM_PLAIN, ...headers } }), price: () => 0.00375 });
    assert.equal((await send(plain.p.url, { path: '/v1/test?beta=true' })).status, 200);
    assert.equal(plain.hooks.after[0].servedHost, served, `unstreamed: ${served}`);
  }
});
