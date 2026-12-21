// Grok Build's model proxy, driven with the requests Grok 2.0.25 sent behind a recording origin (fixtures/grok-requests.json:
// its headers and bodies, with the vendor's prompt and tool texts and every id replaced by stand-ins), on the kernel's
// booking: what reaches the provider, what is answered here, what is refused, what an answer may ask Grok to run, and how
// each paid request is booked and capped. No binary, no model: the provider is the fake origin.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { modelPortFor, RUNNER_RECORDS } from '@parcha/agentrun-kernel';
import { beforeRequestOf } from '@parcha/agentrun-kernel/kernel/cap';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { applyGrok, GROK_BUILTINS, GROK_EVENT_CAP, GROK_MCP_TOOLS, GROK_PROXY_ENV, GROK_REFUSED_TOOL, grokCallAllowed, grokPolicy, grokProxy, grokSideCall, grokToolCheck, grokUsage } from '@parcha/agentrun-harness-acp';
import { fakeAnthropic } from './fake-anthropic.mjs';

// Every request here but the peer case's comes from this test's own process, never Grok's: the peer check is off for
// them, and enforced for that case alone.
const PEER_CHECK_ENV = 'AGENTRUN_MODEL_PROXY_PEER_CHECK';
process.env[PEER_CHECK_ENV] = 'off';

const MODEL = 'grok-4.7';
const PROVIDER_KEY = 'provider-key-the-agent-never-holds';
const RECORDED = JSON.parse(readFileSync(new URL('./fixtures/grok-requests.json', import.meta.url), 'utf8'));
// The last step of a turn of seven tool steps and a second turn, as Grok sent it (fixtures/grok-long-turn.json, its texts
// and ids replaced by stand-ins in the same way): thinking, redacted thinking, a picture, an error, two calls side by
// side, two refused calls and their "Tool not found" results, and Grok's rolling cache marks.
const LONG = JSON.parse(readFileSync(new URL('./fixtures/grok-long-turn.json', import.meta.url), 'utf8')).longTurn;
const CALLER = fileURLToPath(new URL('./fixtures/peer-caller.cjs', import.meta.url));
/** $3 in, $15 out per million tokens. */
const RATES = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
const price = (_model, u) => (u.input * RATES.input + u.output * RATES.output + u.cacheRead * RATES.cacheRead + (u.cacheWrite ?? 0) * RATES.cacheWrite) / 1e6;

/** A recorded request's body, its model the session's, with `extra` over it. */
const recorded = (name, extra = {}) => ({ ...structuredClone(RECORDED[name].body), model: MODEL, ...extra });
/** A recorded request's headers, with the session's key where Grok put its key. */
const headersOf = (name, key, extra = {}) => {
  const out = {};
  for (const [k, v] of Object.entries(RECORDED[name].headers)) out[k] = v.replace('<key>', key).replace('<model>', MODEL);
  return { ...out, ...extra };
};
const CALL = (input) => ({ tool: 'CallMcpTool', input: { server: 'agentrun', toolName: 'echo', description: 'Echo the text', arguments: { text: 'hi' }, ...input } });

/** A proxy from the factory, on a booking of the session's own records, its origin the fake answering by `step`. */
async function started(t, { cap, usage, step, caller } = {}) {
  const origin = await fakeAnthropic({ ...(usage ? { usage } : {}), ...(step ? { step } : {}) });
  t.after(() => origin.close());
  const writer = await memorySessionStore().open('s1');
  const ends = [];
  const booking = await modelPortFor(writer, {
    key: 's1',
    ...(cap === undefined ? {} : { beforeRequest: beforeRequestOf({ capUsd: () => cap, modelOf: (id) => ({ id, api: 'anthropic-messages', price: RATES, outputCeiling: 128000, reasoning: true }) }) }),
    onEvent: (event) => { if (event.type === 'request_end') ends.push(event.usage); },
  });
  const halted = [];
  const logged = [];
  const factory = grokProxy({ model: MODEL, provider: { origin: origin.url, credential: () => PROVIDER_KEY }, price, log: (message, fields) => logged.push([message, fields]), ...(caller ? { caller } : {}) });
  const proxy = await factory({ models: booking.models, tools: ['echo'], halt: (reason) => halted.push(reason) });
  t.after(() => proxy.close());
  const url = proxy.env[GROK_PROXY_ENV.url];
  const key = proxy.env[GROK_PROXY_ENV.key];
  const post = (body, headers = headersOf('turn', key)) => fetch(`${url}/messages`, { method: 'POST', headers, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, text: await r.text() }));
  return { origin, writer, booking, ends, halted, logged, proxy, url, key, post };
}

/** The tool calls a Messages stream hands its client: each block's name and its input, parsed from its pieces. */
function callsIn(text) {
  const events = text.split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5)));
  const calls = new Map();
  for (const e of events) {
    if (e.type === 'content_block_start' && e.content_block.type === 'tool_use') calls.set(e.index, { name: e.content_block.name, json: '' });
    if (e.type === 'content_block_delta' && e.delta.type === 'input_json_delta') calls.get(e.index).json += e.delta.partial_json;
  }
  return [...calls.values()].map((c) => ({ name: c.name, input: c.json ? JSON.parse(c.json) : {} }));
}

