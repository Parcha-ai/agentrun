// What of a request its provider is expected to read from its cache (ProviderPolicy.cachedAfter): the model proxy keeps,
// by model, the last request of the client's own whose answer reported its input, with the part of it read from and
// written to the cache and when it was read, and hands the host that figure for a later request that carries it whole,
// within CACHE_WARM_MS of it (ProxyRequest.inputTokensCached). On Messages, what the earlier request read and wrote; on
// Responses, the earlier request's whole input in OpenAI's 128-token steps, from 1,024 tokens. An expectation, never a
// bound: the input bound stays as it is. No network: the provider is a scripted fetch.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CACHE_WARM_MS, messagesCachedAfter, messagesInputAfter, responsesCachedAfter, responsesCachedAfterRecord, responsesReportedCachedAfter, startModelProxy } from '@parcha/agentrun-kernel/host';

const KEY = 'session-key-for-tests';
const tools = [{ name: 'lookup', description: 'Look a thing up.', input_schema: { type: 'object', properties: { q: { type: 'string' } } } }];
const system = [{ type: 'text', text: 'You answer from what you look up. '.repeat(40), cache_control: { type: 'ephemeral' } }];
const ask = { role: 'user', content: 'What is the capital of France?' };
const call = { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'lookup', input: { q: 'capital of France' } }] };
const result = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Paris.', cache_control: { type: 'ephemeral' } }] };
const first = { model: 'claude-main', max_tokens: 4_096, stream: true, system, tools, messages: [ask] };
const second = { ...first, messages: [ask, call, result] };

test('Messages: a request that carries the earlier one whole is expected to read what the earlier one read from and wrote to the cache', () => {
  const earlier = { body: first, inputTokens: 900, cacheRead: 600, cacheWrite: 296 };
  assert.equal(messagesCachedAfter(earlier, second), 896);
  // A moved cache marker reads alike, as it bills nothing.
  assert.equal(messagesCachedAfter(earlier, { ...second, system: [{ type: 'text', text: system[0].text }] }), 896);
  // One that drops or edits a message of the earlier one: its bound still reads the earlier bill, but no cache is expected.
  const dropped = { ...first, messages: [call, result] };
  assert.notEqual(messagesInputAfter(earlier, { ...first, messages: [{ role: 'user', content: 'Something else.' }, call] }), undefined);
  assert.equal(messagesCachedAfter(earlier, dropped), undefined);
  assert.equal(messagesCachedAfter(earlier, { ...second, tools: [] }), undefined, 'other tools: another prefix');
  // An earlier request that read and wrote no cache (no marker the provider took): none expected.
  assert.equal(messagesCachedAfter({ body: first, inputTokens: 900, cacheRead: 0, cacheWrite: 0 }, second), undefined);
  assert.equal(messagesCachedAfter({ body: first, inputTokens: 900 }, second), undefined, 'a record with no cache figures');
});

test('Responses: a request that appends to the earlier one is expected to read its whole input, in 128-token steps, from 1,024 tokens', () => {
  const input = [{ role: 'user', content: [{ type: 'input_text', text: 'Find it.' }] }];
  const body = { model: 'gpt-main', instructions: 'Be brief.', tools: [], input };
  const later = { ...body, input: [...input, { type: 'function_call_output', call_id: 'c1', output: 'found' }] };
  assert.equal(responsesCachedAfter({ body, inputTokens: 134_000 }, later), 133_888);
  assert.equal(responsesCachedAfter({ body, inputTokens: 1_100 }, later), 1_024);
  assert.equal(responsesCachedAfter({ body, inputTokens: 1_000 }, later), undefined, 'under 1,024 tokens: OpenAI caches none of it');
  assert.equal(responsesCachedAfter({ body, inputTokens: 134_000 }, { ...later, instructions: 'Be long.' }), undefined, 'other instructions: another prefix');
  assert.equal(responsesCachedAfter({ body, inputTokens: 134_000 }, { ...body, input: [] }), undefined, 'an input that drops the earlier items');
});

