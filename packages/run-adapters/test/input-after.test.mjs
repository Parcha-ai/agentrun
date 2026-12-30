// A Messages request that carries an earlier request of its session that the provider billed is bounded by that bill and
// the bytes it adds (messagesInputAfter): the two must read alike in everything that bills input but the messages the later
// one adds (a cache marker, and a string content against its one text block, read alike). The model proxy keeps, by
// model, the last request of the client's own whose answer reported its whole input, and holds a request its provider did
// not count at that figure when it is below its other bounds, before the wrap-up note is asked for. No network: the
// provider is a scripted fetch.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { modelPortFor } from '@parcha/agentrun-kernel';
import { beforeRequestOf } from '@parcha/agentrun-kernel/kernel/cap';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { addResponsesNote, LOCAL_COUNT_MARGIN, responsesInputAfter, imageInputOf, imageTokens, messagesInputAfter, startModelProxy } from '@parcha/agentrun-kernel/host';

const KEY = 'session-key-for-tests';
const bytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
const tools = [{ name: 'lookup', description: 'Look a thing up.', input_schema: { type: 'object', properties: { q: { type: 'string' } } } }];
const system = [{ type: 'text', text: 'You answer from what you look up. '.repeat(40), cache_control: { type: 'ephemeral' } }];
const ask = { role: 'user', content: 'What is the capital of France?' };
const env = { role: 'system', content: [{ type: 'text', text: 'Today is a Monday.', cache_control: { type: 'ephemeral' } }] };
const call = { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'lookup', input: { q: 'capital of France' } }] };
const result = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Paris.' }] };
const first = { model: 'claude-main', max_tokens: 4_096, stream: true, system, tools, thinking: { type: 'adaptive' }, messages: [ask, env] };
const second = { ...first, messages: [ask, { role: 'system', content: 'Today is a Monday.' }, call, result] };
const earlier = { body: first, inputTokens: 900 };

test("a later request is its earlier one's billed input and the bytes of the messages it adds: a moved cache marker and a block given as a string read alike", () => {
  assert.equal(messagesInputAfter(earlier, second), 900 + bytes([call, result]));
  // The cache marker moves to the newest message, as a client's does: the rest reads alike.
  const moved = { ...second, system: [{ type: 'text', text: system[0].text }], messages: [{ ...ask }, { role: 'system', content: [{ type: 'text', text: 'Today is a Monday.' }] }, call, { ...result, content: [{ ...result.content[0], cache_control: { type: 'ephemeral' } }] }] };
  assert.equal(messagesInputAfter(earlier, moved), 900 + bytes(moved.messages.slice(2)));
  // What bills no input may differ: the output asked, streaming, who asks.
  assert.equal(messagesInputAfter(earlier, { ...second, max_tokens: 1_024, stream: false, metadata: { user_id: 'u' } }), 900 + bytes([call, result]));
  // A message of the earlier request the later one drops was billed and is not carried: the figure only overcounts.
  assert.equal(messagesInputAfter(earlier, { ...second, messages: [ask, call, result] }), 900 + bytes([call, result]));
});

test("a later request that differs in what bills input (its tools, its system prompt, its thinking, its effort), an earlier figure that is no count, or added messages holding a document says nothing", () => {
  for (const [name, changed] of Object.entries({
    tools: { ...second, tools: [] },
    system: { ...second, system: [{ type: 'text', text: 'Another prompt.' }] },
    thinking: { ...second, thinking: { type: 'enabled', budget_tokens: 2_048 } },
    effort: { ...second, output_config: { effort: 'high' } },
    model: { ...second, model: 'claude-other' },
  })) assert.equal(messagesInputAfter(earlier, changed), undefined, name);
  for (const inputTokens of [0, -1, 1.5, Number.NaN, undefined]) assert.equal(messagesInputAfter({ body: first, inputTokens }, second), undefined, String(inputTokens));
  assert.equal(messagesInputAfter({ inputTokens: 900 }, second), undefined);
  const document = { ...second, messages: [...second.messages.slice(0, 3), { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'x' } }] }] }] };
  assert.equal(messagesInputAfter(earlier, document), undefined);
});