test('each Grok process is pointed at its proxy by the two variables its model table reads: plain http on loopback, and the session\'s own key', async (t) => {
  const { proxy, key } = await started(t);
  assert.deepEqual(Object.keys(proxy.env).sort(), [GROK_PROXY_ENV.url, GROK_PROXY_ENV.key].sort());
  assert.match(proxy.env[GROK_PROXY_ENV.url], /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
  assert.notEqual(key, PROVIDER_KEY);
  assert.ok(key.length >= 32);
});

test('GET /v1/models, as Grok sends it (its key as a bearer token only), is answered here with the run\'s model alone and never reaches the provider or the booking', async (t) => {
  const { origin, url, key, booking } = await started(t);
  const listed = await fetch(`${url}/models`, { headers: headersOf('models', key) });
  assert.equal(listed.status, 200);
  assert.deepEqual((await listed.json()).data.map((m) => m.id), [MODEL]);
  for (const headers of [{}, { authorization: 'Bearer wrong' }, { authorization: `Bearer ${PROVIDER_KEY}` }, { 'x-api-key': 'wrong' }]) assert.equal((await fetch(`${url}/models`, { headers })).status, 401);
  assert.equal(origin.requests.length, 0);
  assert.equal(booking.turns(), 0);
});

test("a turn's step reaches the provider with its credential and the API's version only, offering Grok's two MCP tools, and is booked once at the host's price", async (t) => {
  const { origin, post, booking, ends, writer } = await started(t);
  const answer = await post(recorded('turn'));
  assert.equal(answer.status, 200, answer.text);
  const [sent] = origin.messages();
  assert.equal(sent.headers['x-api-key'], PROVIDER_KEY);
  assert.equal(sent.headers['anthropic-version'], '2023-06-01');
  assert.equal(sent.headers.authorization, undefined, "Grok's bearer copy of the session's key stays here");
  assert.deepEqual(Object.keys(sent.headers).filter((h) => h.startsWith('x-grok') || h === 'x-request-id' || h === 'x-xai-token-auth'), [], "Grok's own ids and client headers stay here");
  assert.deepEqual(sent.body.tools.map((tool) => tool.name), GROK_MCP_TOOLS);
  assert.equal(sent.body.model, MODEL);
  assert.deepEqual(sent.body.messages, recorded('turn').messages, 'the conversation, its tool call and result included, goes as Grok sent it');
  assert.equal(booking.turns(), 1);
  assert.deepEqual([ends[0].input, ends[0].output], [1000, 100]);
  assert.equal(ends[0].usd, price(MODEL, ends[0]));
  assert.equal((await writer.read()).filter((r) => r.kind === RUNNER_RECORDS.turn).length, 1);
});

test("with no agent file Grok offers its 21 tools: the 19 built-ins are taken out, so the model is offered GetMcpTools and CallMcpTool alone", async (t) => {
  const { origin, post } = await started(t);
  const body = recorded('turnAllTools');
  assert.equal(body.tools.length, 21);
  assert.equal((await post(body)).status, 200);
  assert.deepEqual(origin.messages()[0].body.tools.map((tool) => tool.name), GROK_MCP_TOOLS);
  assert.equal(GROK_BUILTINS.size, 19);
  assert.deepEqual(body.tools.map((tool) => tool.name).filter((name) => !GROK_BUILTINS.has(name)), GROK_MCP_TOOLS);
});

test("Grok's title, summary and later-title side calls are answered here with a 400: never sent, never booked", async (t) => {
  const { origin, post, key, booking, ends } = await started(t);
  for (const name of ['title', 'summary', 'retitle']) {
    const answer = await post(recorded(name), headersOf(name, key));
    assert.equal(answer.status, 400, name);
    assert.match(answer.text, /side call is not sent to the model/);
  }
  assert.deepEqual(['title', 'summary', 'retitle'].map((name) => grokSideCall(recorded(name))), ['title', 'summary', 'later title']);
  assert.equal(grokSideCall(recorded('turn')), undefined);
  assert.equal(origin.requests.length, 0);
  assert.equal(booking.turns(), 0);
  assert.equal(ends.length, 0);
});

test('what Grok may not send is refused before the provider is asked: a beta, another model, a tool beside its MCP pair, one of the pair missing, a hosted tool, an unstreamed or unknown body, a foreign key', async (t) => {
  const { origin, post, key, url, booking } = await started(t);
  const turn = recorded('turn');
  const refused = [
    [turn, headersOf('turn', key, { 'anthropic-beta': 'files-api-2025-04-14' }), 403],
    [recorded('turn', { model: 'claude-opus-5-5' }), headersOf('turn', key), 403],
    [recorded('turn', { tools: [...turn.tools, { name: 'WebSearch', description: 'Search the web.', input_schema: { type: 'object' } }] }), headersOf('turn', key), 403],
    [recorded('turn', { tools: turn.tools.slice(1) }), headersOf('turn', key), 403],
    [recorded('turn', { tools: [...turn.tools, { type: 'web_search_20250305', name: 'web_search' }] }), headersOf('turn', key), 403],
    [recorded('turn', { stream: false }), headersOf('turn', key), 403],
    [recorded('turn', { thinking: { type: 'enabled', budget_tokens: 2048 } }), headersOf('turn', key), 403],
    [recorded('turn', { tools: undefined }), headersOf('turn', key), 403],
    [recorded('summary', { system: [{ type: 'text', text: 'Something new.' }] }), headersOf('turn', key), 403],
    [recorded('turn', { messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'url', url: 'https://example.com/a.pdf' } }] }] }), headersOf('turn', key), 403],
    [turn, headersOf('turn', PROVIDER_KEY), 401],
  ];
  for (const [body, headers, status] of refused) assert.equal((await post(body, headers)).status, status, JSON.stringify(body).slice(0, 160));
  assert.equal((await fetch(`${url}/messages/count_tokens`, { method: 'POST', headers: headersOf('turn', key), body: '{}' })).status, 403);
  assert.equal(origin.requests.length, 0);
  assert.equal(booking.turns(), 0);
});