/** A proxy on a gateway under a Messages policy whose answers report `usage`, with a clock: what each request was held
 *  at, a sender, and the clock. */
async function proxied(t, { usage = { input: 4, output: 10, cacheRead: 600, cacheWrite: 296 }, cachedAfter = messagesCachedAfter } = {}) {
  const asked = [];
  /** What the host's note (the wrap-up's) was asked with, for each request that could take it. */
  const notes = [];
  const clock = { now: Date.parse('2026-12-04T03:00:00Z') };
  const policy = {
    id: 'messages',
    routes: [{ method: 'POST', path: '/v1/messages' }],
    keyOf: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
    authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
    apply: (body) => body,
    modelOf: (body) => body.model,
    usageOf: () => usage,
    inputAfter: messagesInputAfter,
    ...(cachedAfter ? { cachedAfter } : {}),
    addNote: (body, note) => ({ ...body, messages: [...body.messages, { role: 'user', content: note }] }),
  };
  const hooks = { beforeRequest: async (r) => void asked.push(r), afterRequest: async () => {}, note: (_model, request) => void notes.push(request) };
  const p = await startModelProxy({ policy, model: 'claude-main', origin: 'https://gateway.example/api', credential: () => 'provider-secret', hooks, price: () => 0.001, log: () => {}, now: () => clock.now, fetch: async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }) }, KEY);
  t.after(() => p.close());
  const send = async (body) => (await fetch(new URL('/v1/messages', p.url), { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }, body: JSON.stringify(body) })).text();
  return { asked, notes, send, clock };
}

test("the proxy hands the host a session's next request's expected cache, within CACHE_WARM_MS of the earlier answer, and leaves its bound as it was", async (t) => {
  const { asked, send, clock } = await proxied(t);
  await send(first);
  clock.now += 60_000;
  await send(second);
  assert.equal(asked[0].inputTokensCached, undefined, 'the first request: nothing billed before it');
  assert.equal(asked[1].inputTokensCached, 896, "its first's cache read and write");
  assert.equal(asked[1].inputTokensMax, 900 + Buffer.byteLength(JSON.stringify([call, result]), 'utf8'), 'its bound: as before');
  // Past the window, the cache is not counted on: priced uncached.
  clock.now += CACHE_WARM_MS;
  await send({ ...second, messages: [...second.messages, { role: 'assistant', content: 'Paris.' }, { role: 'user', content: 'Thanks.' }] });
  assert.equal(asked[2].inputTokensCached, undefined);
});

test('a policy with no cachedAfter, or a figure that is no count, hands the host no expected cache', async (t) => {
  const none = await proxied(t, { cachedAfter: null });
  await none.send(first);
  await none.send(second);
  assert.equal(none.asked[1].inputTokensCached, undefined);
  const bad = await proxied(t, { cachedAfter: () => 1.5 });
  await bad.send(first);
  await bad.send(second);
  assert.equal(bad.asked[1].inputTokensCached, undefined, 'not a count: none, and the request goes');
  const most = await proxied(t, { cachedAfter: () => 10_000_000 });
  await most.send(first);
  await most.send(second);
  assert.equal(most.asked[1].inputTokensCached, most.asked[1].inputTokensMax, 'never more than its bound');
});

test("the wrap-up's note is asked with the expected cache the request's admission reads, and when that cache goes cold", async (t) => {
  const { asked, notes, send, clock } = await proxied(t);
  await send(first);
  clock.now += 60_000;
  const sentAt = Date.now();
  await send(second);
  assert.equal(notes[1].inputTokensCached, 896, 'the note prices the request as its admission does');
  assert.equal(notes[1].inputTokensMax, asked[1].inputTokensMax);
  // Cold CACHE_WARM_MS after the earlier answer (60 s ago on the proxy's clock), in ms since the epoch: what a host
  // that waits before it admits the request reads against its own clock.
  const left = asked[1].inputTokensCachedUntil - sentAt;
  assert.ok(left > CACHE_WARM_MS - 60_000 - 5_000 && left <= CACHE_WARM_MS - 60_000 + 5_000, `cold in ${left} ms`);
  assert.equal(notes[1].inputTokensCachedUntil, asked[1].inputTokensCachedUntil);
  assert.equal(asked[0].inputTokensCachedUntil, undefined, 'no cache expected: no expiry');
});