test("a `cache_control` key the API does not read as a cache marker bills as any other text: a tool's schema property of that name that grows says nothing, and a tool call's input key of that name that grows counts from its message on", () => {
  const named = (description) => [{ ...tools[0], input_schema: { type: 'object', properties: { ...tools[0].input_schema.properties, cache_control: { type: 'string', description } } } }];
  const grown = 'Whether to cache the answer, and for how long, in every case this tool knows of. '.repeat(200);
  assert.equal(messagesInputAfter({ body: { ...first, tools: named('Cache it.') }, inputTokens: 900 }, { ...second, tools: named(grown) }), undefined, "the tools differ in a schema's text");
  const keyed = (text) => ({ role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'lookup', input: { q: 'capital of France', cache_control: text } }] });
  const again = { role: 'user', content: 'And of Spain?' };
  const later = { ...first, messages: [ask, env, keyed(grown), result, again] };
  assert.equal(messagesInputAfter({ body: { ...first, messages: [ask, env, keyed('no'), result] }, inputTokens: 900 }, later), 900 + bytes(later.messages.slice(2)), "the tool call's input differs: it and what follows are added");
  // A tool result's text that is JSON is a string the API never parses: it was always compared as written.
  const text = (value) => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: JSON.stringify({ cache_control: value }) }] });
  const read = { ...first, messages: [ask, env, call, text(grown), again] };
  assert.equal(messagesInputAfter({ body: { ...first, messages: [ask, env, call, text('no')] }, inputTokens: 900 }, read), 900 + bytes(read.messages.slice(3)));
});

test("a cache marker where the API reads one (a tool, a system block, a message's content block, a block of a tool result's content) bills nothing and may move", () => {
  const marker = { cache_control: { type: 'ephemeral', ttl: '1h' } };
  const shot = (mark) => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'Paris.', ...mark }] }] });
  const again = { role: 'user', content: 'And of Spain?' };
  const before = { ...first, tools: [{ ...tools[0], ...marker }], messages: [ask, env, call, shot(marker)] };
  const after = { ...first, system: [{ type: 'text', text: system[0].text }], messages: [ask, { role: 'system', content: 'Today is a Monday.' }, { ...call, content: [{ ...call.content[0], ...marker }] }, shot({}), again] };
  assert.equal(messagesInputAfter({ body: before, inputTokens: 900 }, after), 900 + bytes([again]));
});

test("an image the later request adds counts at what the routed model bills it as, in place of its base64", () => {
  const png = Buffer.alloc(64);
  png.writeUInt32BE(0x89504e47, 0);
  png.writeUInt32BE(0x0d0a1a0a, 4);
  png.write('IHDR', 12, 'latin1');
  png.writeUInt32BE(1_200, 16);
  png.writeUInt32BE(800, 20);
  const data = png.toString('base64');
  const shot = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data } }] }] };
  const image = imageInputOf(data);
  assert.equal(messagesInputAfter(earlier, { ...second, messages: [ask, env, call, shot] }), 900 + bytes([call, shot]) - image.bytes + imageTokens('claude-main', image));
});

const large = { ...result, content: [{ ...result.content[0], content: 'x'.repeat(490_000) }] };
const clientBody = { ...first, messages: [ask, call, large] };
const added = [{ role: 'assistant', content: 'Paris.' }, { role: 'user', content: 'And Spain?' }];
const next = { ...first, messages: [...clientBody.messages, ...added] };
const withNote = (body, text) => ({
  ...body, messages: [...body.messages.slice(0, -1), { ...large, content: [...large.content, { type: 'text', text }] }],
});
const noted = { body: withNote(clientBody, 'Finish now.'), clientBody, inputTokens: 200_000 };

test('a note in a large tool result message leaves only the new messages to count', () => {
  assert.equal(messagesInputAfter(noted, next), noted.inputTokens + bytes(added));
  assert.equal(messagesInputAfter(noted, noted.body), noted.inputTokens + bytes([]), 'the sent prefix can be longer');
  assert.ok(messagesInputAfter(noted, clientBody) >= noted.inputTokens);
});

test('a separate note before trailing system messages leaves those messages covered by the bill', () => {
  const clientBody = { ...first, messages: [ask, call, env] };
  const body = { ...first, messages: [ask, call, { role: 'user', content: 'Finish now.' }, env] };
  assert.equal(messagesInputAfter({ body, clientBody, inputTokens: 900 }, { ...first, messages: [...clientBody.messages, result] }), 900 + bytes([result]));
});

test('a noted bill gives no saving on edited history and no figure for changed tools or an added document', () => {
  const edited = { ...next, messages: [{ ...ask, content: 'Edited.' }, ...next.messages.slice(1)] };
  assert.equal(messagesInputAfter(noted, edited), noted.inputTokens + bytes(edited.messages));
  assert.equal(messagesInputAfter(noted, { ...next, tools: [] }), undefined);
  assert.equal(messagesInputAfter(noted, { ...next, messages: [...next.messages, { role: 'user', content: [{ type: 'document' }] }] }), undefined);
});