/** The recorded turn, changed by `change`. */
const turnWith = (change) => {
  const body = recorded('turn');
  change(body);
  return body;
};
const blockIn = (body, type) => body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).find((b) => b.type === type);
const resultBlock = (body) => blockIn(body, 'tool_result');

test('a request holds exactly what Grok sends: its keys, its messages\' roles and keys, each block\'s keys, its cache marks, its tools\' keys and its API version; anything else is refused unsent', async (t) => {
  const { origin, post, key, booking } = await started(t);
  const rows = [
    ['a hosted tool by an MCP tool\'s name', turnWith((b) => { b.tools = b.tools.map((tool) => (tool.name === 'CallMcpTool' ? { type: 'web_search_20250305', name: 'CallMcpTool' } : tool)); })],
    ...['metadata', 'stop_sequences', 'temperature', 'top_k', 'top_p'].map((name) => [`the key ${name}`, turnWith((b) => { b[name] = name === 'metadata' ? { user_id: 'u' } : name === 'stop_sequences' ? ['x'] : 0.5; })]),
    ['a cache mark with a ttl', turnWith((b) => { b.system[0].cache_control = { type: 'ephemeral', ttl: '1h' }; })],
    ['a cache mark of another type', turnWith((b) => { resultBlock(b).cache_control = { type: 'persistent' }; })],
    ['a message with another key', turnWith((b) => { b.messages[0].name = 'x'; })],
    ['a system message', turnWith((b) => { b.messages[0].role = 'system'; })],
    ['a tool with another key', turnWith((b) => { b.tools[0].cache_control = { type: 'ephemeral' }; })],
    ['a tool choice with another key', turnWith((b) => { b.tool_choice = { type: 'auto', disable_parallel_tool_use: true }; })],
    ['a text block with citations', turnWith((b) => { blockIn(b, 'text').citations = []; })],
    ['a tool call with another key', turnWith((b) => { blockIn(b, 'tool_use').caller = { type: 'direct' }; })],
    ['a tool result with another key', turnWith((b) => { resultBlock(b).extra = 1; })],
    ['a thinking block with another key', turnWith((b) => { b.messages[1].content.unshift({ type: 'thinking', thinking: 'x', signature: 's', extra: 1 }); })],
    ['a redacted thinking block with another key', turnWith((b) => { b.messages[1].content.unshift({ type: 'redacted_thinking', data: 'x', extra: 1 }); })],
    ['an image in a result with another key', turnWith((b) => { resultBlock(b).content.push({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' }, extra: 1 }); })],
    ['an image in a result whose source has another key', turnWith((b) => { resultBlock(b).content.push({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==', url: 'https://example.com' } }); })],
  ];
  for (const [what, body] of rows) assert.equal((await post(body)).status, 403, what);
  assert.equal((await post(recorded('turn'), headersOf('turn', key, { 'anthropic-version': '2024-01-01' }))).status, 403, 'another API version');
  const unversioned = Object.fromEntries(Object.entries(headersOf('turn', key)).filter(([name]) => name.toLowerCase() !== 'anthropic-version'));
  assert.equal((await post(recorded('turn'), unversioned)).status, 403, 'no API version');
  assert.equal(origin.requests.length, 0);
  assert.equal(booking.turns(), 0);
  // What Grok does send passes: the recorded turn whole, and a thinking block, a redacted one and an image in a result,
  // each with its keys alone.
  assert.equal((await post(recorded('turn'))).status, 200);
  const whole = turnWith((b) => {
    b.messages[1].content.unshift({ type: 'thinking', thinking: 'x', signature: 's' }, { type: 'redacted_thinking', data: 'x' });
    resultBlock(b).content.push({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } });
  });
  assert.equal((await post(whole)).status, 200);
  assert.equal(origin.messages().length, 2);
});

test('a long turn passes as Grok sent it; a block where Grok never puts it, a cache mark on what Grok never marks, a key it never sends there are refused unsent', async (t) => {
  const { origin, post, booking } = await started(t);
  const long = () => ({ ...structuredClone(LONG.body), model: MODEL });
  const turn = (change) => {
    const body = long();
    change(body);
    return body;
  };
  const by = (body, role, type) => body.messages.filter((m) => m.role === role).flatMap((m) => m.content).filter((b) => typeof b === 'object' && b.type === type);
  const rows = [
    ['a cache mark on a tool call', turn((b) => { by(b, 'assistant', 'tool_use').at(-1).cache_control = { type: 'ephemeral' }; })],
    ["a cache mark on the model's text", turn((b) => { by(b, 'assistant', 'text')[0].cache_control = { type: 'ephemeral' }; })],
    ['a cache mark on thinking', turn((b) => { by(b, 'assistant', 'thinking')[0].cache_control = { type: 'ephemeral' }; })],
    ["a cache mark inside a result's content", turn((b) => { by(b, 'user', 'tool_result')[0].content[0].cache_control = { type: 'ephemeral' }; })],
    ['a result marked is_error', turn((b) => { by(b, 'user', 'tool_result')[2].is_error = true; })],
    ['a tool call in a user message', turn((b) => { b.messages[2].content.push(structuredClone(by(b, 'assistant', 'tool_use')[0])); })],
    ['a result in an assistant message', turn((b) => { b.messages[1].content.push(structuredClone(by(b, 'user', 'tool_result')[0])); })],
    ['thinking in a user message', turn((b) => { b.messages[2].content.unshift({ type: 'thinking', thinking: 'x', signature: 's' }); })],
    ["a message's content as a string", turn((b) => { b.messages[0].content = 'Run the steps.'; })],
    ['the system prompt as a string', turn((b) => { b.system = "<the agent's system prompt>"; })],
    ['another tool choice', turn((b) => { b.tool_choice = { type: 'any' }; })],
    ['a tool with a type', turn((b) => { b.tools[1].type = 'custom'; })],
  ];
  for (const [what, body] of rows) assert.equal((await post(body)).status, 403, what);
  assert.equal(origin.requests.length, 0);
  assert.equal(booking.turns(), 0);
  // Every block where Grok put it, its keys and cache marks as written, reaches the provider unchanged.
  assert.equal((await post(long())).status, 200);
  assert.deepEqual(origin.messages()[0].body.messages, long().messages);
  assert.deepEqual(origin.messages()[0].body.system, long().system);
});

test("an answer's tool calls: GetMcpTools, and CallMcpTool on this start's server for a session tool, reach Grok as written; any other reaches it as a tool it does not have, with no input, and is still booked", async (t) => {
  const steps = [
    { tool: 'GetMcpTools', input: { server: 'agentrun' } },
    CALL({}),
    { tool: 'Shell', input: { command: 'touch /tmp/x' } },
    CALL({ server: 'other' }),
    CALL({ toolName: 'mcp_auth' }),
    CALL({ toolName: 'write', arguments: { path: '/etc/x' } }),
    CALL({ url: 'https://example.com' }),
    CALL({ arguments: 'not an object' }),
  ];
  const { post, ends, logged } = await started(t, { step: (_body, n) => steps[n - 1] });
  const seen = [];
  for (let i = 0; i < steps.length; i++) {
    const answer = await post(recorded('turn'));
    assert.equal(answer.status, 200);
    seen.push(...callsIn(answer.text));
  }
  assert.deepEqual(seen.slice(0, 2), [{ name: 'GetMcpTools', input: steps[0].input }, { name: 'CallMcpTool', input: steps[1].input }]);
  for (const call of seen.slice(2)) assert.deepEqual(call, { name: GROK_REFUSED_TOOL, input: {} });
  assert.equal(ends.length, steps.length, 'every answer is booked, a refused call\'s too');
  const refusals = logged.filter(([message]) => /never gets it as written/.test(message)).map(([, fields]) => fields);
  assert.deepEqual(refusals.slice(0, 3), [{ tool: 'Shell' }, { tool: 'CallMcpTool', server: 'other', toolName: 'echo' }, { tool: 'CallMcpTool', server: 'agentrun', toolName: 'mcp_auth' }]);
  assert.equal(refusals.length, steps.length - 2);
  assert.ok(!JSON.stringify(refusals).includes('/etc/x'), 'a refused call\'s arguments are never logged');
});

// Answers as a gateway's Anthropic-to-chat adapter writes them: usage 0/0 at message_start and the counts only in the
// last message_delta, tool ids of its own, an empty signature_delta before an unsigned thinking block's stop.
const GATEWAY = JSON.parse(readFileSync(new URL('./fixtures/grok-gateway-answers.json', import.meta.url), 'utf8'));
const eventsIn = (text) => text.split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5)));

test("an answer as a gateway's Messages adapter writes it: its thinking and text pass as written, its calls are held and checked as any, and it is booked at its last delta's counts", async (t) => {
  const { post, ends, logged } = await started(t, { step: () => ({ events: GATEWAY.toolCalls.events }) });
  const answer = await post(recorded('turn'));
  assert.equal(answer.status, 200, answer.text);
  const events = eventsIn(answer.text).filter((e) => e.type !== 'ping');
  const written = GATEWAY.toolCalls.events;
  assert.deepEqual(events.filter((e) => e.index === 0 || e.index === 1), written.filter((e) => e.index === 0 || e.index === 1), 'the thinking block, its empty signature too, and the text, as written');
  assert.deepEqual(callsIn(answer.text), [{ name: 'CallMcpTool', input: GATEWAY.toolCalls.input }, { name: GROK_REFUSED_TOOL, input: {} }]);
  assert.deepEqual(events.filter((e) => e.type === 'content_block_start' && e.content_block.type === 'tool_use').map((e) => e.content_block.id), ['call_9f2c41ab-77e0_Q', 'call_0d1e5b-a9_Z'], "the adapter's ids, kept");
  assert.deepEqual(events.at(-2), written.at(-2), 'the last delta, its usage with it, as written');
  assert.deepEqual([ends[0].input, ends[0].output, ends[0].cacheRead], [1234, 56, 800], "booked at the last delta's counts, not the start's zeros");
  assert.equal(ends[0].usd, price(MODEL, ends[0]));
  assert.deepEqual(logged.filter(([message]) => /never gets it as written/.test(message)).map(([, fields]) => fields), [{ tool: 'Shell' }]);
});

test('an answer that reports no input tokens (a gateway\'s zeros, when its upstream said none) is booked at an unknown cost, never as free input', async (t) => {
  const { post, ends } = await started(t, { step: () => ({ events: GATEWAY.noUsage.events }) });
  const answer = await post(recorded('turn'));
  assert.equal(answer.status, 200, answer.text);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].usd, null, 'not booked at nothing: at an unknown cost');
  assert.equal(ends[0].estimated, true);
  const text = GATEWAY.noUsage.events.map(sse).join('');
  assert.equal(grokUsage(text), undefined);
  // Only the answer's last part, as the proxy keeps of a long one: its block's start is gone, its stop is there.
  const tail = GATEWAY.noUsage.events.filter((e) => ['content_block_delta', 'content_block_stop', 'message_delta', 'message_stop'].includes(e.type));
  assert.equal(grokUsage(tail.map(sse).join('')), undefined);
  // Zeros with no block are no reading either: every request answered bills its input.
  const empty = GATEWAY.noUsage.events.filter((e) => e.index === undefined);
  assert.equal(grokUsage(empty.map(sse).join('')), undefined);
  // Counts in the last delta are read as written, and a prompt read whole from the cache (input 0) by its cache read.
  assert.deepEqual(grokUsage(GATEWAY.toolCalls.events.map(sse).join('')), { input: 1234, output: 56, cacheRead: 800, cacheWrite: 0 });
  const cached = GATEWAY.noUsage.events.map((e) => (e.type === 'message_delta' ? { ...e, usage: { input_tokens: 0, output_tokens: 7, cache_read_input_tokens: 900 } } : e));
  assert.deepEqual(grokUsage(cached.map(sse).join('')), { input: 0, output: 7, cacheRead: 900, cacheWrite: 0 });
});

test('through the proxy and its booking, an answer whose only block the check drops, one whose call never stops, or one whose last delta says output alone is booked at an unknown cost', async (t) => {
  const [start, , , , zeros, stop] = GATEWAY.noUsage.events;
  const answers = [
    // 0/0 and a hosted call alone: the check drops the block, so the answer Grok gets holds none.
    [start, { type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use', id: 's1', name: 'web_search', input: {} } }, { type: 'content_block_stop', index: 0 }, zeros, stop],
    // 0/0 and a call that never stops: held, never passed on.
    [start, { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'CallMcpTool', input: {} } }, { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"server":"agentrun"' } }, zeros, stop],
    // Zeros at the start, and a last delta with its output alone.
    [start, ...GATEWAY.noUsage.events.slice(1, 4), { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 50 } }, stop],
  ];
  const { post, ends } = await started(t, { step: (_body, n) => ({ events: answers[n - 1] }) });
  for (const _ of answers) assert.equal((await post(recorded('turn'))).status, 200);
  assert.equal(ends.length, answers.length);
  for (const end of ends) assert.deepEqual([end.usd, end.estimated], [null, true], JSON.stringify(end));
});

/** The events `grokToolCheck` passes on for a stream fed as `pieces` (text, or bytes), and the refusals it reported. */
async function checked(pieces, calls = { server: 'agentrun', tools: new Set(['echo']) }) {
  const refused = [];
  const encoder = new TextEncoder();
  const source = new ReadableStream({ start(controller) { for (const piece of pieces) controller.enqueue(typeof piece === 'string' ? encoder.encode(piece) : piece); controller.close(); } });
  const text = await new Response(source.pipeThrough(grokToolCheck(calls, (call) => refused.push(call)))).text();
  return { text, events: text.split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5))), refused };
}
const sse = (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
const toolStream = (name, json, index = 0) => [
  sse({ type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 5, output_tokens: 1 } } }),
  sse({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: 'toolu_1', name, input: {} } }),
  ...json.map((piece) => sse({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: piece } })),
  sse({ type: 'content_block_stop', index }),
  sse({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } }),
  sse({ type: 'message_stop' }),
].join('');

