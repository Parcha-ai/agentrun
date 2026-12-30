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
  assert.equal(offeredTools(many(1_001)), undefined);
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
  const send = async (tools, conversation) => {
    const response = await fetch(new URL('/v1/messages', proxy.url), {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', ...(conversation && { [CONVERSATION_HEADER]: conversation }) },
      body: JSON.stringify({ model: 'm', ...(tools && { tools }) }),
    });
    assert.equal(response.status, 200);
    await response.text();
  };
  const two = [tool('web_search'), tool('taken_out'), tool('web_fetch')];
  await send(two);
  await send(two);
  await send([tool('web_fetch')], 'child');
  await send(two);
  await send(undefined);
  await send(two);
  const requests = records.filter((row) => row.kind === RUNNER_RECORDS.request);
  assert.deepEqual(requests.map((row) => row.data.offered), [['web_fetch', 'web_search'], undefined, ['web_fetch'], undefined, [], ['web_fetch', 'web_search']]);
  assert.ok(!JSON.stringify(records).includes(SECRET));
});
