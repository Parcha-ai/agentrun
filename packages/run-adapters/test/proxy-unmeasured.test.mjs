// A run with no spend cap holds nothing, so its model proxy measures none of its requests (ModelProxyHooks.measures):
// no input bound, no local count, no comparison with the session's last billed request (which re-serializes the whole
// transcript), no expected cache. A host's note (a sandbox's words, say) still goes, unmeasured. With measures absent,
// or true, every request is measured as before.
// No network: the provider is a scripted fetch.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startModelProxy } from '@parcha/agentrun-kernel/host';

const KEY = 'session-key-for-tests';
const ask = { role: 'user', content: 'What is the capital of France?' };
const call = { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'lookup', input: { q: 'capital of France' } }] };
const result = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Paris.' }] };
const first = { model: 'claude-main', max_tokens: 4_096, stream: true, messages: [ask] };
const second = { ...first, messages: [ask, call, result] };

/** A proxy whose policy counts every call to each measuring hook, and whose host answers `measures` with `measures`. */
async function proxied(t, measures, noteText) {
  const calls = { overhead: 0, local: 0, inputAfter: 0, cachedAfter: 0, note: 0 };
  const asked = [];
  const sentBodies = [];
  const policy = {
    id: 'messages',
    routes: [{ method: 'POST', path: '/v1/messages' }],
    keyOf: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
    authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
    apply: (body) => body,
    modelOf: (body) => body.model,
    usageOf: () => ({ input: 4, output: 10, cacheRead: 600, cacheWrite: 296 }),
    serverInputOverhead: () => { calls.overhead += 1; return 0; },
    countInputLocally: () => { calls.local += 1; return 10; },
    inputAfter: () => { calls.inputAfter += 1; return 5; },
    cachedAfter: () => { calls.cachedAfter += 1; return 3; },
    addNote: (body, note) => ({ ...body, messages: [...body.messages, { role: 'user', content: note }] }),
  };
  const hooks = {
    beforeRequest: async (r) => void asked.push(r),
    afterRequest: async () => {},
    note: () => { calls.note += 1; return calls.note === 1 ? noteText : undefined; },
    ...(measures === undefined ? {} : { measures: () => measures }),
  };
  const p = await startModelProxy({ policy, model: 'claude-main', origin: 'https://gateway.example/api', credential: () => 'provider-secret', hooks, price: () => 0.001, log: () => {}, fetch: async (_url, init) => { sentBodies.push(JSON.parse(String(init.body))); return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }); } }, KEY);
  t.after(() => p.close());
  const send = async (body, written = JSON.stringify(body)) => (await fetch(new URL('/v1/messages', p.url), { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }, body: written })).text();
  return { calls, asked, send, sentBodies };
}

test('a host with no cap: the proxy measures nothing, and the host is asked with no input bound', async (t) => {
  const { calls, asked, send } = await proxied(t, false);
  await send(first);
  await send(second);
  assert.equal(asked.length, 2, 'each request is still admitted and booked');
  assert.deepEqual(calls, { overhead: 0, local: 0, inputAfter: 0, cachedAfter: 0, note: 2 });
  assert.equal(asked[0].inputTokensMax, undefined);
  assert.equal(asked[1].inputTokensMax, undefined);
  assert.equal(asked[1].inputTokensCached, undefined);
});

test('a host with a cap, or one that does not say: every request is measured as before', async (t) => {
  for (const measures of [true, undefined]) {
    const { calls, asked, send } = await proxied(t, measures);
    await send(first);
    await send(second);
    assert.equal(calls.overhead, 2, `measures ${measures}: the overhead of each request`);
    assert.equal(calls.local, 2, `measures ${measures}: a local count of each`);
    assert.equal(calls.inputAfter, 1, `measures ${measures}: the second bounded by the first's bill`);
    assert.equal(calls.cachedAfter, 1, `measures ${measures}: the second's expected cache`);
    assert.equal(calls.note, 2, `measures ${measures}: the note is asked for each`);
    assert.equal(asked[1].inputTokensMax, 5);
    assert.equal(asked[1].inputTokensCached, 3);
  }
});

test("a host with no cap: its note still reaches the model once, unmeasured", async (t) => {
  const { calls, asked, send, sentBodies } = await proxied(t, false, 'The sandbox was replaced.');
  await send(first);
  await send(second);
  assert.equal(calls.overhead, 0, 'the body with the note is not measured either');
  const carried = sentBodies.map((b) => JSON.stringify(b).includes('The sandbox was replaced.'));
  assert.deepEqual(carried, [true, false], 'the first request carries the note, no later one');
  assert.equal(asked[0].noted, true);
  assert.equal(asked[0].inputTokensMax, undefined);
});

test("a request that asks for an hour's cache writes says so to its host; one that only quotes such a marker does not", async (t) => {
  const { asked, send } = await proxied(t, true);
  const marked = (cache_control) => ({ ...first, messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi', cache_control }] }] });
  await send(marked({ type: 'ephemeral', ttl: '1h' }));
  await send(marked({ type: 'ephemeral' }));
  await send({ ...first, messages: [{ role: 'user', content: 'What does {"ttl":"1h"} do?' }] });
  assert.deepEqual(asked.map((request) => request.cacheWriteLong), [true, undefined, undefined]);
});

test("a client that writes its body with spaces asks for an hour's cache writes all the same", async (t) => {
  const { asked, send } = await proxied(t, true);
  const body = { ...first, messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi', cache_control: { type: 'ephemeral', ttl: '1h' } }] }] };
  const written = JSON.stringify(body, null, 1);
  assert.ok(written.includes('"ttl": "1h"'), written);
  await send(body, written);
  assert.equal(asked[0].cacheWriteLong, true);
});