test('Responses, by what the earlier answer reported: what it read and wrote, for a request that carries it whole', () => {
  const input = [{ role: 'user', content: [{ type: 'input_text', text: 'Find it.' }] }];
  const body = { model: 'any-model', instructions: 'Be brief.', tools: [], input };
  const later = { ...body, input: [...input, { type: 'function_call_output', call_id: 'c1', output: 'found' }] };
  const earlier = { body, inputTokens: 9_000, cacheRead: 600, cacheWrite: 296 };
  assert.equal(responsesReportedCachedAfter(earlier, later), 896, 'its writes count: the next request reads them back');
  assert.equal(responsesReportedCachedAfter({ body, inputTokens: 9_000, cacheRead: 600 }, later), 600, 'no written figure counts 0 written');
  assert.equal(responsesReportedCachedAfter({ body, inputTokens: 9_000, cacheWrite: 296 }, later), 296, 'a first answer that only wrote');
  assert.equal(responsesReportedCachedAfter({ body, inputTokens: 9_000 }, later), undefined, 'nothing reported: none, whatever its prompt');
  assert.equal(responsesReportedCachedAfter({ body, inputTokens: 9_000, cacheRead: 0, cacheWrite: 0 }, later), undefined);
  // Not carried whole: an item dropped, an item edited, other instructions.
  assert.equal(responsesReportedCachedAfter(earlier, { ...body, input: later.input.slice(1) }), undefined);
  assert.equal(responsesReportedCachedAfter(earlier, { ...later, input: [{ ...input[0], role: 'developer' }, later.input[1]] }), undefined);
  assert.equal(responsesReportedCachedAfter(earlier, { ...later, instructions: 'Be long.' }), undefined);
  // The host's note went with the earlier one, never with the client's next: what it wrote ends past the note.
  const noted = { ...body, input: [...input, { role: 'user', content: [{ type: 'input_text', text: 'Finish soon.' }] }] };
  assert.equal(responsesReportedCachedAfter({ ...earlier, body: noted, clientBody: body }, later), 600);
});

test('the expected cache is read from the last answer of the same conversation and the same model alone', async (t) => {
  const { asked, send } = await proxied(t);
  await send(first);
  const other = { ...first, messages: [{ role: 'user', content: 'Another conversation.' }] };
  await send(other);
  assert.equal(asked[1].inputTokensCached, undefined, "another conversation's first request");
  await send(second);
  assert.equal(asked[2].inputTokensCached, undefined, "the last answer was the other conversation's: none expected, never its figure");
  await send({ ...second, model: 'claude-other' });
  assert.equal(asked[3].inputTokensCached, undefined, 'another model, the same messages');
  await send({ ...second, messages: [...second.messages, { role: 'assistant', content: 'Paris.' }, { role: 'user', content: 'Thanks.' }] });
  assert.equal(asked[4].inputTokensCached, 896, 'its own conversation and model, past the other model between them');
});

test('an OpenAI request known by its record alone left its whole input in the cache, whatever it read itself; with a note, what it read', () => {
  const after = (inputTokens, mark = {}) => responsesCachedAfterRecord({ mark: { items: 1, hash: 'h', ...mark }, inputTokens, cached: 640 });
  assert.equal(after(20_000), 19_968, 'in steps of 128');
  assert.equal(after(1_024), 1_024, 'the shortest it caches');
  assert.equal(after(1_023), undefined, 'too short to be cached');
  assert.equal(after(20_000, { noted: true }), 640);
});
