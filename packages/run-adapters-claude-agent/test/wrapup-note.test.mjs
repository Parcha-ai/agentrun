// The spend cap's wrap-up note on Anthropic's Messages API (the policy's addNote): one text block appended to the last
// user message, after everything the Claude CLI sent, with no cache marker of its own, so every cache_control stays on the
// block it was on and the cached prefix ends where it did.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { anthropicAnswers, anthropicPolicy } from '../dist/host/policy.js';

const policy = anthropicPolicy({ model: 'claude-main', smallModel: 'claude-small', tools: ['lookup'] });
const NOTE = 'About $0.07 left of this run\'s budget: finish now with your answer.';
const body = () => ({
  model: 'claude-main',
  system: [{ type: 'text', text: 'You are the agent.', cache_control: { type: 'ephemeral' } }],
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'Write the report.' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'mcp__hands__lookup', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'found' }, { type: 'text', text: 'go on', cache_control: { type: 'ephemeral' } }] },
  ],
});

test('the note: one text block at the end of the last user message, every earlier block and cache marker as the CLI sent it', () => {
  assert.equal(typeof policy.addNote, 'function', 'the policy places a note');
  const sent = body();
  const noted = policy.addNote?.(structuredClone(sent), NOTE);
  const last = noted?.messages?.at(-1);
  assert.equal(last?.content?.length, sent.messages.at(-1).content.length + 1, 'one block more');
  assert.deepEqual(last.content.slice(0, -1), sent.messages.at(-1).content, 'its earlier blocks, cache marker included, unchanged');
  assert.deepEqual(last.content.at(-1), { type: 'text', text: `<system-reminder>${NOTE}</system-reminder>` }, 'the note, with no cache marker');
  assert.deepEqual(noted.messages.slice(0, -1), sent.messages.slice(0, -1), 'earlier messages unchanged');
  assert.deepEqual(noted.system, sent.system, 'the system prompt unchanged');
});

test('a request that ends with the CLI\'s system message (its environment note at a turn\'s start) keeps it last, untouched: the note is the last block of the user message before it, as the API takes a system message only before an assistant message or at the end', () => {
  const env = { role: 'system', content: [{ type: 'text', text: 'The current date is 2026-11-07.' }] };
  const reminder = { type: 'text', text: `<system-reminder>${NOTE}</system-reminder>` };
  // A turn's first request: [user, system] -> [user + note, system] (a user message after the system one is refused, 400).
  const start = { model: 'claude-main', messages: [{ role: 'user', content: 'Write the report.' }, env] };
  assert.deepEqual(policy.addNote?.(structuredClone(start), NOTE).messages, [{ role: 'user', content: [{ type: 'text', text: 'Write the report.' }, reminder] }, env]);
  // Tool results then the system message: the note after the results, in the same user message.
  const results = { model: 'claude-main', messages: [...body().messages, env] };
  const noted = policy.addNote?.(structuredClone(results), NOTE).messages;
  assert.deepEqual(noted.at(-1), env, 'the system message stays last, as sent');
  assert.deepEqual(noted.at(-2).content, [...body().messages.at(-1).content, reminder], 'the note is the last block of the last user message');
  assert.deepEqual(noted.slice(0, -2), body().messages.slice(0, -1), 'earlier messages unchanged');
  // After an answer: a user message of its own, still before the system message.
  const answered = { model: 'claude-main', messages: [{ role: 'user', content: 'Hi.' }, { role: 'assistant', content: [{ type: 'text', text: 'Hello.' }] }, env] };
  assert.deepEqual(policy.addNote?.(structuredClone(answered), NOTE).messages, [answered.messages[0], answered.messages[1], { role: 'user', content: [reminder] }, env]);
});

