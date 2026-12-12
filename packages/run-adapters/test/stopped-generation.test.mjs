// A request a person stopped part way on OpenRouter is told to the host with OpenRouter's id of its answer
// (`stoppedGeneration`), read from the start of its body, so the host can ask OpenRouter what it cost. Only on an origin
// whose answers state their cost (OpenRouter's, a translation route's), and only an id of OpenRouter's form.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { openRouterGenerationOf, ROUTE_ORIGIN, startModelProxy } from '@parcha/agentrun-kernel/host';

const KEY = 'session-key-for-tests';
const policy = {
  id: 'test',
  routes: [{ method: 'POST', path: '/v1/test' }],
  keyOf: (headers) => { const auth = String(headers.authorization ?? ''); return auth.startsWith('Bearer ') ? auth.slice(7) : ''; },
  authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
  apply: (body) => ({ ...body, model: 'session-model' }),
  usageOf: (text) => {
    const m = [...text.matchAll(/"usage":\{"in":(\d+),"out":(\d+)\}/g)].at(-1);
    return m ? { input: Number(m[1]), output: Number(m[2]), cacheRead: 0 } : undefined;
  },
};

/** A provider that sends `text` and holds its stream open until the proxy aborts it. */
const holding = (text) => async (_url, init) => new Response(new ReadableStream({
  start(c) { c.enqueue(new TextEncoder().encode(text)); init.signal.addEventListener('abort', () => c.error(new Error('aborted')), { once: true }); },
}), { status: 200, headers: { 'content-type': 'text/event-stream' } });

/** A proxy on `origin` whose provider sends `text` and holds; a client that leaves once its first piece came. */
async function stopAfterFirst(t, origin, text) {
  const after = [];
  const p = await startModelProxy({
    policy, model: 'session-model', origin, credential: () => 'provider-secret', log: () => {},
    hooks: { beforeRequest: async () => {}, afterRequest: async (u) => { after.push(u); } },
    price: () => 0.001, fetch: holding(text),
  }, KEY);
  t.after(() => p.close());
  await new Promise((resolve) => {
    const { hostname, port } = new URL(p.url);
    const req = request({ host: hostname, port, method: 'POST', path: '/v1/test', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, (res) => res.once('data', () => (req.destroy(), resolve())));
    req.on('error', () => resolve());
    req.end(JSON.stringify({ model: 'other', input: 'hi' }));
  });
  for (let i = 0; i < 300 && after.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(after.length, 1, 'the stopped request is told once');
  return after[0];
}

const GEN = 'gen-1765396800-AbCdEfGhIjKlMnOpQrSt';

test('openRouterGenerationOf: the id a chat completion chunk, a Responses stream and the Gemini translation name; nothing else', () => {
  assert.equal(openRouterGenerationOf(`data: {"id":"${GEN}","choices":[{"delta":{"content":"one"}}]}\n\n`), GEN, 'a chat completion chunk');
  assert.equal(openRouterGenerationOf(`event: response.created\ndata: {"type":"response.created","response":{"id":"${GEN}","status":"in_progress"}}\n\n`), GEN, "a Responses stream's response");
  assert.equal(openRouterGenerationOf(`data: {"candidates":[],"modelVersion":"gemini-4-neon","responseId":"${GEN}"}\n\n`), GEN, "serve's Gemini translation");
  assert.equal(openRouterGenerationOf('data: {"id":"msg_01abc","type":"message"}\n\n'), undefined, 'an id of another form');
  assert.equal(openRouterGenerationOf(': OPENROUTER PROCESSING\n\n'), undefined, 'a keep-alive comment only');
  assert.equal(openRouterGenerationOf(`data: {"text":"\\"id\\": \\"gen-x\\""}`), undefined, 'not an id field');
});

test("a stop on OpenRouter's origin tells the host OpenRouter's id of the answer, beside what streamed", async (t) => {
  const piece = `data: {"id":"${GEN}","choices":[{"delta":{"content":"one"}}]}\n\n`;
  const told = await stopAfterFirst(t, 'https://openrouter.ai/api', piece);
  assert.equal(told.usd, null);
  assert.equal(told.stoppedGeneration, GEN);
  assert.equal(told.stoppedAfterBytes, Buffer.byteLength(piece));
});

test("a stop on a translation route's origin (it passes OpenRouter's figures and id on) tells the id too", async (t) => {
  const told = await stopAfterFirst(t, ROUTE_ORIGIN, `data: {"candidates":[{"content":{"parts":[{"text":"one"}]}}],"responseId":"${GEN}"}\n\n`);
  assert.equal(told.stoppedGeneration, GEN);
});

test("a stop on any other origin, or on OpenRouter's with no id in what came, tells no id: the host books its bound", async (t) => {
  const elsewhere = await stopAfterFirst(t, 'https://provider.invalid', `data: {"id":"${GEN}","delta":"one"}\n\n`);
  assert.equal(elsewhere.stoppedGeneration, undefined, "another provider's ids are never looked up at OpenRouter");
  assert.ok(elsewhere.stoppedAfterBytes > 0);
  const quiet = await stopAfterFirst(t, 'https://openrouter.ai/api', ': OPENROUTER PROCESSING\n\n');
  assert.equal(quiet.stoppedGeneration, undefined, 'hidden reasoning with only a keep-alive: no id');
  assert.equal(quiet.usd, null);
});
