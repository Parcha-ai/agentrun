// A harness that runs sub-agents of its own names the conversation each model request and paid call is asked in. The
// proxy reads a child's from what its CLI sends (ProviderPolicy.conversationFrom), and takes no request it cannot tell
// for the main conversation's; and a paid call waits for the room a sibling's request holds, never for a request it may
// itself be running under. No network: the provider is a scripted fetch.
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { modelPortFor } from '@parcha/agentrun-kernel';
import { startModelProxy } from '@parcha/agentrun-kernel/host';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import * as cap from '../dist/kernel/cap/index.js';

const KEY = 'session-key-for-tests';

/** A proxy whose client says `x-child` on a child's requests: what the runner was asked, and how each request ended. */
async function proxied(t) {
  const asked = [];
  let sent = 0;
  const policy = {
    id: 'test',
    routes: [{ method: 'POST', path: '/v1/test' }],
    keyOf: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
    authHeaders: () => ({}),
    apply: (body) => ({ ...body, model: 'session-model' }),
    conversationFrom: (_body, { headers }) => headers['x-child'],
    usageOf: () => ({ input: 7, output: 2, cacheRead: 0 }),
  };
  const hooks = { beforeRequest: async (request) => (asked.push(request), { turn: asked.length }), afterRequest: async () => {} };
  const p = await startModelProxy({ policy, model: 'session-model', origin: 'https://provider.invalid', credential: () => 'secret', hooks, price: () => 0.001, log: () => {}, fetch: async () => (sent++, new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } })) }, KEY);
  t.after(() => p.close());
  const ask = async (headers) => (await fetch(`${p.url}/v1/test`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}`, ...headers }, body: '{}' })).status;
  return { asked, ask, sent: () => sent };
}

test("a child's request is asked under its own id and is no answer of the turn; the main conversation's is asked with none", async (t) => {
  const { asked, ask } = await proxied(t);
  assert.deepEqual([await ask({ 'x-child': 'child-1' }), await ask({})], [200, 200]);
  assert.deepEqual(asked.map(({ conversation, unanswered }) => [conversation, unanswered]), [['child-1', true], [undefined, undefined]]);
});

test("a request whose conversation is no id is refused unsent, never taken for the main one's", async (t) => {
  const { asked, ask, sent } = await proxied(t);
  assert.equal(await ask({ 'x-child': 'not an id' }), 400);
  assert.deepEqual([asked.length, sent()], [0, 0]);
});

const SESSION = 'cli';
/** A $1 run with one session, on a model whose request holds $0.60, and paid calls of $0.50. */
async function capped() {
  const store = memorySessionStore();
  const model = { id: 'm', api: 'anthropic-messages', price: { input: 1, output: 0 }, outputCeiling: null };
  const run = cap.runCap({ sessions: store, capUsd: () => 1, modelOf: () => model, waitStallMs: 2_000 });
  const booking = await modelPortFor(await store.open(SESSION), { key: SESSION, label: SESSION, beforeRequest: run.before });
  const tools = await run.tools(await store.open(cap.TOOL_SESSION));
  const request = (conversation) => booking.models.beforeRequest({ model: 'm', inputTokensMax: 600_000, ...(conversation ? { conversation } : {}) });
  const settle = (ticket) => booking.models.afterRequest({ input: 100_000, output: 0, cacheRead: 0, usd: 0.1 }, ticket);
  const call = (id, within) => tools.admit({ id, name: 'web_fetch', holdUsd: 0.5, basis: 'a fetch', under: SESSION, within }).then(() => 'admitted', (error) => error);
  return { request, settle, call, tools };
}
/** `promise`'s value if it comes within 1.2 s, longer than any pause between two asks, else "waiting". */
const soon = (promise) => Promise.race([promise, sleep(1_200).then(() => 'waiting')]);

test("a child's paid call waits for the room a sibling's request holds, and goes once that settles", async () => {
  const { request, settle, call } = await capped();
  const sibling = await request('child-b');
  const asked = call('fetch', ['child-a']);
  assert.equal(await soon(asked), 'waiting');
  await settle(sibling);
  assert.equal(await asked, 'admitted');
});

for (const [who, holder, within] of [
  ['its own conversation', 'child-a', ['child-a']],
  ['a conversation it descends from', 'child-a', ['grandchild', 'child-a']],
  ['the main conversation', undefined, ['child-a']],
]) {
  test(`a paid call is refused at once, never left waiting, when the room is held by a request of ${who}`, async () => {
    const { request, call } = await capped();
    await request(holder);
    const refused = await soon(call('fetch', within));
    assert.ok(refused instanceof cap.CapRefused && !refused.forGood, String(refused));
  });
}

test("two children whose requests stay open until their own paid calls return never wait on each other", async () => {
  const { request, call } = await capped();
  await request('child-b');
  const first = call('a', ['child-a']);
  assert.equal(await soon(first), 'waiting', 'child-b may still settle');
  // child-b's own call waits behind it: child-b's request cannot settle before that call is done.
  const second = call('b', ['child-b']);
  const ends = await Promise.all([soon(first), soon(second)]);
  assert.ok(ends.every((end) => end instanceof cap.CapRefused), String(ends));
});