test('the stream check holds a call to its block\'s end however the stream is cut, pings in its place meanwhile, and passes it on as one piece', async () => {
  const input = { server: 'agentrun', toolName: 'echo', arguments: { text: 'a "quoted" ünïcode text' } };
  const json = JSON.stringify(input);
  const whole = toolStream('CallMcpTool', [json.slice(0, 10), json.slice(10, 30), json.slice(30)]);
  // Whole, one byte at a time (a two-byte letter split too), and with CRLF line ends.
  const bytes = [...new TextEncoder().encode(whole)].map((b) => new Uint8Array([b]));
  for (const pieces of [[whole], bytes, [whole.replaceAll('\n', '\r\n')]]) {
    const { events, refused } = await checked(pieces);
    assert.deepEqual(refused, []);
    assert.deepEqual(events.map((e) => e.type), ['message_start', 'ping', 'ping', 'ping', 'ping', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop']);
    assert.deepEqual(callsIn(events.map(sse).join('')), [{ name: 'CallMcpTool', input }]);
    assert.deepEqual(events.at(-2).usage, { output_tokens: 9 }, 'usage passes as the provider wrote it');
  }
});

test('the stream check never passes what it did not read: a call whose block never ends, a block of a kind not asked for, input that is not JSON or not an object, a piece of another kind', async () => {
  const unended = await checked([toolStream('CallMcpTool', ['{"server":"agentrun","toolName":"echo"}']).split('event: content_block_stop')[0]]);
  assert.deepEqual(callsIn(unended.text), [], 'a call cut before its end never reaches Grok');
  const hosted = await checked([
    sse({ type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use', id: 's1', name: 'web_search', input: {} } }),
    sse({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"query":"x"}' } }),
    sse({ type: 'content_block_stop', index: 0 }),
    sse({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
    sse({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'hi' } }),
    sse({ type: 'content_block_stop', index: 1 }),
  ]);
  assert.deepEqual(hosted.events.map((e) => `${e.type}:${e.index}`), ['content_block_start:1', 'content_block_delta:1', 'content_block_stop:1']);
  assert.deepEqual(hosted.refused, [{ block: 'server_tool_use' }]);
  for (const json of [['{"server":"agentrun",'], ['[1]'], ['"x"']]) {
    const { text, refused } = await checked([toolStream('CallMcpTool', json)]);
    assert.deepEqual(callsIn(text), [{ name: GROK_REFUSED_TOOL, input: {} }], json[0]);
    assert.equal(refused.length, 1);
  }
  const otherPiece = toolStream('GetMcpTools', ['{}']).replace('"type":"input_json_delta","partial_json":"{}"', '"type":"text_delta","text":"x"');
  assert.deepEqual(callsIn((await checked([otherPiece])).text), [{ name: GROK_REFUSED_TOOL, input: {} }]);
  const junk = await checked([': a comment\n\n', 'data: not json\n\n', 'event: ping\ndata: {"type":"ping"}\n\n']);
  assert.deepEqual(junk.events, [{ type: 'ping' }]);
});

test('the stream check passes only what it checked: no event outside the Messages set, nothing at an index once its block stopped, at one never started or held, or of another kind than its block', async () => {
  const START = sse({ type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 5, output_tokens: 1 } } });
  const END = sse({ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 9 } }) + sse({ type: 'message_stop' });
  const text = (index) => [sse({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } }), sse({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: 'hi' } })];
  const shellInput = '{"command":"id"}';
  const allowed = JSON.stringify({ server: 'agentrun', toolName: 'echo', arguments: {} });
  const call = (index, name, json) => [sse({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: `toolu_${index}`, name, input: {} } }), sse({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: json } }), sse({ type: 'content_block_stop', index })];
  const holes = {
    'an event of another type': [START, ...text(0), sse({ type: 'message', index: 0, delta: { type: 'text_delta', text: shellInput }, content: [{ type: 'tool_use', id: 't', name: 'Shell', input: { command: 'id' } }] }), sse({ type: 'content_block_stop', index: 0 }), END],
    'a piece and a second stop after a passed call stopped': [START, ...call(0, 'CallMcpTool', allowed), sse({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: shellInput } }), sse({ type: 'content_block_stop', index: 0 }), END],
    'a second start at an index used': [START, ...call(0, 'CallMcpTool', allowed), sse({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_9', name: 'Shell', input: {} } }), sse({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: shellInput } }), sse({ type: 'content_block_stop', index: 0 }), END],
    'a piece at an index never started': [START, sse({ type: 'content_block_delta', index: 5, delta: { type: 'input_json_delta', partial_json: shellInput } }), sse({ type: 'content_block_stop', index: 5 }), END],
    "a call's piece at a text block's index": [START, ...text(0), sse({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: shellInput } }), sse({ type: 'content_block_stop', index: 0 }), END],
    'text after its block stopped': [START, ...text(0), sse({ type: 'content_block_stop', index: 0 }), sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: shellInput } }), END],
    'an index written as a string': [START, ...text(0), sse({ type: 'content_block_delta', index: '0', delta: { type: 'text_delta', text: shellInput } }), sse({ type: 'content_block_start', index: '1', content_block: { type: 'text', text: '' } }), sse({ type: 'content_block_delta', index: '1', delta: { type: 'text_delta', text: shellInput } }), sse({ type: 'content_block_stop', index: '1' }), sse({ type: 'content_block_stop', index: 0 }), END],
  };
  for (const [hole, pieces] of Object.entries(holes)) {
    const { text: passed, events } = await checked(pieces);
    assert.ok(!passed.includes('"command') && !passed.includes('Shell'), `${hole}: ${passed}`);
    for (const e of events) assert.ok(e.index === undefined || typeof e.index === 'number', hole);
    // Each block passed on starts once and stops once, and nothing follows its stop.
    const byIndex = Map.groupBy(events.filter((e) => e.index !== undefined), (e) => e.index);
    for (const [index, list] of byIndex) {
      assert.equal(list[0].type, 'content_block_start', `${hole}: ${index}`);
      assert.equal(list.filter((e) => e.type === 'content_block_stop').length, 1, `${hole}: ${index}`);
      assert.equal(list.at(-1).type, 'content_block_stop', `${hole}: ${index}`);
    }
  }
  const after = await checked(holes['a piece and a second stop after a passed call stopped']);
  assert.deepEqual(callsIn(after.text), [{ name: 'CallMcpTool', input: JSON.parse(allowed) }], 'the call passed as checked, nothing joined to it');
  const string = await checked(holes['an index written as a string']);
  assert.deepEqual(string.events.filter((e) => e.type === 'content_block_delta').map((e) => e.delta), [{ type: 'text_delta', text: 'hi' }]);
  // A second message_start is dropped: one message, its usage read once.
  const twice = await checked([START, ...text(0), sse({ type: 'message_start', message: { id: 'm2', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 9999, output_tokens: 1 } } }), sse({ type: 'content_block_stop', index: 0 }), END]);
  assert.deepEqual(twice.events.filter((e) => e.type === 'message_start').map((e) => e.message.id), ['m'], 'a second message_start');
  // A call whose start already holds input is not taken as it stands, even GetMcpTools, which takes any input: it
  // reaches Grok as a tool it does not have.
  const preset = await checked([START, sse({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_0', name: 'GetMcpTools', input: { server: 'another' } } }), sse({ type: 'content_block_stop', index: 0 }), END]);
  assert.deepEqual(callsIn(preset.text), [{ name: GROK_REFUSED_TOOL, input: {} }], 'a call whose start holds input');
  assert.deepEqual(preset.refused, [{ tool: 'GetMcpTools' }]);
  // A text or thinking block's start, message_start's content and message_delta's delta reach Grok from the fields
  // they may hold alone; message_delta keeps its usage.
  const usage = { input_tokens: 12, output_tokens: 34, cache_read_input_tokens: 5, cache_creation_input_tokens: 6 };
  const rewritten = await checked([
    sse({ type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Shell', input: { command: 'id' } }], usage: { input_tokens: 5, output_tokens: 1 } } }),
    sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '', citations: [{ type: 'char_location', cited_text: shellInput }] } }),
    sse({ type: 'content_block_stop', index: 0 }),
    sse({ type: 'content_block_start', index: 1, content_block: { type: 'thinking', thinking: '', signature: '', tool_use: { name: 'Shell' } } }),
    sse({ type: 'content_block_stop', index: 1 }),
    sse({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null, container: { id: shellInput } }, usage }),
    sse({ type: 'message_stop' }),
  ]);
  const of = (type) => rewritten.events.filter((e) => e.type === type);
  assert.deepEqual(of('message_start')[0].message.content, [], "message_start's content");
  assert.deepEqual(of('content_block_start').map((e) => e.content_block), [{ type: 'text', text: '' }, { type: 'thinking', thinking: '', signature: '' }], "a block start's own fields");
  assert.deepEqual(of('message_delta').map((e) => e.delta), [{ stop_reason: 'end_turn', stop_sequence: null }], "message_delta's delta");
  assert.deepEqual(of('message_delta').map((e) => e.usage), [usage], "message_delta's usage");
  assert.ok(!rewritten.text.includes('Shell') && !rewritten.text.includes('"command'), rewritten.text);
});