test('Responses can carry all client items without the appended note', () => {
  const clientBody = { model: 'test', input: [{ type: 'message', ...ask }] };
  const body = addResponsesNote(clientBody, 'Finish now.');
  const item = { type: 'message', ...added[0] };
  const later = { ...clientBody, input: [...clientBody.input, item] };
  const bill = { body, clientBody, inputTokens: 900 };
  assert.equal(responsesInputAfter(bill, later), 900 + bytes([item]) + LOCAL_COUNT_MARGIN.perItem + LOCAL_COUNT_MARGIN.perRequest);
  assert.equal(responsesInputAfter(bill, { ...later, input: [item] }), undefined);
  assert.equal(responsesInputAfter(bill, { ...later, tools: [] }), undefined);
});

test('the cap admits the next request by the earlier noted bill only in the same conversation', async (t) => {
  const model = { id: first.model, api: 'anthropic-messages', price: { input: 1, output: 1 }, outputCeiling: 4096 };
  const writer = await memorySessionStore().open('chat');
  const { models } = await modelPortFor(writer, { key: 'chat', beforeRequest: beforeRequestOf({ capUsd: () => 0.55, modelOf: () => model }) });
  const bounds = [];
  let thread = 'main';
  let offered = false;
  const { asked, send } = await proxied(t, {
    usage: { input: noted.inputTokens, output: 10, cacheRead: 0 },
    note: () => { if (!offered) { offered = true; return 'Finish now.'; } },
    policy: {
      addNote: withNote, conversationOf: () => thread, outputAsked: (body) => body.max_tokens,
      limitOutput: (body, max_tokens) => ({ ...body, max_tokens }),
    },
    models, price: () => 0.20001,
    log: (text, detail) => { if (text.endsWith('input bound')) bounds.push(detail.by); },
  });
  assert.equal(await send(clientBody), '{}');
  assert.equal(asked[0].noted, true);
  thread = 'other';
  assert.equal(JSON.parse(await send(next)).error.code, 'spend_cap_reached');
  assert.equal(asked[1].inputTokensMax, bytes(next));
  thread = 'main';
  const edited = { ...next, messages: [{ ...ask, content: 'Edited.' }, ...next.messages.slice(1)] };
  assert.equal(JSON.parse(await send(edited)).error.code, 'spend_cap_reached');
  assert.equal(asked[2].inputTokensMax, bytes(edited));
  assert.equal(await send(next), '{}');
  assert.equal(asked[3].inputTokensMax, noted.inputTokens + bytes(added));
  assert.ok(asked[3].inputTokensMax < bytes(next));
  assert.deepEqual(bounds, ['bytes', 'bytes', 'bytes', 'earlier']);
});

/** A proxy on a gateway (no provider count) under a Messages-like policy whose answers report `usage` (or none): what
 *  each request was held at, and a sender. */
async function proxied(t, { usage = { input: 4, output: 10, cacheRead: 600, cacheWrite: 296 }, note, policy: extra, models, price = () => 0.001, log = () => {} } = {}) {
  const asked = [];
  const policy = {
    id: 'messages',
    routes: [{ method: 'POST', path: '/v1/messages' }],
    keyOf: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
    authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
    apply: (body) => body,
    modelOf: (body) => body.model,
    usageOf: () => (typeof usage === 'function' ? usage() : usage),
    inputAfter: messagesInputAfter,
    addNote: (body, text) => ({ ...body, messages: [...body.messages, { role: 'user', content: text }] }),
    ...extra,
  };
  const hooks = { beforeRequest: async (r) => { asked.push(r); return models?.beforeRequest(r); }, afterRequest: models?.afterRequest ?? (async () => {}), ...(note ? { note } : {}) };
  const p = await startModelProxy({ policy, model: 'claude-main', origin: 'https://gateway.example/api', credential: () => 'provider-secret', hooks, price, log, fetch: async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }) }, KEY);
  t.after(() => p.close());
  const send = async (body) => (await fetch(new URL('/v1/messages', p.url), { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }, body: JSON.stringify(body) })).text();
  return { asked, send };
}

test("through a gateway, a session's second request is held at its first one's billed input (input, cache reads and writes) and the bytes it adds, where that is below its bytes", async (t) => {
  const { asked, send } = await proxied(t);
  await send(first);
  await send(second);
  assert.equal(asked[0].inputTokensMax, bytes(first), 'the first request: its bytes, nothing billed before it');
  assert.equal(asked[1].inputTokensMax, 900 + bytes([call, result]), `its first's 900 billed and the bytes it adds, against its ${bytes(second)} bytes`);
});

