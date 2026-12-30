// The tools a model request offers, by name (host/offered.ts), and their note on the request's record: written when they
// are not the conversation's last ones, and never more of a tool than its name.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { modelPortFor, offeredTools, RUNNER_RECORDS } from '@parcha/agentrun-kernel';
import { CONVERSATION_HEADER, startModelProxy } from '@parcha/agentrun-kernel/host';

const KEY = 'fixture-session';
const SECRET = 'a description nobody notes';
const tool = (name) => ({ name, description: SECRET, input_schema: { type: 'object', properties: { [SECRET]: {} } } });

const SHAPES = [
  ['Messages, with a provider\'s own tool', [tool('write'), { type: 'web_search_20250305', name: 'web_search' }], ['web_search', 'write']],
  ['Chat Completions', [{ type: 'function', function: { name: 'read', description: SECRET } }], ['read']],
  ['Responses, a tool with a type alone and a namespace', [{ type: 'function', name: 'shell' }, { type: 'web_search' }, { type: 'namespace', name: 'mcp', tools: [{ type: 'function', name: 'find' }] }], ['mcp.find', 'shell', 'web_search']],
  ['Gemini, functions in groups and a built-in tool', [{ functionDeclarations: [{ name: 'b' }, { name: 'a' }] }, { googleSearch: {} }], ['a', 'b', 'googleSearch']],
  ['one name twice', [tool('read'), tool('read')], ['read']],
  ['an empty list', [], []],
  ['no list', undefined, []],
];
for (const [shape, tools, names] of SHAPES) {
  test(`the names offered: ${shape}`, () => assert.deepEqual(offeredTools({ model: 'm', ...(tools && { tools }) }), names));
}

test('a list past the most noted is not noted in part', () => {
  const many = (n) => ({ tools: Array.from({ length: n }, (_, i) => tool(`t${i}`)) });
  assert.equal(offeredTools(many(1_000)).length, 1_000);
  assert.equal(offeredTools(many(1_001)), null);
});

test('a list with a name past the longest noted is not noted, and no name is cut', () => {
  const long = 'n'.repeat(200);
  assert.deepEqual(offeredTools({ tools: [tool(long), tool('read')] }), [long, 'read']);
  assert.equal(offeredTools({ tools: [tool(`${long}n`), tool('read')] }), null);
  assert.equal(offeredTools({ tools: [{ type: 'namespace', name: 'mcp', tools: [tool(long)] }] }), null);
  assert.equal(offeredTools({ tools: [{ [`${long}n`]: {} }] }), null);
});

test('the tools an input item offers are offered: code mode\'s, and those a tool search found', () => {
  const input = [
    { type: 'additional_tools', tools: [{ type: 'namespace', name: 'functions', tools: [{ type: 'custom', name: 'exec' }] }] },
    { type: 'message', role: 'user', tools: [tool('no_offer')] },
    { type: 'tool_search_output', tools: [{ type: 'function', name: 'found' }] },
  ];
  assert.deepEqual(offeredTools({ tools: [tool('read')], input }), ['found', 'functions.exec', 'read']);
});

test('a group inside a group is not read, however deep it goes', () => {
  assert.equal(offeredTools({ tools: [{ name: 'a', tools: [{ name: 'b', tools: [tool('c')] }] }] }), null);
  let deep = [tool('last')];
  for (let i = 0; i < 100_000; i++) deep = [{ name: 'g', tools: deep }];
  assert.equal(offeredTools({ tools: deep }), null);
});

test('a request\'s record names its tools when they are not its conversation\'s last ones, and only names them', { timeout: 10_000 }, async (t) => {
  const records = [];
  const booking = await modelPortFor({ read: async () => [], append: async (rows) => { records.push(...rows); } }, { key: 'chat:offered', beforeRequest: () => ({ holdUsd: 1 }) });
  const policy = {
    id: 'messages', routes: [{ method: 'POST', path: '/v1/messages' }],
    keyOf: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
    authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
    // What the policy takes out was not offered.
    apply: (body) => ({ ...body, ...(body.tools && { tools: body.tools.filter((one) => one.name !== 'taken_out') }) }),
    modelOf: (body) => body.model, usageOf: () => ({ input: 1, output: 1 }),
  };
  const proxy = await startModelProxy({
    policy, model: 'm', origin: 'https://provider.invalid', credential: () => 'fixture-upstream', hooks: booking.models, price: () => 0.001,
    fetch: async () => new Response('{}', { headers: { 'content-type': 'application/json' } }),
  }, KEY);
  t.after(() => proxy.close());
  const send = async (tools, conversation, body = JSON.stringify({ model: 'm', ...(tools && { tools }) })) => {
    const response = await fetch(new URL('/v1/messages', proxy.url), {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', ...(conversation && { [CONVERSATION_HEADER]: conversation }) },
      body,
    });
    await response.text();
    return response.status;
  };
  const two = [tool('web_search'), tool('taken_out'), tool('web_fetch')];
  const nested = (groups) => `{"model":"m","tools":${'[{"name":"g","tools":'.repeat(groups)}[]${'}]'.repeat(groups)}}`;
  assert.equal(await send(two), 200);
  assert.equal(await send(two), 200);
  assert.equal(await send([tool('web_fetch')], 'child'), 200);
  assert.equal(await send(two), 200);
  assert.equal(await send(undefined), 200);
  assert.equal(await send(two), 200);
  // Nested as deep as the proxy takes a body: answered, its tools noted as not known. Ten thousand deep: refused. The next
  // request is served as any other.
  assert.equal(await send(undefined, undefined, nested(30)), 200);
  assert.equal(await send(undefined, undefined, nested(30)), 200);
  assert.equal(await send(undefined, undefined, nested(10_000)), 400);
  assert.equal(await send(two), 200);
  const requests = records.filter((row) => row.kind === RUNNER_RECORDS.request);
  assert.deepEqual(requests.map((row) => row.data.offered), [['web_fetch', 'web_search'], undefined, ['web_fetch'], undefined, [], ['web_fetch', 'web_search'], null, undefined, ['web_fetch', 'web_search']]);
  assert.ok(!JSON.stringify(records).includes(SECRET));
});

test('a session opened again notes no list its records hold already, and counts the names they hold', async () => {
  const ask = async (held, ...lists) => {
    const records = [];
    const booking = await modelPortFor({ read: async () => held, append: async (rows) => { records.push(...rows); } }, { key: 'chat:again', beforeRequest: () => ({ holdUsd: 1 }) });
    for (const offered of lists) await booking.models.beforeRequest({ model: 'm', offered });
    return records.filter((row) => row.kind === RUNNER_RECORDS.request);
  };
  const names = (list) => Array.from({ length: 1_000 }, (_, i) => `t${list}_${i}`);
  const first = await ask([], ...Array.from({ length: 10 }, (_, list) => names(list)));
  assert.equal(first.filter((row) => row.data.offered?.length === 1_000).length, 10);
  assert.deepEqual((await ask(first, names(9), ['read'], ['read'])).map((row) => row.data.offered), [undefined, null, undefined]);
});