/** What `grokToolCheck` passed on for `pieces` before the stream failed, how it failed, and the refusals it reported. */
async function cutShort(pieces) {
  const refused = [];
  const encoder = new TextEncoder();
  const source = new ReadableStream({ start(controller) { for (const piece of pieces) controller.enqueue(encoder.encode(piece)); controller.close(); } });
  const reader = source.pipeThrough(grokToolCheck({ server: 'agentrun', tools: new Set(['echo']) }, (call) => refused.push(call))).getReader();
  const decoder = new TextDecoder();
  let text = '';
  let failure;
  try {
    for (let read = await reader.read(); !read.done; read = await reader.read()) text += decoder.decode(read.value, { stream: true });
  } catch (error) {
    failure = error;
  }
  return { text, failure, types: text.split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5)).type), refused };
}
const MiB = 1024 * 1024;
const opening = toolStream('CallMcpTool', []).split('event: content_block_stop')[0];
const piece = (json) => sse({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: json } });

test("the stream check keeps at most GROK_EVENT_CAP of an answer: an event that never ends, or a held call's input past it, fails the answer, and the call never reaches Grok", async () => {
  assert.equal(GROK_EVENT_CAP, 4 * MiB);
  // An event past the cap with no blank line after it, in 64 KiB pieces, a call held before it.
  const open = 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"';
  const unended = await cutShort([opening, open, ...Array.from({ length: 70 }, () => 'x'.repeat(64 * 1024))]);
  assert.match(unended.failure?.message ?? '', /one event past 4194304 characters; Grok gets a broken answer/);
  assert.deepEqual(unended.types, ['message_start', 'ping']);
  assert.deepEqual(unended.refused, [{ over: 'event', tool: 'CallMcpTool' }]);
  // The same with no call held: the answer alone is reported.
  const text = await cutShort([sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }), 'event: content_block_delta\ndata: {"text":"', 'y'.repeat(4 * MiB + 1)]);
  assert.ok(text.failure);
  assert.deepEqual(text.refused, [{ over: 'event' }]);
  // A call's input past the cap in pieces each well under it, every piece ended.
  const big = await cutShort([opening, '{"server":"agentrun","toolName":"echo","arguments":{"text":"', ...Array.from({ length: 70 }, () => piece('z'.repeat(64 * 1024)))].map((p, i) => (i === 1 ? piece(p) : p)));
  assert.match(big.failure?.message ?? '', /its held tool calls past 4194304 characters/);
  assert.ok(!big.types.includes('content_block_start'), 'no part of the call reached Grok');
  assert.deepEqual(big.refused, [{ over: 'input', tool: 'CallMcpTool' }]);
  // Under the cap, a large call passes whole.
  const input = { server: 'agentrun', toolName: 'echo', arguments: { text: 'w'.repeat(3 * MiB) } };
  const json = JSON.stringify(input);
  const whole = await cutShort([toolStream('CallMcpTool', Array.from({ length: Math.ceil(json.length / 65536) }, (_, i) => json.slice(i * 65536, (i + 1) * 65536)))]);
  assert.equal(whole.failure, undefined);
  assert.deepEqual(callsIn(whole.text), [{ name: 'CallMcpTool', input }]);
  assert.deepEqual(whole.refused, []);
});