test("only an answer that reported its usage, on the same model, bounds a later request: an unread usage or another model's request leaves the bytes; a figure above the bytes is not taken", async (t) => {
  const unread = await proxied(t, { usage: () => undefined });
  await unread.send(first);
  await unread.send(second);
  assert.equal(unread.asked[1].inputTokensMax, bytes(second), 'no usage read: nothing to bound it by');
  const other = await proxied(t);
  await other.send({ ...first, model: 'claude-small' });
  await other.send(second);
  assert.equal(other.asked[1].inputTokensMax, bytes(second), "the small model's billed request says nothing of the main model's");
  const dear = await proxied(t, { usage: { input: 1_000_000, output: 1, cacheRead: 0 } });
  await dear.send(first);
  await dear.send(second);
  assert.equal(dear.asked[1].inputTokensMax, bytes(second), 'a bill above the bytes: the bytes, the lower');
});

test("the wrap-up note is asked for on the billed bound, and the noted request is that bound and the note's bytes", async (t) => {
  const NOTE = 'About $0.02 left of this run\'s budget: finish now with your answer.';
  const asks = [];
  let notes = 0;
  const { asked, send } = await proxied(t, { note: (_model, request) => (asks.push(request), (notes += 1) === 2 ? NOTE : undefined) });
  await send(first);
  await send(second);
  const after = 900 + bytes([call, result]);
  assert.deepEqual(asks[1], { inputTokensMax: after, inputSize: asked[1].inputSizeWithoutNote }, 'the note is asked for on the billed bound, not the bytes');
  assert.equal(asked[1].inputTokensMaxWithoutNote, after);
  const withNote = { ...second, messages: [...second.messages, { role: 'user', content: NOTE }] };
  assert.equal(asked[1].inputTokensMax, after + bytes(withNote) - bytes(second), 'the billed bound and the bytes the note adds');
});

const thinking = { type: 'thinking', thinking: 'Vérifier.', signature: 's'.repeat(120) };
const hidden = { type: 'redacted_thinking', data: 'd'.repeat(240) };
const loop = (block, id, output) => [
  { ...call, content: [block, { ...call.content[0], id }] },
  { ...output, content: [{ ...output.content[0], tool_use_id: id }] },
];

for (const [name, blocks] of [['thinking', [thinking]], ['redacted thinking', [hidden]], ['two loops', [thinking, hidden]]]) {
  test(`after a note, shared ${name} counts at its full bytes while the large tool result stays covered`, () => {
    const messages = [ask, ...blocks.flatMap((block, i) => loop(block, String(i), i ? result : large))];
    const clientBody = { ...first, messages };
    const last = messages.at(-1);
    const body = { ...first, messages: [...messages.slice(0, -1), { ...last, content: [...last.content, { type: 'text', text: 'Finish.' }] }] };
    const more = loop(thinking, 'next', result);
    const later = { ...first, messages: [...messages, ...more] };
    const base = 200_000 + bytes(more);
    assert.equal(messagesInputAfter({ body: clientBody, inputTokens: 200_000 }, later), base);
    const bound = messagesInputAfter({ body, clientBody, inputTokens: 200_000 }, later);
    assert.equal(bound, base + blocks.map(bytes).reduce((sum, n) => sum + n));
    assert.ok(bound < bytes(later));
  });
}

test('a separate note still leaves thinking to count when both prefixes are equally long', () => {
  const clientBody = { ...first, messages: [ask, ...loop(thinking, 'a', large)] };
  const body = { ...first, messages: [...clientBody.messages, { role: 'user', content: 'Finish.' }] };
  const more = loop(hidden, 'b', result);
  const later = { ...first, messages: [...clientBody.messages, ...more] };
  assert.equal(messagesInputAfter({ body, clientBody, inputTokens: 200_000 }, later), 200_000 + bytes(thinking) + bytes(more));
});

test('a Responses note leaves shared reasoning to count, including summaries and encrypted content', () => {
  const reasoning = { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Résumé' }], encrypted_content: 'x'.repeat(480) };
  const clientBody = { model: 'test', input: [{ type: 'message', ...ask }, reasoning] };
  const body = addResponsesNote(clientBody, 'Finish.');
  const more = [{ ...reasoning, encrypted_content: 'new' }];
  const base = 900 + bytes(more) + LOCAL_COUNT_MARGIN.perItem + LOCAL_COUNT_MARGIN.perRequest;
  for (const prefix of [clientBody, body]) {
    const later = { ...prefix, input: [...prefix.input, ...more] };
    assert.equal(responsesInputAfter({ body: prefix, inputTokens: 900 }, later), base);
    assert.equal(responsesInputAfter({ body, clientBody, inputTokens: 900 }, later), base + bytes(reasoning));
  }
});