test('through the proxy, a turn\'s first request ([user, system]) is admitted at its bound with the note in it: the note\'s bytes over the bound of the body as the CLI sent it', async (t) => {
  const { startModelProxy } = await import('@parcha/agentrun-kernel/host');
  const asked = [];
  const forwarded = [];
  const notes = [NOTE];
  const hooks = { beforeRequest: async (request) => void asked.push(request), afterRequest: async () => {}, note: () => notes.shift() };
  const fetchUp = async (_url, init) => (forwarded.push(JSON.parse(init.body)), new Response('{}', { headers: { 'content-type': 'application/json' } }));
  const proxy = await startModelProxy({ policy, model: 'claude-main', origin: 'https://provider.invalid', credential: () => 'provider-secret', hooks, log: () => {}, fetch: fetchUp }, 'session-key');
  t.after(() => proxy.close());
  // As the real CLI sends a turn's first request in a session with a tool: the session's tool offered, its system message last.
  const start = { model: 'claude-main', max_tokens: 32_000, tools: [{ name: 'mcp__hands__lookup', description: 'Look up a thing.', input_schema: { type: 'object', properties: {} } }], messages: [{ role: 'user', content: 'Write the report.' }, { role: 'system', content: [{ type: 'text', text: 'The current date is 2026-11-07.' }] }] };
  const res = await fetch(`${proxy.url}/v1/messages?beta=true`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer session-key', 'anthropic-version': '2023-06-01' }, body: JSON.stringify(start) });
  await res.text();
  assert.equal(res.status, 200);
  assert.deepEqual(forwarded[0].messages.map((m) => m.role), ['user', 'system'], 'sent with the system message last');
  const [request] = asked;
  assert.equal(request.noted, true, 'admitted as carrying the note');
  assert.ok(request.inputTokensMax - request.inputTokensMaxWithoutNote >= Buffer.byteLength(`<system-reminder>${NOTE}</system-reminder>`, 'utf8'), `its bound counts the note's bytes: ${request.inputTokensMax} vs ${request.inputTokensMaxWithoutNote} without it`);
});

test('a title or summary call on the session\'s own model (no small model set, so the CLI sends it on the main one) takes no note: only the turn\'s answer request, which offers the session\'s tools, takes it', async (t) => {
  const { startModelProxy } = await import('@parcha/agentrun-kernel/host');
  const own = anthropicPolicy({ model: 'claude-main', tools: ['lookup'] });
  const forwarded = [];
  const notes = [NOTE];
  const hooks = { beforeRequest: async () => {}, afterRequest: async () => {}, note: () => notes.shift() };
  const fetchUp = async (_url, init) => (forwarded.push(JSON.parse(init.body)), new Response('{}', { headers: { 'content-type': 'application/json' } }));
  const proxy = await startModelProxy({ policy: own, model: 'claude-main', origin: 'https://provider.invalid', credential: () => 'provider-secret', hooks, log: () => {}, fetch: fetchUp }, 'session-key');
  t.after(() => proxy.close());
  const post = async (sent) => {
    const res = await fetch(`${proxy.url}/v1/messages?beta=true`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer session-key', 'anthropic-version': '2023-06-01' }, body: JSON.stringify(sent) });
    await res.text();
    return res.status;
  };
  // The CLI's title call: the session's model, a short prompt, no tools.
  const title = { model: 'claude-main', max_tokens: 512, messages: [{ role: 'user', content: [{ type: 'text', text: 'Write a 5-10 word title for this conversation.' }] }] };
  const turn = { ...body(), max_tokens: 32_000, tools: [{ name: 'mcp__hands__lookup', description: 'Look up a thing.', input_schema: { type: 'object', properties: {} } }] };
  assert.deepEqual([await post(title), await post(turn)], [200, 200], 'both forwarded');
  const carries = (sent) => JSON.stringify(sent.messages.findLast((message) => message.role === 'user').content).includes(NOTE);
  assert.deepEqual(forwarded.map(carries), [false, true], 'the title call goes as the CLI sent it; the turn\'s request carries the note');
});

test('a summary the CLI asks for with the session\'s tools takes no note, sent again or not: the turn\'s next request takes it; nor does a sub-agent\'s; the same words from a person, with no summary due, change nothing', async (t) => {
  const { startModelProxy } = await import('@parcha/agentrun-kernel/host');
  const summary = { words: 'After section 9 add one more.', asked: false };
  const own = anthropicPolicy({ model: 'claude-main', tools: ['lookup'], subagents: true, summary });
  const forwarded = [];
  let notes = [NOTE];
  const hooks = { beforeRequest: async () => {}, afterRequest: async () => {}, note: () => notes.shift() };
  const fetchUp = async (_url, init) => (forwarded.push(JSON.parse(init.body)), new Response('{}', { headers: { 'content-type': 'application/json' } }));
  const proxy = await startModelProxy({ policy: own, model: 'claude-main', origin: 'https://provider.invalid', credential: () => 'provider-secret', hooks, log: () => {}, fetch: fetchUp }, 'session-key');
  t.after(() => proxy.close());
  const tools = [{ name: 'mcp__hands__lookup', description: 'Look up a thing.', input_schema: { type: 'object', properties: {} } }];
  const ask = async (content, headers = {}) => {
    const res = await fetch(`${proxy.url}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer session-key', 'anthropic-version': '2023-06-01', ...headers }, body: JSON.stringify({ model: 'claude-main', max_tokens: 512, tools, messages: [{ role: 'user', content }] }) });
    await res.text();
    assert.equal(res.status, 200);
    return JSON.stringify(forwarded.at(-1)).includes(NOTE);
  };
  const request = [{ type: 'text', text: 'Read the files.' }, { type: 'text', text: `Summarise the conversation. ${summary.words}` }];
  summary.asked = true;
  assert.deepEqual([await ask(request), await ask(request)], [false, false], 'the summary, and the summary sent again');
  assert.equal(await ask(request, { 'x-claude-code-agent-id': 'child-1' }), false, 'a sub-agent\'s own summary');
  assert.equal(await ask('Read the files.'), true, 'the next request of the turn');
  notes = [NOTE];
  assert.equal(await ask(request, { 'x-claude-code-agent-id': 'child-1' }), false, 'a sub-agent\'s own summary, after a request of the turn');
  assert.equal(await ask(request), true, 'the words alone, with no summary due since');
});

test('a session with no tools is never left untold: with nothing to tell its requests apart, its turn request, which offers no tools, takes the note', async (t) => {
  const { startModelProxy } = await import('@parcha/agentrun-kernel/host');
  const bare = anthropicPolicy({ model: 'claude-main', tools: [] });
  const turn = { model: 'claude-main', max_tokens: 32_000, messages: [{ role: 'user', content: [{ type: 'text', text: 'Write the report.' }] }] };
  assert.equal(bare.answers?.(turn), true, 'no session tools: every request counts as the turn\'s');
  const forwarded = [];
  const notes = [NOTE];
  const hooks = { beforeRequest: async () => {}, afterRequest: async () => {}, note: () => notes.shift() };
  const fetchUp = async (_url, init) => (forwarded.push(JSON.parse(init.body)), new Response('{}', { headers: { 'content-type': 'application/json' } }));
  const proxy = await startModelProxy({ policy: bare, model: 'claude-main', origin: 'https://provider.invalid', credential: () => 'provider-secret', hooks, log: () => {}, fetch: fetchUp }, 'session-key');
  t.after(() => proxy.close());
  const res = await fetch(`${proxy.url}/v1/messages?beta=true`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer session-key', 'anthropic-version': '2023-06-01' }, body: JSON.stringify(turn) });
  await res.text();
  assert.equal(res.status, 200);
  assert.equal(JSON.stringify(forwarded[0]?.messages.at(-1).content).includes(NOTE), true, 'the turn\'s request carries the note');
});

test('a session whose only tools are a remote MCP server\'s tells its requests apart by them: a body offering one is the turn\'s, a body offering none is not', () => {
  // The run's MCP tool, a host tool like any other: the CLI offers it as mcp__hands__<its name>.
  const options = { tools: ['mcp__docs__search'] };
  assert.equal(anthropicAnswers({ tools: [{ name: 'mcp__hands__mcp__docs__search', input_schema: { type: 'object' } }] }, options), true, 'a body offering the remote tool is the turn\'s');
  assert.equal(anthropicAnswers({ messages: [] }, options), false, 'a body offering no tool is a side call');
});

test('a session whose only tools are a remote MCP server\'s: its title call takes no note, and the turn\'s request, which offers the remote tool, takes it', async (t) => {
  const { startModelProxy } = await import('@parcha/agentrun-kernel/host');
  const remote = anthropicPolicy({ model: 'claude-main', tools: ['mcp__docs__search'] });
  const forwarded = [];
  const notes = [NOTE];
  const hooks = { beforeRequest: async () => {}, afterRequest: async () => {}, note: () => notes.shift() };
  const fetchUp = async (_url, init) => (forwarded.push(JSON.parse(init.body)), new Response('{}', { headers: { 'content-type': 'application/json' } }));
  const proxy = await startModelProxy({ policy: remote, model: 'claude-main', origin: 'https://provider.invalid', credential: () => 'provider-secret', hooks, log: () => {}, fetch: fetchUp }, 'session-key');
  t.after(() => proxy.close());
  const post = async (sent) => {
    const res = await fetch(`${proxy.url}/v1/messages?beta=true`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer session-key', 'anthropic-version': '2023-06-01' }, body: JSON.stringify(sent) });
    await res.text();
    return res.status;
  };
  const title = { model: 'claude-main', max_tokens: 512, messages: [{ role: 'user', content: [{ type: 'text', text: 'Write a 5-10 word title for this conversation.' }] }] };
  const turn = { model: 'claude-main', max_tokens: 32_000, tools: [{ name: 'mcp__hands__mcp__docs__search', description: 'Search the docs.', input_schema: { type: 'object', properties: {} } }], messages: [{ role: 'user', content: [{ type: 'text', text: 'Find the install steps.' }] }] };
  assert.deepEqual([await post(title), await post(turn)], [200, 200], 'both forwarded');
  const carries = (sent) => JSON.stringify(sent.messages.findLast((message) => message.role === 'user').content).includes(NOTE);
  assert.deepEqual(forwarded.map(carries), [false, true], 'the title call goes as the CLI sent it; the turn\'s request carries the note');
});