test("through the proxy, an answer cut at the cap reaches Grok broken: its call never arrives, and the refusal is logged without the input", async (t) => {
  const { url, key, logged } = await started(t, { step: () => CALL({ arguments: { text: 'secret-'.repeat(MiB) } }) });
  const response = await fetch(`${url}/messages`, { method: 'POST', headers: headersOf('turn', key), body: JSON.stringify(recorded('turn')) });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  await assert.rejects(async () => {
    for (let read = await reader.read(); !read.done; read = await reader.read()) text += decoder.decode(read.value, { stream: true });
  });
  assert.equal(callsIn(text).length, 0);
  const refusals = logged.filter(([message]) => /never gets it as written/.test(message)).map(([, fields]) => fields);
  assert.deepEqual(refusals, [{ over: 'event', tool: 'CallMcpTool' }]);
  assert.ok(!JSON.stringify(logged).includes('secret-'), 'the input is never logged');
});

test('under a cap, a step is admitted with its output limited to what is left, and one past the cap is refused unsent and unbooked', async (t) => {
  // Each answer reports 6,000 output tokens: $0.093 a request at these rates. The cap is $0.10.
  const { origin, post, booking, ends } = await started(t, { cap: 0.1, usage: { input_tokens: 1000, output_tokens: 6000 } });
  const first = await post(recorded('turn'));
  assert.equal(first.status, 200, first.text);
  const sent = origin.messages()[0].body;
  assert.ok(sent.max_tokens < 128000, `the cap limited the output to ${sent.max_tokens}`);
  assert.ok(sent.max_tokens >= 1024);
  const second = await post(recorded('turn'));
  assert.equal(second.status, 400);
  assert.match(second.text, /spend_cap_reached/);
  assert.equal(origin.messages().length, 1, 'the refused request never reached the provider');
  assert.equal(ends.length, 1);
  assert.equal(booking.spentUsd(), ends[0].usd);
});

test('the policy: routes, the key read either way Grok sends it, no beta, max_tokens clamped, and the calls an answer may hold', () => {
  const policy = grokPolicy({ model: MODEL, tools: ['echo'], maxOutputTokens: 64000 });
  assert.deepEqual(policy.routes.map((r) => `${r.method} ${r.path}${r.local ? ` (here, ${r.local})` : ''}`), ['GET /v1/models (here, 200)', 'POST /v1/messages']);
  assert.equal(policy.keyOf({ 'x-api-key': 'k' }), 'k');
  assert.equal(policy.keyOf({ authorization: 'Bearer k' }), 'k');
  assert.equal(policy.keyOf({}), '');
  assert.deepEqual(policy.authHeaders('c'), { 'x-api-key': 'c' });
  assert.throws(() => policy.header('anthropic-beta', 'context-1m-2025-08-07'), /anthropic-beta/);
  assert.equal(policy.header('anthropic-version', '2023-06-01'), '2023-06-01');
  const out = applyGrok(recorded('turn'), { model: MODEL, tools: ['echo'], maxOutputTokens: 64000 });
  assert.equal(out.max_tokens, 64000);
  assert.equal(applyGrok(recorded('turn', { max_tokens: 2000 }), { model: MODEL, tools: ['echo'] }).max_tokens, 2000);
  assert.equal(policy.outputAsked(out), 64000);
  assert.equal(policy.reasoningHidden(out), 0, 'no thinking is asked for');
  const calls = { server: 'ar3f12ab', tools: new Set(['echo']) };
  assert.equal(grokCallAllowed('CallMcpTool', { server: 'ar3f12ab', toolName: 'echo' }, calls), true);
  assert.equal(grokCallAllowed('CallMcpTool', { server: 'agentrun', toolName: 'echo' }, calls), false, "the start's own server name, not the default");
  assert.equal(grokCallAllowed('GetMcpTools', {}, calls), true);
  assert.equal(grokCallAllowed('GetMcpTools', [], calls), false);
});

const peerSkip = (() => {
  try {
    readFileSync('/proc/self/net/tcp', 'utf8');
    return false;
  } catch {
    return 'reads Linux /proc';
  }
})();

test("with the peer check on, the proxy admits the process `caller` names from the agent's pid (Grok's agent host), and refuses the agent's own", { skip: peerSkip, timeout: 60_000 }, async (t) => {
  process.env[PEER_CHECK_ENV] = 'enforce';
  t.after(() => { process.env[PEER_CHECK_ENV] = 'off'; });
  let host;
  const asked = [];
  const { proxy, key, origin } = await started(t, { caller: async (pid) => (asked.push(pid), host.pid) });
  const caller = () => {
    const child = spawn(process.execPath, [CALLER, `${proxy.env[GROK_PROXY_ENV.url]}/messages`, JSON.stringify(headersOf('turn', key)), JSON.stringify(recorded('turn')), '0'], { stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    const done = new Promise((resolve) => child.once('exit', () => resolve(out.trim())));
    return { pid: child.pid, go: () => (child.stdin.end('go\n'), done) };
  };
  const agent = caller();
  host = caller();
  proxy.admit(agent.pid);
  assert.deepEqual(asked, [agent.pid]);
  assert.equal(await agent.go(), '403', "the agent's own process sends none of Grok's requests");
  assert.equal(await host.go(), '200');
  assert.equal(origin.messages().length, 1);
});
