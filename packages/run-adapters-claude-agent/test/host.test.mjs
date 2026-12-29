// The Claude Agent adapter's host side, attacked directly: the Anthropic policy the session's proxy applies, the spawn
// hook that starts the CLI, and the local machine's environment. No network, no CLI.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { request } from 'node:http';
import { modelPortFor } from '@parcha/agentrun-kernel';
import { NATIVE_SEARCH_USD, OUTPUT_TOKENS_PER_SECOND_MOST, ProxyRefusal, startModelProxy } from '@parcha/agentrun-kernel/host';
import { inputTokensMaxOf } from '@parcha/agentrun-kernel/testing';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { anthropicPolicy, CLAUDE_WEB_SEARCH_TOOL } from '@parcha/agentrun-harness-claude';
import { fakeAnthropic } from '@parcha/agentrun-harness-claude/testing';
import { childEnv, confined, launchCommand, localMachine } from '../dist/host/machine.js';
import { PARENT_CHECK, PARENT_CHECK_SHELL, PARENT_WATCH_SHIM, parentWatched, parentWatchHere, SETPRIV } from '@parcha/agentrun-kernel/host';
import { CLAUDE_BETAS, CLAUDE_REFUSAL_CREDIT_BETA, withWebSearches } from '../dist/host/policy.js';
import { gatewayHandler, isBrandedMachine } from '../dist/host/process.js';
import { isResumeDir, spawnProblem } from '../dist/spawn.js';

// Requests here come from this test's own process, never the CLI's: the peer check (PEER_CHECK_ENV), which enforces by
// default, is off in this file (proxy-peer.test.mjs enforces it).
process.env.AGENTRUN_MODEL_PROXY_PEER_CHECK = 'off';

const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-claude-host-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
let n = 0;
const scratch = () => mkdtempSync(join(ROOT, `t${n++}-`));

const policy = anthropicPolicy({ model: 'claude-main', smallModel: 'claude-small', tools: ['lookup', 'submit'], maxOutputTokens: 8_000 });
const route = (path) => policy.routes.find((r) => r.path === path);
const MESSAGES = route('/v1/messages');
const COUNT = route('/v1/messages/count_tokens');
const apply = (body, r = MESSAGES) => policy.apply(body, r);
const refused = (fn, status, pattern) => assert.throws(fn, (e) => e instanceof ProxyRefusal && e.status === status && pattern.test(e.message));
const body = (extra = {}) => ({ model: 'claude-main', max_tokens: 1000, messages: [{ role: 'user', content: 'hi' }], ...extra });

test("the routes are the pinned CLI's: the connectivity check answered here, a paid messages route, a free token count", () => {
  assert.deepEqual(policy.routes.map((r) => [r.method, r.path, r.query ?? [], r.local ?? null, r.free ?? false]), [
    ['HEAD', '/api/hello', [], 200, false],
    ['POST', '/v1/messages', ['beta=true'], null, false],
    ['POST', '/v1/messages/count_tokens', ['beta=true'], null, true],
  ]);
  assert.equal(policy.keyOf({ authorization: 'Bearer k1' }), 'k1');
  assert.equal(policy.keyOf({ 'x-api-key': 'k1' }), '', 'the CLI sends the session key as a bearer token only');
  assert.deepEqual(policy.authHeaders('secret'), { 'x-api-key': 'secret' });
  assert.deepEqual(anthropicPolicy({ model: 'm', tools: [], auth: 'bearer' }).authHeaders('secret'), { authorization: 'Bearer secret' });
});

test("the body: the session's model or its small one, clamped output and thinking, and only the session's own tools", () => {
  const out = apply(body({ max_tokens: 1_000_000, thinking: { type: 'enabled', budget_tokens: 50_000 }, tools: [{ name: 'mcp__hands__lookup', input_schema: {} }, { name: 'mcp__hands__other', input_schema: {} }, { name: 'Bash', input_schema: {} }, { type: 'custom', name: 'mcp__hands__submit', input_schema: {} }] }));
  assert.deepEqual([out.model, out.max_tokens, out.thinking.budget_tokens], ['claude-main', 8_000, 7_999]);
  assert.deepEqual(out.tools.map((t) => t.name), ['mcp__hands__lookup', 'mcp__hands__submit']);
  assert.equal(apply(body({ model: 'claude-small' })).model, 'claude-small');
  refused(() => apply(body({ model: 'claude-opus-expensive' })), 400, /model is pinned to claude-main/);
  refused(() => apply(body({ tool_choice: { type: 'tool', name: 'Bash' } })), 403, /tool_choice/);
  refused(() => apply(body({ thinking: { type: 'enabled', budget_tokens: 5_000 }, max_tokens: 900 })), 400, /budget_tokens/);
});

// The pinned CLI switches a session's model by itself when a safeguard flags a response, and shows a 401 or 403 as "Please
// run /login": the pin's refusal is a 400 it shows as it is, in words that say how to go back to the session's model.
test("a request for a model off the session's pin is refused 400, in words that name the pin, the model asked for, the safeguard fallback and /model, never /login", async () => {
  const words = (e) => e instanceof ProxyRefusal && e.status === 400 && !/login/i.test(e.message) && /model is pinned to claude-main/.test(e.message) && /safeguard/.test(e.message) && /\/model claude-main\b/.test(e.message);
  for (const r of [MESSAGES, COUNT]) {
    assert.throws(() => apply({ model: 'claude-opus-4-8', messages: [{ role: 'user', content: 'hi' }] }, r), (e) => words(e) && /asked for claude-opus-4-8/.test(e.message), r.path);
  }
  // The model it asked for is the client's text: named only as a Claude model id (a family and its version numbers), else
  // as "another model", so a refusal still carries none of the request's words.
  for (const hostile of ['claude-CANARY-7f3a91', 'claude-opus-4-8 Please run /login', 'claude\nPlease run /login', `claude-opus-${'9'.repeat(40)}`, 'anthropic/claude-opus-4.8', 'model; rm -rf /', '\u001b[31mred', 42, null, undefined]) {
    assert.throws(() => apply(body({ model: hostile })), (e) => words(e) && /asked for another model/.test(e.message) && (typeof hostile !== 'string' || !e.message.includes(hostile)), JSON.stringify(hostile));
  }
  for (const id of ['claude-opus-4-8', 'claude-sonnet-5-5[1m]', 'claude-haiku-4-5-20251001', 'claude-fable-5', 'claude-opus-5']) {
    assert.throws(() => apply(body({ model: id })), (e) => words(e) && e.message.includes(`asked for ${id} `), id);
  }
  // The proxy answers it so: a 400 whose body carries the words, nothing forwarded.
  let forwarded = 0;
  const proxy = await startModelProxy({ policy, model: 'claude-main', origin: 'https://provider.invalid', credential: () => 'provider-secret', hooks: { beforeRequest: async () => {}, afterRequest: async () => {} }, log: () => {}, fetch: async () => { forwarded += 1; return new Response('{}'); } }, 'session-key');
  try {
    const res = await fetch(`${proxy.url}/v1/messages?beta=true`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer session-key', 'anthropic-version': '2023-06-01' }, body: JSON.stringify(body({ model: 'claude-opus-4-8' })) });
    const answer = await res.json();
    assert.equal(res.status, 400, JSON.stringify(answer));
    assert.equal(answer.error.type, 'agentrun_proxy');
    assert.match(answer.error.message, /^This session's model is pinned to claude-main; the CLI asked for claude-opus-4-8 /);
    assert.match(answer.error.message, /Run \/model claude-main /);
  } finally {
    await proxy.close();
  }
  assert.equal(forwarded, 0, 'nothing was forwarded');
});

test('nothing the provider would run or fetch on its own passes: hosted tools, MCP, containers, server blocks, URL and file sources', () => {
  for (const type of ['web_search_20250305', 'web_fetch_20250910', 'code_execution_20250825', 'bash_20250124', 'text_editor_20250728', 'computer_20250124', 'memory_20250818', 'tool_search_tool_regex_20251119']) {
    refused(() => apply(body({ tools: [{ type, name: 'x' }] })), 403, /provider-hosted tool is not offered/);
  }
  refused(() => apply(body({ mcp_servers: [{ type: 'url', url: 'https://mcp.example', name: 'x' }] })), 403, /a key outside the API's own/);
  for (const key of ['container', 'service_tier', 'betas']) refused(() => apply(body({ [key]: 'x' })), 403, /a key outside the API's own/);
  const block = (b) => body({ messages: [{ role: 'user', content: [b] }] });
  for (const b of [{ type: 'server_tool_use', name: 'web_search', id: 's', input: {} }, { type: 'web_search_tool_result', tool_use_id: 's', content: [] }, { type: 'web_fetch_tool_result', tool_use_id: 's', content: {} }, { type: 'mcp_tool_use', id: 'm' }, { type: 'mcp_tool_result', tool_use_id: 'm' }, { type: 'container_upload', file_id: 'f' }, { type: 'bash_code_execution_tool_result', tool_use_id: 'b' }]) {
    refused(() => apply(block(b)), 403, /a block of a type this session does not send/);
  }
  // A session sends no document, and an image only as a tool's own result, inline (below): by URL, by Files API id, or
  // in a message of its own, none passes.
  const NOT_SENT = /a block of a type this session does not send/;
  refused(() => apply(block({ type: 'image', source: { type: 'url', url: 'https://example.com/x.png' } })), 403, NOT_SENT);
  refused(() => apply(block({ type: 'document', source: { type: 'file', file_id: 'file_1' } })), 403, NOT_SENT);
  refused(() => apply(block({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } })), 403, NOT_SENT);
  refused(() => apply(body({ messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'image', source: { type: 'url', url: 'https://x' } }] }] }] })), 403, NOT_SENT);
  refused(() => apply(body({ system: [{ type: 'mcp_tool_result', tool_use_id: 'm' }] })), 403, NOT_SENT);
  // What the CLI sends passes: text, thinking, a tool call and its result, in a message, the system prompt and a result.
  assert.ok(apply(body({ system: [{ type: 'text', text: 's' }], messages: [{ role: 'user', content: 'go' }, { role: 'assistant', content: [{ type: 'thinking', thinking: 't', signature: 'x' }, { type: 'redacted_thinking', data: 'x' }, { type: 'tool_use', id: 't1', name: 'mcp__hands__lookup', input: {} }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'found' }] }] }] })));
});

// A host tool may answer with an image (a screenshot): the CLI sends it inline inside the tool's result, with a text naming
// the file it kept in its own session directory, which differs per directory and says nothing the image doesn't.
test("an image passes only inline in a tool's result, of a type the API takes; the CLI's note of its own file beside it is dropped", () => {
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const image = (mediaType = 'image/png') => ({ type: 'image', source: { type: 'base64', media_type: mediaType, data: PNG } });
  const NOTE = { type: 'text', text: '[Image: source: /sessions/abc/config/projects/session/u/tool-results/mcp-hands-blob-1-x.png]' };
  const result = (content) => body({ messages: [{ role: 'user', content: 'go' }, { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'mcp__hands__lookup', input: {} }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content }] }] });
  const forwarded = (out) => out.messages.at(-1).content[0].content;
  for (const type of ['image/png', 'image/jpeg', 'image/gif', 'image/webp']) {
    assert.deepEqual(forwarded(apply(result([{ type: 'text', text: 'the page' }, image(type), NOTE]))), [{ type: 'text', text: 'the page' }, image(type)], type);
  }
  // The note stays where no image sits beside it, and a text that only resembles it stays.
  assert.deepEqual(forwarded(apply(result([NOTE]))), [NOTE]);
  assert.deepEqual(forwarded(apply(result([image(), { type: 'text', text: 'see [Image: source: x]' }]))), [image(), { type: 'text', text: 'see [Image: source: x]' }]);
  const NOT_SENT = /a block of a type this session does not send/;
  refused(() => apply(result([image('image/svg+xml')])), 403, NOT_SENT);
  refused(() => apply(result([{ type: 'image', source: { type: 'url', url: 'https://example.com/x.png' } }])), 403, NOT_SENT);
  refused(() => apply(body({ messages: [{ role: 'user', content: [image()] }] })), 403, NOT_SENT);
});

// A block type the API adds later (a new server tool's result, say) is not one the session sends, whatever its name: in a
// message, in the system prompt and inside a tool result it refuses the request, names no type, and nothing is forwarded.
test('a content block of a type the session does not send is refused in a message, the system prompt and a tool result: 403, nothing forwarded', async () => {
  const logged = [];
  let forwarded = 0;
  const proxy = await startModelProxy({ policy, model: 'claude-main', origin: 'https://provider.invalid', credential: () => 'provider-secret', hooks: { beforeRequest: async () => {}, afterRequest: async () => {} }, log: (message, detail) => logged.push({ message, ...detail }), fetch: async () => { forwarded += 1; return new Response('{}'); } }, 'session-key');
  const post = async (payload) => {
    const res = await fetch(`${proxy.url}/v1/messages?beta=true`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer session-key', 'anthropic-version': '2023-06-01' }, body: JSON.stringify(payload) });
    return { status: res.status, text: await res.text() };
  };
  const places = {
    message: (b) => body({ messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }, b] }] }),
    system: (b) => body({ system: [{ type: 'text', text: 's' }, b] }),
    'tool result': (b) => body({ messages: [{ role: 'user', content: 'go' }, { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'mcp__hands__lookup', input: {} }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'ok' }, b] }] }] }),
  };
  const answers = [];
  try {
    for (const type of ['tool_search_tool_result', 'future_server_tool_result']) {
      for (const [where, at] of Object.entries(places)) {
        const a = await post(at({ type, tool_use_id: 's', content: [] }));
        assert.equal(a.status, 403, `${type} in ${where}`);
        assert.match(a.text, /a block of a type this session does not send/, `${type} in ${where}`);
        answers.push(a);
      }
    }
  } finally {
    await proxy.close();
  }
  assert.equal(forwarded, 0, 'nothing was forwarded');
  for (const where of [JSON.stringify(answers), JSON.stringify(logged)]) assert.ok(!/tool_search_tool_result|future_server/.test(where), 'the refusal names no type');
});

test('a token count carries only its own keys, the same tools and model rules, and is not clamped', () => {
  refused(() => apply(body(), COUNT), 403, /count_tokens: a key outside/);
  const out = apply({ model: 'claude-small', messages: [{ role: 'user', content: 'hi' }], tools: [{ name: 'mcp__hands__other' }] }, COUNT);
  assert.deepEqual([out.model, out.tools, out.max_tokens], ['claude-small', [], undefined]);
  refused(() => apply({ model: 'x', messages: [] }, COUNT), 400, /model is pinned to claude-main/);
});

test("anthropic-beta: the pinned CLI's values pass; any other refuses the request", () => {
  assert.equal(policy.header('anthropic-beta', 'claude-code-20250219,interleaved-thinking-2025-05-14'), 'claude-code-20250219,interleaved-thinking-2025-05-14');
  for (const other of ['context-1m-2025-08-07', 'prompt-caching-2024-07-31', 'fine-grained-tool-streaming-2025-05-14']) refused(() => policy.header('anthropic-beta', other), 403, /not one the pinned CLI sends/);
  assert.equal(policy.header('anthropic-version', '2023-06-01'), '2023-06-01');
  refused(() => policy.header('anthropic-beta', 'claude-code-20250219, files-api-2025-04-14'), 403, /not one the pinned CLI sends/);
});

test("the beta of the request that summarises on Opus passes only where a session admits it: not on the common list, and with it neither the fallback to another model nor the credit's body key does", () => {
  const session = anthropicPolicy({ model: 'claude-main', tools: [], betas: [CLAUDE_REFUSAL_CREDIT_BETA] });
  const sent = `claude-code-20250219,${CLAUDE_REFUSAL_CREDIT_BETA}`;
  assert.equal(session.header('anthropic-beta', sent), sent);
  assert.ok(!CLAUDE_BETAS.has(CLAUDE_REFUSAL_CREDIT_BETA));
  refused(() => policy.header('anthropic-beta', sent), 403, /not one the pinned CLI sends/);
  for (const other of ['server-side-fallback-2026-06-01', 'fallback-credit-2026-07-01', 'files-api-2025-04-14']) refused(() => session.header('anthropic-beta', `${sent},${other}`), 403, /not one the pinned CLI sends/);
  const ask = { model: 'claude-main', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] };
  session.apply(structuredClone(ask), MESSAGES);
  refused(() => session.apply({ ...ask, fallback_credit_token: 't' }, MESSAGES), 403, /a key outside/);
  refused(() => session.apply({ ...ask, model: 'claude-opus-4-8' }, MESSAGES), 400, /model is pinned to claude-main/);
});

// A beta can turn on a capability on the provider's side (its files, code execution, the web, an MCP client, computer
// use, its skills, a tool search, a wider context). The body rules refuse those tools; a beta is no way around them: a
// request that carries one is refused whole, never forwarded with the value dropped, even beside the CLI's own values.
/** The `anthropic-beta` values the CLI knows: 2.1.286's beta table (and two internal markers it defines beside it), then
 *  those the pinned 2.1.355 names as well. The allowlist's, and the ones it would send on another model, sign-in or
 *  feature. */
const CLI_BETAS = ['claude-code-20250219', 'oauth-2025-04-20', 'interleaved-thinking-2025-05-14', 'context-1m-2025-08-07', 'context-management-2025-06-27', 'structured-outputs-2025-12-15', 'web-search-2025-03-05', 'advanced-tool-use-2025-11-20', 'tool-search-tool-2025-10-19', 'effort-2025-11-24', 'task-budgets-2026-03-13', 'prompt-caching-scope-2026-01-05', 'prompt-caching-evict-2026-05-12', 'cache-keepalive-2026-09-03', 'extended-cache-ttl-2025-04-11', 'fast-mode-2026-02-01', 'redact-thinking-2026-02-12', 'thinking-resumption-2026-07-17', 'thinking-token-count-2026-05-13', 'afk-mode-2026-01-31', 'advisor-tool-2026-03-01', 'cache-diagnosis-2026-04-07', 'context-hint-2026-04-09', 'mcp-servers-2025-12-04', 'files-api-2025-04-14', 'environments-2025-11-01', 'ccr-byoc-2025-07-29', 'mid-conversation-system-2026-04-07', 'per-turn-control-2026-07-01', 'timing-2026-09-09', 'mid-conversation-tool-changes-2026-07-01', 'inline-tools-2026-09-15', 'server-side-fallback-2026-06-01', 'server-side-fallback-2026-07-01', 'fallback-credit-2026-06-01', 'x-cc-internal-mid-conv-cache-promotion', 'x-cc-internal-mid-conv-cache-promotion-ok', 'auto-mode-classifier-2026-07-16', 'dangerous-tool-use-2026-09-03', 'thinking-display-updates-2026-08-18', 'thinking-binding-controls-2026-08-01', 'message-threads-2026-08-12', 'mid-conversation-system-clear-at-2026-08-21', 'message-threads-2026-12-01', 'claude-code-side-query-2026-09-29', 'request-tags-2026-08-21', 'tool-provenance-2026-10-26', 'cyber-verification-status-2026-10-26', 'dangerous-tool-use-2026-10-15', 'dangerous-tool-use-classifier-tool-calls-2026-11-23', 'evaluate-safeguards-2026-11-21'];
/** The API's betas for a tool the provider runs (code execution, the web, an MCP client, computer use, skills). */
const HOSTED_TOOL_BETAS = ['code-execution-2025-05-22', 'code-execution-2025-08-25', 'web-fetch-2025-09-10', 'mcp-client-2025-04-04', 'mcp-client-2025-11-20', 'computer-use-2025-01-24', 'computer-use-2025-11-24', 'skills-2025-10-02'];
const CAPABILITY_BETAS = [...CLI_BETAS.filter((b) => !CLAUDE_BETAS.has(b)), ...HOSTED_TOOL_BETAS];

test("the allowlist is a part of the pinned CLI's own beta table", () => {
  for (const beta of CLAUDE_BETAS) assert.ok(CLI_BETAS.includes(beta), beta);
  assert.equal(CAPABILITY_BETAS.length, CLI_BETAS.length - CLAUDE_BETAS.size + HOSTED_TOOL_BETAS.length);
});

test('a capability beta the allowlist lacks refuses the request through the proxy: 403, nothing forwarded, nothing dropped', async () => {
  const logged = [];
  const sent = [];
  const proxy = await startModelProxy({ policy, model: 'claude-main', origin: 'https://provider.invalid', credential: () => 'provider-secret', hooks: { beforeRequest: async () => {}, afterRequest: async () => {} }, log: (message, detail) => logged.push({ message, ...detail }), fetch: async (_url, init) => { sent.push(init); return new Response('{}', { headers: { 'content-type': 'application/json' } }); } }, 'session-key');
  const post = (beta) => fetch(`${proxy.url}/v1/messages?beta=true`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer session-key', 'anthropic-version': '2023-06-01', 'anthropic-beta': beta }, body: JSON.stringify(body()) });
  try {
    for (const beta of CAPABILITY_BETAS) {
      assert.equal(CLAUDE_BETAS.has(beta), false, beta);
      for (const value of [beta, `${[...CLAUDE_BETAS].join(',')},${beta}`, `${beta},claude-code-20250219`]) {
        const res = await post(value);
        await res.text();
        assert.equal(res.status, 403, value);
      }
    }
    // The probe a shared machine's service sends each new loopback listener: refused without the key, and not counted.
    assert.equal((await fetch(`${proxy.url}/`)).status, 401);
    assert.equal(sent.length, 0, 'nothing was forwarded');
    // Each request here carries the session's key: a keyless refusal is a local prober's (tool-off.test), not counted.
    assert.equal(logged.filter((l) => /refused/.test(l.message) && l.reason !== "this session's key is required").length, CAPABILITY_BETAS.length * 3);
    // The CLI's own values, all at once, still pass.
    const ok = await post([...CLAUDE_BETAS].join(','));
    await ok.text();
    assert.equal(ok.status, 200);
    assert.equal(sent.length, 1);
  } finally {
    await proxy.close();
  }
});

test("usage: a stream's message_start and last message_delta, a whole body's, and nothing for a cut stream", () => {
  const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const stream = ev('message_start', { message: { usage: { input_tokens: 120, cache_read_input_tokens: 30, cache_creation_input_tokens: 5, output_tokens: 1 } } }) + ev('content_block_delta', { delta: { type: 'text_delta', text: 'hi' } }) + ev('message_delta', { usage: { output_tokens: 7 } }) + ev('message_delta', { usage: { output_tokens: 42 } });
  assert.deepEqual(policy.usageOf(stream + ev('message_stop', {})), { input: 120, output: 42, cacheRead: 30, cacheWrite: 5 });
  assert.equal(policy.usageOf(stream), undefined, 'a stream cut before message_stop');
  // A stream the provider ended in its error event is whole: the counts it reported before it; none when it reported none.
  assert.deepEqual(policy.usageOf(stream + ev('error', { error: { type: 'overloaded_error', message: 'Overloaded' } })), { input: 120, output: 42, cacheRead: 30, cacheWrite: 5 });
  assert.equal(policy.usageOf(ev('error', { error: { type: 'overloaded_error', message: 'Overloaded' } })), undefined, 'an error as the first event');
  assert.equal(policy.usageOf(stream + 'event: error\ndata: 500 the upstream failed\n\n'), undefined, 'words, not the provider\'s event: cut');
  assert.deepEqual(policy.usageOf(JSON.stringify({ id: 'm', usage: { input_tokens: 3, output_tokens: 4 } })), { input: 3, output: 4, cacheRead: 0, cacheWrite: 0 });
});

// Recorded from the Messages API through a LiteLLM gateway (claude-sonnet-5-5, a cached system prompt): the stream wrote
// the cache and the whole body read it. Their usage nests objects (cache_creation, output_tokens_details).
const RECORDED_STREAM = readFileSync(new URL('./fixtures/messages-stream-claude-sonnet-5-5.sse', import.meta.url), 'utf8');
const RECORDED_BODY = readFileSync(new URL('./fixtures/messages-body-claude-sonnet-5-5.json', import.meta.url), 'utf8');
/** Each kind of token at its own rate, per million. */
const RATES = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
/** The content a Messages stream carries, as a stop counts it: each delta's text, thinking and tool input, UTF-8 bytes. */
const messagesContentBytes = (sse) => sse.split('\n').filter((line) => line.startsWith('data:')).map((line) => JSON.parse(line.slice(5))).reduce((sum, data) => {
  const d = data.type === 'content_block_delta' ? data.delta : undefined;
  const piece = d?.type === 'text_delta' ? d.text : d?.type === 'thinking_delta' ? d.thinking : d?.type === 'input_json_delta' ? d.partial_json : '';
  return sum + Buffer.byteLength(piece ?? '');
}, 0);
const priced = (_model, u) => (u.input * RATES.input + u.output * RATES.output + u.cacheRead * RATES.cacheRead + (u.cacheWrite ?? 0) * RATES.cacheWrite) / 1e6;

test('a recorded real answer, streamed and whole, is booked with its input, output and cache tokens and its price', async () => {
  const booked = [];
  const answer = (text, type) => async () => new Response(text, { headers: { 'content-type': type } });
  // A long stream: the proxy keeps only its head and tail, and the usage is read across them.
  const long = RECORDED_STREAM.replace('event: content_block_stop', `${'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"' + 'x'.repeat(200) + '"}}\n\n'.repeat(1)}`.repeat(1500) + 'event: content_block_stop');
  assert.ok(long.length > 3 * 64 * 1024);
  for (const [text, type] of [[RECORDED_STREAM, 'text/event-stream'], [RECORDED_BODY, 'application/json'], [long, 'text/event-stream']]) {
    const proxy = await startModelProxy({ policy, model: 'claude-main', origin: 'https://provider.invalid', credential: () => 'provider-secret', price: priced, hooks: { beforeRequest: async () => {}, afterRequest: async (u) => { booked.push(u); } }, fetch: answer(text, type) }, 'session-key');
    try {
      const res = await fetch(`${proxy.url}/v1/messages?beta=true`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer session-key', 'anthropic-version': '2023-06-01' }, body: JSON.stringify(body({ stream: type === 'text/event-stream' })) });
      assert.equal(await res.text(), text, 'the client gets the answer as it came');
    } finally {
      await proxy.close();
    }
  }
  const tokens = (u) => [u.input, u.output, u.cacheRead, u.cacheWrite];
  assert.deepEqual(booked.map(tokens), [[11, 15, 0, 3842], [11, 15, 3842, 0], [11, 15, 0, 3842]]);
  // A recorded answer carries no cost header, so the price table decides: above 0, marked estimated, no tableUsd.
  for (const u of booked) assert.ok(u.usd > 0 && u.estimated === true && u.tableUsd === undefined, JSON.stringify(u));
  assert.equal(booked[0].usd, priced('', { input: 11, output: 15, cacheRead: 0, cacheWrite: 3842 }), 'the cache write is priced at its own rate');
  assert.equal(booked[1].usd, priced('', { input: 11, output: 15, cacheRead: 3842, cacheWrite: 0 }), 'the cache read is priced at its own rate');
});

test("a stream its client stops part way is booked unknown, with the bytes it was sent, so the host counts it by what streamed; one the provider breaks off part way says no such thing", async () => {
  // The first piece of a real answer reaches the client; then the provider holds the stream open (still producing) until
  // the client leaves, or fails it (a reset part way).
  const first = RECORDED_STREAM.split('event: content_block_stop')[0];
  const streaming = (end) => async (_url, init) => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(first));
      if (end === 'break') setTimeout(() => controller.error(new Error('connection reset')), 50);
      else init.signal.addEventListener('abort', () => controller.error(init.signal.reason), { once: true });
    },
  }), { headers: { 'content-type': 'text/event-stream' } });
  const booked = [];
  for (const end of ['stop', 'break']) {
    let report;
    const done = new Promise((resolve) => (report = resolve));
    const proxy = await startModelProxy({ policy, model: 'claude-main', origin: 'https://provider.invalid', credential: () => 'provider-secret', price: priced, hooks: { beforeRequest: async () => {}, afterRequest: async (u) => { booked.push(u); report(); } }, fetch: streaming(end) }, 'session-key');
    try {
      await new Promise((resolve) => {
        const req = request(`${proxy.url}/v1/messages?beta=true`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer session-key', 'anthropic-version': '2023-06-01' } }, (res) => {
          let read = 0;
          res.on('data', (chunk) => {
            read += chunk.length;
            // The harness stops: it leaves once the first piece has come.
            if (end === 'stop' && read >= Buffer.byteLength(first)) { req.destroy(); resolve(); }
          });
          res.on('error', resolve);
          res.on('close', resolve);
        });
        req.on('error', resolve);
        req.end(JSON.stringify(body({ stream: true })));
      });
      await done;
    } finally {
      await proxy.close();
    }
  }
  // What it was sent counts as its content (the text, thinking and tool input of its deltas, UTF-8), not the wire's bytes.
  assert.deepEqual([booked[0].usd, booked[0].stoppedAfterBytes], [null, messagesContentBytes(first)], 'stopped by its client: unknown, with the content it was sent');
  assert.ok(messagesContentBytes(first) < Buffer.byteLength(first), 'the content is less than the wire bytes');
  assert.deepEqual([booked[1].usd, booked[1].stoppedAfterBytes], [null, undefined], 'broken off by the provider: unknown, at its hold as before');
});

test('usage that cannot be read stays unknown, never zero: no stop, no usage, a usage without counts, an answer that is not JSON', () => {
  const stopless = RECORDED_STREAM.split('event: message_stop')[0];
  assert.equal(policy.usageOf(stopless), undefined);
  assert.equal(policy.usageOf(RECORDED_STREAM.replace(/"usage":\{"input_tokens":11,/g, '"usage":{"in":11,').replace(/,"output_tokens":(4|15)/g, '')), undefined);
  assert.equal(policy.usageOf(JSON.stringify({ id: 'm', usage: { input_tokens: 'many', output_tokens: 4 } })), undefined);
  assert.equal(policy.usageOf('<html>gateway timeout</html>'), undefined);
  assert.equal(policy.usageOf(JSON.stringify({ id: 'm' })), undefined);
});

test('the spawn hook starts only the pinned binary, with exactly the env the harness gave, and a resume dir that holds only the transcript', () => {
  const given = { HOME: '/s/home', CLAUDE_CONFIG_DIR: '/s/config', ANTHROPIC_AUTH_TOKEN: randomUUID() };
  const ok = { command: '/pinned/claude', args: ['--x'], env: { ...given, CLAUDE_CODE_ENTRYPOINT: 'sdk-ts', CLAUDE_AGENT_SDK_VERSION: '0.3.355' }, signal: new AbortController().signal };
  const options = { executable: '/pinned/claude', env: given };
  assert.equal(spawnProblem(ok, options), undefined);
  assert.match(spawnProblem({ ...ok, command: '/usr/bin/node' }, options), /not the pinned binary/);
  assert.match(spawnProblem({ ...ok, env: { ...ok.env, ANTHROPIC_API_KEY: 'sk' } }, options), /ANTHROPIC_API_KEY is not one the harness gave/);
  assert.match(spawnProblem({ ...ok, env: { ...ok.env, ANTHROPIC_AUTH_TOKEN: 'other' } }, options), /does not have the harness's value/);
  assert.match(spawnProblem({ ...ok, env: { ...ok.env, HOME: undefined } }, options), /HOME is missing/);
  assert.match(spawnProblem({ ...ok, env: { ...ok.env, CLAUDE_CONFIG_DIR: '/nonexistent/operator-home/.claude' } }, options), /neither the session's nor/);
  // A resume dir the SDK made: only projects/** may be in it.
  const id = randomUUID();
  const outer = join(tmpdir(), `claude-resume-${id}`);
  const resume = join(outer, '.claude', `claude-resume-${id.slice(0, 8)}`);
  mkdirSync(resume, { recursive: true });
  try {
    assert.ok(isResumeDir(resume));
    for (const other of [outer, join(outer, '.claude'), join(outer, '.claude', 'claude-resume-00000000'), join(outer, 'x', '.claude', `claude-resume-${id.slice(0, 8)}`), join('/elsewhere', `claude-resume-${id}`, '.claude', `claude-resume-${id.slice(0, 8)}`)]) assert.ok(!isResumeDir(other), other);
    mkdirSync(join(resume, 'projects', 'session'), { recursive: true });
    writeFileSync(join(resume, 'projects', 'session', 'a.jsonl'), '{}\n');
    const resumed = { ...ok, env: { ...ok.env, CLAUDE_CONFIG_DIR: resume } };
    assert.equal(spawnProblem(resumed, options), undefined);
    writeFileSync(join(resume, '.credentials.json'), '{}');
    assert.match(spawnProblem(resumed, options), /beside the transcript/);
    rmSync(join(resume, '.credentials.json'));
    symlinkSync('/etc/hostname', join(resume, 'projects', 'session', 'link.jsonl'));
    assert.match(spawnProblem(resumed, options), /is a link/);
  } finally {
    rmSync(outer, { recursive: true, force: true });
  }
});

test("a child's environment is the allowlist and what the harness names: no host secret reaches the CLI", async () => {
  const host = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', TZ: 'UTC', HOME: '/nonexistent/host-home', ANTHROPIC_API_KEY: 'sk-host', CLAUDE_CODE_OAUTH_TOKEN: 'oauth', CLAUDE_CONFIG_DIR: '/nonexistent/host-home/.claude', GITHUB_TOKEN: 't' };
  assert.deepEqual(childEnv(host, { HOME: '/session/home' }), { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', TZ: 'UTC', HOME: '/session/home' });
  const handler = gatewayHandler({ routes: [], models: { model: 'claude-main' }, credential: () => 'provider-secret', target: 'https://provider.invalid' });
  const acquire = localMachine({ dir: scratch(), env: host, proxy: { hooks: { beforeRequest: async () => {}, afterRequest: async () => {} }, tools: [] } });
  const machine = await acquire({ ctx: { runId: 'r1' }, model: handler });
  try {
    assert.ok(isBrandedMachine(machine));
    assert.match(machine.modelUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
    const child = machine.start({ command: process.execPath, args: ['-e', 'process.stdout.write(JSON.stringify({ env: process.env, cwd: process.cwd() }))'], env: { HOME: machine.dirs.home, ANTHROPIC_AUTH_TOKEN: machine.modelKey } });
    let out = '';
    child.child.stdout.on('data', (d) => { out += d; });
    await child.exited;
    const seen = JSON.parse(out);
    // The allowlist, what the harness named, and the machine's own git ceiling (the session's directory): no host value.
    assert.deepEqual(Object.keys(seen.env).sort(), ['ANTHROPIC_AUTH_TOKEN', 'GIT_CEILING_DIRECTORIES', 'HOME', 'LANG', 'PATH', 'TZ']);
    assert.equal(seen.env.GIT_CEILING_DIRECTORIES, dirname(machine.root));
    assert.equal(seen.cwd, machine.root, "the CLI works in the session's own empty directory");
  } finally {
    await machine.close();
  }
});

test("the harness keeps no spend path of its own: no dollar caps, journal ledger or model-step trace (the runner alone accounts model spend, and the host's cap is the only one)", async () => {
  const gone = ['journalLedger', 'JournalLedger', 'ModelSteps', 'settleAbandonedModelSteps', 'GatewayCap', 'spendCapped', 'onCap', 'turnUsd', 'sessionUsd'];
  const exported = Object.keys(await import('../dist/host/process.js'));
  assert.deepEqual(gone.filter((name) => exported.includes(name)), [], 'none is exported by the harness\'s process layer');
  for (const file of ['src/harness.ts', 'src/host/process.ts', 'src/adapter.ts']) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.deepEqual(gone.filter((name) => new RegExp(`\\b${name}\\b`).test(source)), [], `${file} names none of them`);
  }
});

test('a refused beta is named in the log when it has the form of one, and only counted when it does not; the answer names neither', async () => {
  const logged = [];
  const proxy = await startModelProxy({ policy, model: 'claude-main', origin: 'https://provider.invalid', credential: () => 'provider-secret', hooks: { beforeRequest: async () => {}, afterRequest: async () => {} }, log: (message, detail) => logged.push({ message, ...detail }), fetch: async () => new Response('{}') }, 'session-key');
  const post = async (beta) => (await fetch(`${proxy.url}/v1/messages?beta=true`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer session-key', 'anthropic-version': '2023-06-01', 'anthropic-beta': beta }, body: JSON.stringify(body()) })).text();
  const long = `${'a'.repeat(60)}-2099-01-01`;
  const cases = [
    ['claude-code-20250219,made-up-2099-01-01', 'made-up-2099-01-01'],
    ['made-up-20990101,other-2099-01-02', 'made-up-20990101, other-2099-01-02'],
    ['sk-ant-api03-secret', '1 not named here'],
    [`made-up-2099-01-01,Some Text,${long}`, 'made-up-2099-01-01, 2 not named here'],
    [Array.from({ length: 10 }, (_, i) => `v${i}-2099-01-01`).join(','), `${Array.from({ length: 8 }, (_, i) => `v${i}-2099-01-01`).join(', ')}, 2 not named here`],
  ];
  try {
    for (const [sent, named] of cases) {
      const answer = await post(sent);
      assert.equal(logged.at(-1).unlisted, named);
      assert.doesNotMatch(answer, /2099|20990101|secret|Some Text/);
    }
    await post('');
    await (await fetch(`${proxy.url}/v1/files`, { headers: { authorization: 'Bearer session-key' } })).text();
    assert.equal('unlisted' in logged.at(-1), false, 'a refusal of another kind says nothing of it');
  } finally {
    await proxy.close();
  }
});

test("a refusal never carries the request's content: a canary in every field and header is in no answer, report or error", async () => {
  const CANARY = 'CANARY-7f3a91';
  const logged = [];
  let forwarded = 0;
  const proxy = await startModelProxy({ policy, model: 'claude-main', origin: 'https://provider.invalid', credential: () => 'provider-secret', hooks: { beforeRequest: async () => {}, afterRequest: async () => {} }, log: (message, detail) => logged.push({ message, ...detail }), fetch: async () => { forwarded += 1; return new Response('{}'); } }, 'session-key');
  const text = (extra) => body({ messages: [{ role: 'user', content: `say ${CANARY}` }], metadata: { user_id: CANARY }, stop_sequences: [CANARY], ...extra });
  const requests = [
    text({ model: `claude-${CANARY}` }),
    text({ tools: [{ type: `web_search_${CANARY}`, name: CANARY }] }),
    text({ messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: `https://${CANARY}.example/x.png` } }] }] }),
    text({ messages: [{ role: 'user', content: [{ type: 'server_tool_use', name: CANARY, id: CANARY, input: { q: CANARY } }] }] }),
    text({ mcp_servers: [{ type: 'url', url: `https://${CANARY}.example`, name: CANARY }] }),
    text({ container: CANARY }),
    text({ tool_choice: { type: 'tool', name: CANARY } }),
    text({ thinking: { type: 'enabled', budget_tokens: -1, note: CANARY } }),
  ];
  const answers = [];
  const messagesPath = '/v1/messages?beta=true';
  const post = (payload, headers = {}) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: new URL(proxy.url).port, method: 'POST', path: messagesPath, headers: { 'content-type': 'application/json', authorization: 'Bearer session-key', 'anthropic-version': '2023-06-01', ...headers } }, (res) => {
      let out = '';
      res.on('data', (c) => { out += c; });
      res.on('end', () => resolve({ status: res.statusCode, text: out, headers: res.headers }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(payload));
  });
  try {
    await (await fetch(proxy.url)).text();
    for (const payload of requests) answers.push(await post(payload));
    answers.push(await post(body(), { 'anthropic-beta': `claude-code-20250219,${CANARY}` }));
  } finally {
    await proxy.close();
  }
  assert.equal(forwarded, 0, 'every one was refused');
  for (const a of answers) assert.ok(a.status === 400 || a.status === 403, String(a.status));
  assert.equal(logged.filter((line) => line.method === 'POST' && line.path === messagesPath).length, answers.length);
  for (const where of [JSON.stringify(answers), JSON.stringify(logged)]) assert.ok(!where.includes(CANARY), where.slice(0, 300));
  for (const payload of requests) {
    try { policy.apply(payload, MESSAGES); assert.fail('not refused'); } catch (error) { assert.ok(!String(error?.message).includes(CANARY), error?.message); }
  }
});

test("a token count is free on either answer: a provider's 200 or 404 passes through, no turn is counted, and its status is said once", async () => {
  for (const status of [200, 404]) {
    const handler = gatewayHandler({ routes: [], models: { model: 'claude-main' }, credential: () => 'provider-secret', target: 'https://provider.invalid' });
    const hooks = { before: 0, after: 0 };
    const logged = [];
    const acquire = localMachine({ dir: scratch(), proxy: {
      hooks: { beforeRequest: async () => { hooks.before += 1; }, afterRequest: async () => { hooks.after += 1; } },
      tools: [],
      log: (message, detail) => logged.push({ message, ...detail }),
      fetch: async () => new Response(status === 200 ? '{"input_tokens":12}' : '{"error":{"type":"not_found_error"}}', { status }),
    } });
    const machine = await acquire({ ctx: { runId: 'r' }, model: handler });
    try {
      for (let i = 0; i < 2; i += 1) {
        const res = await fetch(`${machine.modelUrl}/v1/messages/count_tokens?beta=true`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${machine.modelKey}` }, body: JSON.stringify({ model: 'claude-main', messages: [{ role: 'user', content: 'hi' }] }) });
        assert.equal(res.status, status);
        await res.text();
      }
    } finally {
      await machine.close();
    }
    assert.deepEqual(hooks, { before: 0, after: 0 }, 'a token count is never a turn');
    // The test's own process is the caller here, not a pinned CLI: the peer check (log-only by default) says so per
    // connection, and that is all it adds.
    assert.ok(logged.filter((line) => line.event === 'model_proxy.peer').every((line) => line.verdict === 'would_refuse' && line.reason === 'pid-chain'));
    assert.deepEqual(logged.filter((line) => line.event !== 'model_proxy.peer'), [{ message: 'claude-agent: the provider answered count_tokens', status }], 'said once per session');
  }
});

test("a request that arrives once its drive has ended is refused: not asked of the host, not sent, not booked", async (t) => {
  const seen = [];
  const drive = new AbortController();
  const machine = await localMachine({ dir: scratch(), proxy: {
    hooks: { beforeRequest: async () => { seen.push('asked'); }, afterRequest: async () => { seen.push('booked'); } },
    tools: [],
    fetch: async () => { seen.push('sent'); return Response.json({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-main', content: [], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }); },
  } })({ ctx: { runId: 'r', signal: drive.signal }, model: gatewayHandler({ routes: [], models: { model: 'claude-main' }, credential: () => 'provider-secret', target: 'https://provider.invalid' }) });
  t.after(() => machine.close());
  const ask = async () => {
    const res = await fetch(`${machine.modelUrl}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${machine.modelKey}` }, body: JSON.stringify({ model: 'claude-main', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] }) });
    return { status: res.status, text: await res.text() };
  };
  assert.equal((await ask()).status, 200);
  assert.deepEqual(seen.splice(0), ['asked', 'sent', 'booked']);
  drive.abort(new Error('the turn stopped here'));
  const late = await ask();
  assert.ok(late.status >= 400 && late.status < 500 && late.status !== 429, `no status its client asks again on: ${late.status}`);
  assert.match(late.text, /refused before it was sent: the turn stopped here/);
  assert.deepEqual(seen, []);
});

test("a main-model request that would not think is said (thinking.disabled), never passed silently; the small model's background calls and token counts are exempt", () => {
  const told = [];
  const watched = anthropicPolicy({ model: 'claude-main', smallModel: 'claude-small', tools: [], onThinkingDisabled: (r) => told.push(r.model) });
  const ask = (extra, r = MESSAGES) => watched.apply(body(extra), r);
  ask({ thinking: { type: 'adaptive' } });
  ask({ thinking: { type: 'enabled', budget_tokens: 2000 }, max_tokens: 4000 });
  ask({ output_config: { effort: 'medium' } });
  ask({ model: 'claude-small' });
  watched.apply({ model: 'claude-main', messages: [{ role: 'user', content: 'hi' }] }, COUNT);
  assert.deepEqual(told, [], 'thinking, a budget or an effort, the small model, and a token count are not told');
  ask({});
  ask({ thinking: { type: 'disabled' } });
  assert.deepEqual(told, ['claude-main', 'claude-main']);
  // A callback that throws never breaks the request.
  const throwing = anthropicPolicy({ model: 'claude-main', tools: [], onThinkingDisabled: () => { throw new Error('host bug'); } });
  assert.equal(throwing.apply(body(), MESSAGES).model, 'claude-main');
});

/** A session's machine under `dir`, with `confine`; returns it and a run of one child to its exit. */
async function machineAt(t, dir, confine) {
  const handler = gatewayHandler({ routes: [], models: { model: 'claude-main' }, credential: () => 'provider-secret', target: 'https://provider.invalid' });
  const acquire = localMachine({ dir, ...(confine ? { confine } : {}), env: { PATH: process.env.PATH }, proxy: { hooks: { beforeRequest: async () => {}, afterRequest: async () => {} }, tools: [] } });
  const machine = await acquire({ ctx: { runId: 'r1' }, model: handler });
  t.after(() => machine.close());
  const run = async (command, args) => {
    const proc = machine.start({ command, args, env: {} });
    let out = '';
    proc.child.stdout.on('data', (c) => { out += c; });
    const { code } = await proc.exited;
    return { code, out };
  };
  return { machine, run };
}

// Node's start-up variables a child is given (a proxy's NODE_OPTIONS) are the child's: under the shim, a node, they are
// moved aside while it starts (watchedEnv) and handed back, so one that would stop a node starting still starts the child.
for (const how of ['shim', 'pdeathsig']) {
  test(`under the ${how} watch, a child given NODE_OPTIONS and NODE_PATH that no node could start with still starts, and gets both as given`, { skip: how === 'pdeathsig' && parentWatchHere() !== 'pdeathsig' && 'no setpriv with --pdeathsig here', timeout: 30_000 }, async (t) => {
    const acquire = localMachine({ dir: scratch(), env: { PATH: process.env.PATH }, parentWatch: how, proxy: { hooks: { beforeRequest: async () => {}, afterRequest: async () => {} }, tools: [] } });
    const machine = await acquire({ ctx: { runId: 'r1' }, model: gatewayHandler({ routes: [], models: { model: 'claude-main' }, credential: () => 'provider-secret', target: 'https://provider.invalid' }) });
    t.after(() => machine.close());
    const given = { NODE_OPTIONS: '--require=/nonexistent/agentrun-node-options.js', NODE_PATH: '/nonexistent/agentrun-node-path' };
    const proc = machine.start({ command: '/usr/bin/env', args: [], env: given });
    let out = '';
    proc.child.stdout.on('data', (c) => { out += c; });
    const { code } = await proc.exited;
    assert.equal(code, 0, `the child did not start: ${proc.stderrTail?.() ?? ''}`);
    const seen = Object.fromEntries(out.trim().split('\n').map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
    assert.deepEqual({ NODE_OPTIONS: seen.NODE_OPTIONS, NODE_PATH: seen.NODE_PATH }, given);
    assert.deepEqual(Object.keys(seen).filter((name) => name.startsWith('AGENTRUN_PARENT_WATCH_')), [], 'nothing of the watch\'s own reaches the child');
  });
}

test("a session's git never finds a repository above the session, in a parent the model could write", async (t) => {
  const parent = mkdtempSync(join(tmpdir(), 'agentrun-ceiling-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', parent]);
  const { run } = await machineAt(t, join(parent, 'sessions', 's1'));
  const found = await run('git', ['rev-parse', '--show-toplevel']);
  assert.notEqual(found.code, 0, `git found the repository ${found.out.trim()}`);
  const env = await run(process.execPath, ['-e', 'process.stdout.write(process.env.GIT_CEILING_DIRECTORIES ?? "")']);
  assert.equal(env.out, join(parent, 'sessions', 's1'));
});

test("the host's confinement wraps a child's command and arguments, never its environment, and may only add in front", async (t) => {
  const seen = [];
  const { run } = await machineAt(t, scratch(), (c) => { seen.push(c); return { command: '/usr/bin/env', args: ['--', c.command, ...c.args] }; });
  const out = await run(process.execPath, ['-e', 'process.stdout.write(JSON.stringify([process.argv.length, Object.keys(process.env).sort()]))']);
  assert.equal(out.code, 0);
  // The confinement wraps the child as the machine launches it: watched by this process (it dies with it).
  assert.deepEqual(seen, [parentWatched({ command: process.execPath, args: ['-e', 'process.stdout.write(JSON.stringify([process.argv.length, Object.keys(process.env).sort()]))'] })]);
  assert.deepEqual(JSON.parse(out.out)[1], ['GIT_CEILING_DIRECTORIES', 'PATH'], 'the environment is the machine\'s, untouched by the confinement');
  const child = { command: '/pinned/claude', args: ['--x', 'y'] };
  assert.deepEqual(confined(child, (c) => ({ command: '/usr/bin/setpriv', args: ['--no-new-privs', '--', c.command, ...c.args] })), { command: '/usr/bin/setpriv', args: ['--no-new-privs', '--', '/pinned/claude', '--x', 'y'] });
  for (const bad of [(c) => ({ command: c.command, args: c.args }), () => ({ command: '/usr/bin/env', args: [] }), (c) => ({ command: '/bin/sh', args: ['-c', 'x', '/other', ...c.args] }), (c) => ({ command: '/usr/bin/env', args: [c.command, ...c.args, '--more'] }), () => undefined]) {
    assert.throws(() => confined(child, bad), /confinement must start the child's own command/);
  }
});

test("a child is launched with the host's confinement outermost, then the parent watch, then the child: the watch is set after any switch of user", () => {
  const child = { command: '/pinned/claude', args: ['--x', 'y'] };
  const confine = (c) => ({ command: '/usr/bin/setpriv', args: ['--no-new-privs', '--', c.command, ...c.args] });
  const parentCheck = [PARENT_CHECK_SHELL, '-c', PARENT_CHECK, 'sh', String(process.pid)];
  assert.deepEqual(launchCommand(child, confine, 'pdeathsig'), { command: '/usr/bin/setpriv', args: ['--no-new-privs', '--', SETPRIV, '--pdeathsig', 'KILL', '--', ...parentCheck, '/pinned/claude', '--x', 'y'] });
  assert.deepEqual(launchCommand(child, confine, 'shim'), { command: '/usr/bin/setpriv', args: ['--no-new-privs', '--', process.execPath, PARENT_WATCH_SHIM, String(process.pid), '--', '/pinned/claude', '--x', 'y'] });
  assert.deepEqual(launchCommand(child, undefined, 'pdeathsig'), { command: SETPRIV, args: ['--pdeathsig', 'KILL', '--', ...parentCheck, '/pinned/claude', '--x', 'y'] }, 'with no confinement, still watched');
});

test('under setpriv --no-new-privs, a child of the session runs with NoNewPrivs set', { skip: !existsSync('/usr/bin/setpriv') && 'no setpriv here' }, async (t) => {
  const { run } = await machineAt(t, scratch(), (c) => ({ command: '/usr/bin/setpriv', args: ['--no-new-privs', '--', c.command, ...c.args] }));
  const out = await run(process.execPath, ['-e', 'process.stdout.write(require("fs").readFileSync("/proc/self/status", "utf8").match(/^NoNewPrivs:\\s*(\\d)/m)[1])']);
  assert.equal(out.code, 0);
  assert.equal(out.out, '1');
});

// Two runs on one host, each with its session machine. A client of run A that reads run B's address (a setting or a
// port that is not its own) still holds A's key: B's proxy refuses it by name before anything is booked or forwarded.
const MESSAGE_REPLY = JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-main', content: [{ type: 'text', text: 'hi' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 1 } });

/** The user-agent of this test's own requests: another local client's keyless knock on a new loopback listener (a
 *  shared machine's service does) is refused too, and is shown, never judged here. */
const CROSS_RUN_AGENT = 'agentrun-cross-run-test';

/** A run's session machine whose proxy's hooks and provider record what reached them. */
async function runMachine(t, runId) {
  const seen = { before: 0, after: 0, forwarded: 0, refused: [] };
  const acquire = localMachine({ dir: scratch(), proxy: {
    hooks: { beforeRequest: async () => { seen.before += 1; }, afterRequest: async () => { seen.after += 1; } },
    tools: [],
    log: (message, detail) => {
      if (!/refused/.test(message)) return;
      if (detail.userAgent === CROSS_RUN_AGENT) seen.refused.push(detail.reason);
      else t.diagnostic(`the proxy refused another client: ${JSON.stringify(detail)}`);
    },
    fetch: async () => { seen.forwarded += 1; return new Response(MESSAGE_REPLY, { status: 200, headers: { 'content-type': 'application/json' } }); },
  } });
  const machine = await acquire({ ctx: { runId, signal: new AbortController().signal }, model: gatewayHandler({ routes: [], models: { model: 'claude-main' }, credential: () => 'provider-secret', target: 'https://provider.invalid' }) });
  // Closed when the test ends, whatever happens after: a second machine that fails to start never leaves this one open.
  t.after(() => machine.close());
  return { machine, seen };
}

/** The CLI's request on `path` (its model request, or a free token count), with `key`, to the proxy at `url`. */
async function ask(url, key, path = '/v1/messages') {
  const res = await fetch(`${url}${path}?beta=true`, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': CROSS_RUN_AGENT, ...(key === null ? {} : { authorization: `Bearer ${key}` }), 'anthropic-version': '2023-06-01', 'anthropic-beta': [...CLAUDE_BETAS].join(',') }, body: JSON.stringify(path === '/v1/messages' ? body() : { model: 'claude-main', messages: [{ role: 'user', content: 'hi' }] }) });
  return { status: res.status, text: await res.text() };
}

test("run A's key at run B's proxy is refused by name: B books nothing, nothing reaches the provider, and each key still works at its own run's proxy", async (t) => {
  const a = await runMachine(t, 'run-a');
  const b = await runMachine(t, 'run-b');
  assert.notEqual(a.machine.modelKey, b.machine.modelKey, 'each run has a key of its own');
  // The model request and the free token count alike: a free route still reaches the provider, so it takes the key too.
  for (const [client, proxy] of [[a, b], [b, a]]) {
    for (const path of ['/v1/messages', '/v1/messages/count_tokens']) {
      const refused = await ask(proxy.machine.modelUrl, client.machine.modelKey, path);
      assert.equal(refused.status, 401, path);
      assert.match(refused.text, /this session's key is required/, path);
    }
  }
  // No key at all is refused the same way.
  const keyless = await ask(b.machine.modelUrl, null);
  assert.deepEqual([keyless.status, /this session's key is required/.test(keyless.text)], [401, true]);
  // The only route without the key is the local connectivity check, which answers here and reaches nothing.
  assert.equal((await fetch(`${b.machine.modelUrl}/api/hello`, { method: 'HEAD', headers: { authorization: `Bearer ${a.machine.modelKey}` } })).status, 200);
  await new Promise((resolve) => setTimeout(resolve, 50));
  for (const run of [a, b]) {
    assert.deepEqual({ before: run.seen.before, after: run.seen.after, forwarded: run.seen.forwarded }, { before: 0, after: 0, forwarded: 0 }, "the other run's requests were never booked or forwarded");
    assert.deepEqual(run.seen.refused, Array(run === b ? 3 : 2).fill("this session's key is required"), 'each refusal is said, by name');
  }
  for (const run of [a, b]) assert.equal((await ask(run.machine.modelUrl, run.machine.modelKey)).status, 200);
  await new Promise((resolve) => setTimeout(resolve, 50));
  for (const run of [a, b]) assert.deepEqual({ before: run.seen.before, forwarded: run.seen.forwarded }, { before: 1, forwarded: 1 }, "a run's own request is booked and forwarded once");
});

test("a request on the session's small model is asked about and priced as the small model", async () => {
  const asked = [];
  const rates = { 'claude-main': 15, 'claude-small': 1 };
  const proxy = await startModelProxy({ policy, model: 'claude-main', origin: 'https://provider.invalid', credential: () => 'provider-secret', price: (model, u) => (u.input + u.output) * rates[model] / 1e6, hooks: { beforeRequest: async (r) => { asked.push(r.model); }, afterRequest: async (u) => { asked.push(u.usd); } }, fetch: async () => new Response(RECORDED_STREAM, { headers: { 'content-type': 'text/event-stream' } }) }, 'session-key');
  try {
    for (const model of ['claude-small', 'claude-main']) {
      const res = await fetch(`${proxy.url}/v1/messages?beta=true`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer session-key', 'anthropic-version': '2023-06-01' }, body: JSON.stringify(body({ model, stream: true })) });
      await res.text();
    }
  } finally {
    await proxy.close();
  }
  assert.deepEqual(asked, ['claude-small', (11 + 15) * 1 / 1e6, 'claude-main', (11 + 15) * 15 / 1e6]);
});

// The request the pinned CLI's WebSearch sends, recorded behind a local server with a fake key (its ids zeroed): one user
// message and the web search server tool, on the session's model, with the CLI's own betas.
const CLI_SEARCH = JSON.parse(readFileSync(new URL('./fixtures/web-search-request-cli-2.1.355.json', import.meta.url), 'utf8'));

test("webSearch admits the web search tool exactly as the pinned CLI sends it, and nothing else hosted; off, it is refused as before", () => {
  const recorded = CLI_SEARCH.body;
  const on = anthropicPolicy({ model: recorded.model, tools: ['lookup'], builtins: ['WebSearch'], webSearch: true });
  const off = anthropicPolicy({ model: recorded.model, tools: ['lookup'] });
  const out = on.apply(structuredClone(recorded), MESSAGES);
  assert.deepEqual(out.tools, [{ type: CLAUDE_WEB_SEARCH_TOOL, name: 'web_search', max_uses: 8 }], "the CLI's tool definition, as it sent it");
  assert.equal(on.header('anthropic-beta', CLI_SEARCH.headers['anthropic-beta']), CLI_SEARCH.headers['anthropic-beta'], 'it needs no beta the allowlist lacks');
  refused(() => off.apply(structuredClone(recorded), MESSAGES), 403, /provider-hosted tool is not offered/);
  const search = recorded.tools[0];
  const withTool = (tool, extra = {}) => ({ ...recorded, tools: [tool], ...extra });
  // The domains the model may name, and a choice of the tool itself, pass.
  for (const tool of [{ ...search, allowed_domains: ['example.com'] }, { ...search, blocked_domains: ['example.com'] }]) assert.deepEqual(on.apply(withTool(tool), MESSAGES).tools, [tool]);
  assert.ok(on.apply(withTool(search, { tool_choice: { type: 'tool', name: 'web_search' } }), MESSAGES));
  refused(() => off.apply(withTool(search, { tool_choice: { type: 'tool', name: 'web_search' } }), MESSAGES), 403, /provider-hosted tool/);
  // Every other hosted tool, a later version, more searches, no limit, and any field the CLI does not send stay refused.
  const { max_uses: _uses, ...unlimited } = search;
  for (const tool of [{ type: 'web_fetch_20250910', name: 'web_fetch' }, { type: 'code_execution_20250825', name: 'code_execution' }, { type: 'web_search_20260209', name: 'web_search', max_uses: 8 }, { ...search, max_uses: 9 }, unlimited, { ...search, name: 'search' }, { ...search, allowed_callers: ['code_execution_20260120'] }, { ...search, user_location: { type: 'approximate', country: 'US' } }, { ...search, allowed_domains: 'example.com' }]) {
    refused(() => on.apply(withTool(tool), MESSAGES), 403, /provider-hosted tool is not offered/);
  }
  refused(() => on.apply(withTool(search, { tool_choice: { type: 'tool', name: 'web_fetch' } }), MESSAGES), 403, /tool_choice/);
  // No server tool's block passes either way: the CLI's WebSearch answers the model in text.
  for (const b of [{ type: 'server_tool_use', name: 'web_search', id: 's', input: {} }, { type: 'web_search_tool_result', tool_use_id: 's', content: [] }]) {
    refused(() => on.apply({ ...recorded, messages: [{ role: 'user', content: [b] }] }, MESSAGES), 403, /a block of a type this session does not send/);
  }
});

test("usage: the searches a response reports, from a stream's last message_delta or a whole body, and unknown when they are not a count", () => {
  const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const usage = (searches) => ({ input_tokens: 9, output_tokens: 4, server_tool_use: { web_search_requests: searches, web_fetch_requests: 0 } });
  const stream = (start, end) => ev('message_start', { message: { usage: { ...usage(start), output_tokens: 1 } } }) + ev('message_delta', { usage: usage(end) }) + ev('message_stop', {});
  assert.deepEqual(policy.usageOf(stream(0, 3)), { input: 9, output: 4, cacheRead: 0, cacheWrite: 0, webSearches: 3 }, 'the final count, not the start');
  assert.deepEqual(policy.usageOf(JSON.stringify({ usage: usage(3) })), { input: 9, output: 4, cacheRead: 0, cacheWrite: 0, webSearches: 3 });
  assert.deepEqual(policy.usageOf(JSON.stringify({ usage: usage(0) })), { input: 9, output: 4, cacheRead: 0, cacheWrite: 0 }, 'no searches, no field');
  for (const bad of ['3', -1, 1.5]) assert.equal(policy.usageOf(JSON.stringify({ usage: usage(bad) })), undefined, String(bad));
  const tokens = (_m, u) => (u.input + u.output) / 1e6;
  assert.equal(withWebSearches(tokens)('m', { input: 9, output: 4, cacheRead: 0, webSearches: 3 }), tokens('m', { input: 9, output: 4 }) + 3 * NATIVE_SEARCH_USD);
  assert.equal(withWebSearches(() => null)('m', { input: 9, output: 4, cacheRead: 0, webSearches: 3 }), null, 'an unknown price stays unknown');
});

test("with an allowance, a search request's input bound is its body's plus the allowance, however large the body; a request with no search is bound as before, and with no allowance a search has none", () => {
  const recorded = CLI_SEARCH.body;
  const policy = anthropicPolicy({ model: recorded.model, tools: ['lookup'], builtins: ['WebSearch'], webSearch: true, webSearchAllowance: 200_000 });
  const none = anthropicPolicy({ model: recorded.model, tools: ['lookup'], builtins: ['WebSearch'], webSearch: true });
  const big = policy.apply(structuredClone({ ...recorded, messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(300_000) }] }] }), MESSAGES);
  const sent = JSON.stringify(big);
  // The same body with a tool of the session's in place of the search: what the provider adds for a body with tools.
  const plain = { ...big, tools: [{ name: 'lookup', description: 'Look up.', input_schema: { type: 'object' } }] };
  assert.equal(inputTokensMaxOf(policy, big, sent), Buffer.byteLength(sent) + none.serverInputOverhead(plain) + 200_000, 'the body, what the provider adds, and the allowance');
  assert.ok(inputTokensMaxOf(policy, big, sent) > 500_000, 'never held at the allowance alone');
  assert.equal(policy.serverInputOverhead(plain), none.serverInputOverhead(plain), 'no search tool: unchanged');
  assert.equal(inputTokensMaxOf(none, big, sent), undefined, 'no allowance: no bound');
});

test("each web search is booked at Anthropic's rate into the session's cost, streamed and whole, and the cap refuses the next request once searches pass it; another hosted tool is still refused", async () => {
  assert.equal(NATIVE_SEARCH_USD, 10 / 1000, '$10 per 1,000 searches');
  for (const stream of [true, false]) {
    const provider = await fakeAnthropic({ reply: () => ({ search: { query: 'agentrun', results: [{ title: 'AgentRun', url: 'https://example.com/agentrun' }], text: 'found', searches: 3 } }) });
    const ends = [];
    const asked = [];
    // The runner's booking of the session, under a $0.05 cap: three searches a request, so the second takes it past.
    const store = memorySessionStore();
    const booking = await modelPortFor(await store.open('s'), { key: 's', budgetUsd: 0.05, onEvent: (e) => { if (e.type === 'request_end') ends.push(e.usage); }, beforeRequest: ({ spentUsd, budgetUsd, inputTokensMax }) => {
      asked.push(inputTokensMax);
      return spentUsd === null || spentUsd >= budgetUsd ? { refuse: 'the session is past its cap' } : undefined;
    } });
    const handler = gatewayHandler({ routes: [], models: { model: 'claude-main' }, credential: () => 'provider-secret', target: provider.url });
    const machine = await localMachine({ dir: scratch(), proxy: { hooks: booking.models, tools: [], builtins: ['WebSearch'], webSearch: true, price: priced } })({ ctx: { runId: 'r', signal: new AbortController().signal }, model: handler });
    const post = async (tools) => {
      const res = await fetch(`${machine.modelUrl}/v1/messages?beta=true`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${machine.modelKey}`, 'anthropic-version': '2023-06-01' }, body: JSON.stringify({ ...CLI_SEARCH.body, model: 'claude-main', stream, ...(tools ? { tools } : {}) }) });
      return { status: res.status, text: await res.text() };
    };
    let statuses;
    try {
      const fetchTool = await post([{ type: 'web_fetch_20250910', name: 'web_fetch' }]);
      statuses = [fetchTool.status, (await post()).status, (await post()).status, (await post()).status];
      assert.match(fetchTool.text, /provider-hosted tool is not offered/);
    } finally {
      await machine.close();
      await provider.close();
    }
    assert.deepEqual(statuses, [403, 200, 200, 400], `stream ${stream}: web fetch refused; two searches answered; the third refused at the cap`);
    assert.equal(provider.messages().length, 2, 'only the two admitted reached the provider');
    assert.deepEqual(ends.map((u) => u.webSearches), [3, 3]);
    for (const u of ends) assert.equal(u.usd, priced('', u) + 3 * NATIVE_SEARCH_USD, 'tokens at the host price, searches at $0.01 each');
    assert.equal(booking.spentUsd(), ends[0].usd + ends[1].usd);
    // The tokens alone are under the cap: the searches take the session past it.
    assert.ok(ends.reduce((sum, u) => sum + priced('', u), 0) < 0.05 && booking.spentUsd() > 0.06, String(booking.spentUsd()));
    // The pages a search reads are billed as input: a request with the tool has no input bound, never one its bytes make.
    assert.deepEqual(asked, [undefined, undefined, undefined]);
  }
});

test("a stopped Messages request's hidden thinking, as the policy reads it from the body: its budget when thinking is enabled (Claude 4-class models stream only a summary of it); its max_tokens when thinking is adaptive; none when thinking is off", () => {
  const hidden = (body) => policy.reasoningHidden?.(body);
  assert.equal(hidden({ max_tokens: 32_000, thinking: { type: 'enabled', budget_tokens: 10_000 } }), 10_000, 'enabled: its budget');
  assert.equal(hidden({ max_tokens: 32_000, thinking: { type: 'adaptive' } }), 32_000, 'adaptive: its output limit');
  assert.equal(hidden({ max_tokens: 32_000 }), 0, 'no thinking: none');
  assert.equal(hidden({ max_tokens: 32_000, thinking: { type: 'disabled' } }), 0, 'thinking disabled: none');
});

test("the lead's case: a Messages request thinking at budget_tokens 8,192, stopped after about 8,000 tokens of thinking streamed, is booked with its thinking budget, and counts what streamed and the allowance with nothing of the budget on top", async () => {
  const thinker = anthropicPolicy({ model: 'claude-main', tools: [], maxOutputTokens: 32_000 });
  // A thinking block streamed in pieces, about 8,000 bytes of thinking (each byte a token, as a stop counts them).
  const head = 'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_t","type":"message","role":"assistant","model":"claude-main","content":[],"usage":{"input_tokens":10,"output_tokens":1}}}\n\n'
    + 'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n';
  const piece = (text) => `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: text } })}\n\n`;
  const stream = head + Array.from({ length: 40 }, () => piece('Let me check the ledger against the totals. '.repeat(5))).join('');
  const streaming = async (_url, init) => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(stream));
      init.signal.addEventListener('abort', () => controller.error(init.signal.reason), { once: true });
    },
  }), { headers: { 'content-type': 'text/event-stream' } });
  let report;
  const done = new Promise((resolve) => (report = resolve));
  const proxy = await startModelProxy({ policy: thinker, model: 'claude-main', origin: 'https://provider.invalid', credential: () => 'provider-secret', price: priced, hooks: { beforeRequest: async () => {}, afterRequest: async (u) => report(u) }, fetch: streaming }, 'session-key');
  let booked;
  try {
    await new Promise((resolve) => {
      const req = request(`${proxy.url}/v1/messages?beta=true`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer session-key', 'anthropic-version': '2023-06-01' } }, (res) => {
        let read = 0;
        res.on('data', (chunk) => {
          read += chunk.length;
          // The person stops once the thinking has all reached the harness.
          if (read >= Buffer.byteLength(stream)) { req.destroy(); resolve(); }
        });
        res.on('error', resolve);
        res.on('close', resolve);
      });
      req.on('error', resolve);
      req.end(JSON.stringify(body({ stream: true, max_tokens: 32_000, thinking: { type: 'enabled', budget_tokens: 8_192 } })));
    });
    booked = await done;
  } finally {
    await proxy.close();
  }
  assert.ok(booked.stoppedAfterBytes >= 8_192, `setup: about a budget's worth streamed: ${booked.stoppedAfterBytes} bytes`);
  // The host's figure for a stop, as serve's cap counts it: 20,000 input tokens at $3 a million, and what streamed plus 1,024
  // tokens at $15 a million, within the 32,000 tokens it was sent with.
  const stoppedUsd = (tokens) => 20_000 * 3 / 1e6 + Math.min(32_000, tokens + 1_024) * 15 / 1e6;
  const hold = stoppedUsd(32_000);
  const store = memorySessionStore();
  const booking = await modelPortFor(await store.open('chat:lead'), { key: 'chat:lead', beforeRequest: () => ({ holdUsd: hold, stoppedUsd }) });
  await booking.models.beforeRequest({ model: 'claude-main' });
  await booking.models.afterRequest(booked);
  // Booked with its thinking budget, and counted at what streamed and the allowance: max(0, 8,192 - what streamed) is 0, so
  // exactly (to the nano-dollar) stoppedUsd(what streamed), with nothing of the budget on top.
  const nano = (usd) => Math.round(usd * 1e9) / 1e9;
  const thinking = 40 * Buffer.byteLength('Let me check the ledger against the totals. '.repeat(5));
  assert.deepEqual({ streamed: booked.stoppedAfterBytes, hidden: booked.stoppedHiddenTokens, reasoning: booked.stoppedReasoningBytes, counted: nano(booking.spentUsd()) }, { streamed: thinking, hidden: 8_192, reasoning: thinking, counted: nano(stoppedUsd(thinking)) }, 'its thinking, its thinking budget and the thinking it was sent booked, and nothing of the budget counted on top of thinking that streamed');
});

test("the reasoning a Messages stream shows, as the policy reads each event: a thinking delta counts its bytes; text, a tool call's JSON, a signature and every other event count none", () => {
  const event = (type, extra) => `event: ${type}\ndata: ${JSON.stringify({ type, ...extra })}`;
  const bytes = (e) => policy.reasoningBytesOf?.(e);
  assert.deepEqual(
    [
      bytes(event('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: 'Weighing é ✓' } })),
      bytes(event('content_block_delta', { index: 1, delta: { type: 'text_delta', text: 'The answer' } })),
      bytes(event('content_block_delta', { index: 2, delta: { type: 'input_json_delta', partial_json: '{"q":' } })),
      bytes(event('content_block_delta', { index: 0, delta: { type: 'signature_delta', signature: 'EqQBCgIYAhIM' } })),
      bytes(event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 9 } })),
    ],
    [Buffer.byteLength('Weighing é ✓'), 0, 0, 0, 0],
  );
});

test("a Messages request thinking at budget_tokens 8,192 whose short thinking summary came before 8,000 bytes of answer text, then stopped, counts all it was sent and nothing of the budget: its content streamed", async () => {
  // A speed no model reaches: the time it was open bounds nothing, and still none of the budget counts once content streamed.
  const thinker = anthropicPolicy({ model: 'claude-main', tools: [], maxOutputTokens: 32_000, outputTokensPerSecondMost: 1e12 });
  const summary = 'Weighing the layouts and the totals. '.repeat(8);
  const text = 'The ledger balances once the March entries move to April. '.repeat(140).slice(0, 8_000);
  const sse = (type, extra) => `event: ${type}\ndata: ${JSON.stringify({ type, ...extra })}\n\n`;
  const stream = sse('message_start', { message: { id: 'msg_t', type: 'message', role: 'assistant', model: 'claude-main', content: [], usage: { input_tokens: 10, output_tokens: 1 } } })
    + sse('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '' } })
    + sse('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: summary } })
    + sse('content_block_delta', { index: 0, delta: { type: 'signature_delta', signature: 'EqQBCgIYAhIM' } })
    + sse('content_block_stop', { index: 0 })
    + sse('content_block_start', { index: 1, content_block: { type: 'text', text: '' } })
    + Array.from({ length: 8 }, (_, i) => sse('content_block_delta', { index: 1, delta: { type: 'text_delta', text: text.slice(i * 1_000, (i + 1) * 1_000) } })).join('');
  const streaming = async (_url, init) => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(stream));
      init.signal.addEventListener('abort', () => controller.error(init.signal.reason), { once: true });
    },
  }), { headers: { 'content-type': 'text/event-stream' } });
  let report;
  const done = new Promise((resolve) => (report = resolve));
  const proxy = await startModelProxy({ policy: thinker, model: 'claude-main', origin: 'https://provider.invalid', credential: () => 'provider-secret', price: priced, hooks: { beforeRequest: async () => {}, afterRequest: async (u) => report(u) }, fetch: streaming }, 'session-key');
  let booked;
  try {
    await new Promise((resolve) => {
      const req = request(`${proxy.url}/v1/messages?beta=true`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer session-key', 'anthropic-version': '2023-06-01' } }, (res) => {
        let read = 0;
        res.on('data', (chunk) => { read += chunk.length; if (read >= Buffer.byteLength(stream)) { req.destroy(); resolve(); } });
        res.on('error', resolve);
        res.on('close', resolve);
      });
      req.on('error', resolve);
      req.end(JSON.stringify(body({ stream: true, max_tokens: 32_000, thinking: { type: 'enabled', budget_tokens: 8_192 } })));
    });
    booked = await done;
  } finally {
    await proxy.close();
  }
  const stoppedUsd = (tokens) => 20_000 * 3 / 1e6 + Math.min(32_000, tokens + 1_024) * 15 / 1e6;
  const store = memorySessionStore();
  const booking = await modelPortFor(await store.open('chat:text'), { key: 'chat:text', beforeRequest: () => ({ holdUsd: stoppedUsd(32_000), stoppedUsd }) });
  await booking.models.beforeRequest({ model: 'claude-main' });
  await booking.models.afterRequest(booked);
  const nano = (usd) => Math.round(usd * 1e9) / 1e9;
  assert.deepEqual(
    { streamed: booked.stoppedAfterBytes, hidden: booked.stoppedHiddenTokens, reasoning: booked.stoppedReasoningBytes, counted: nano(booking.spentUsd()) },
    { streamed: Buffer.byteLength(summary) + Buffer.byteLength(text), hidden: Buffer.byteLength(summary), reasoning: Buffer.byteLength(summary), counted: nano(stoppedUsd(Buffer.byteLength(summary) + Buffer.byteLength(text))) },
    'the summary and the text it sent count, and nothing of the budget',
  );
});

/** A Claude request with adaptive thinking (its budget its whole output, 128,000 tokens), whose provider has sent
 *  message_start and nothing more when its client goes `ms` in (a person's Esc): what the proxy tells the host, and how it
 *  ended. */
async function escAfter(model, ms, rate, session = { model }) {
  const thinker = anthropicPolicy({ ...session, tools: [], maxOutputTokens: 128_000, ...(rate === undefined ? {} : { outputTokensPerSecondMost: rate }) });
  const start = `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_e', type: 'message', role: 'assistant', model, content: [], usage: { input_tokens: 2_000, output_tokens: 1 } } })}\n\n`;
  const streaming = async (_url, init) => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(start));
      init.signal.addEventListener('abort', () => controller.error(init.signal.reason), { once: true });
    },
  }), { headers: { 'content-type': 'text/event-stream' } });
  let report;
  const done = new Promise((resolve) => (report = resolve));
  const proxy = await startModelProxy({ policy: thinker, model, origin: 'https://provider.invalid', credential: () => 'provider-secret', price: priced, hooks: { beforeRequest: async () => {}, afterRequest: async (usage, _ticket, ended) => report({ usage, ended }) }, fetch: streaming }, 'session-key');
  try {
    await new Promise((resolve) => {
      const req = request(`${proxy.url}/v1/messages?beta=true`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer session-key', 'anthropic-version': '2023-06-01' } }, (res) => {
        res.once('data', () => setTimeout(() => { req.destroy(); resolve(); }, ms));
        res.on('error', resolve);
      });
      req.on('error', resolve);
      req.end(JSON.stringify(body({ model, stream: true, max_tokens: 128_000, thinking: { type: 'adaptive' } })));
    });
    return await done;
  } finally {
    await proxy.close();
  }
}

// What a $2 cap holds for it: 2,000 input tokens at $5 a million and its 128,000 output tokens at $15.5 a million, $1.994.
const escStoppedUsd = (tokens) => 2_000 * 5 / 1e6 + Math.min(128_000, tokens) * 15.5 / 1e6;

test("a Claude request a person stops 1.5 s in, its adaptive thinking never streamed, counts the thinking a Claude model can stream in 1.5 s (1,000 tokens a second at most), not its whole budget: cents of a $2 cap, not $1.99", { timeout: 30_000 }, async () => {
  const { usage, ended } = await escAfter('claude-opus-5-5', 1_500);
  const hold = escStoppedUsd(128_000);
  assert.ok(hold > 1.99 && hold < 2, `setup: the hold is nearly all of a $2 cap: ${hold}`);
  assert.equal(ended.end, 'stopped');
  // At least what 1.5 s allow, at most what they and the stop's own few milliseconds allow: never the budget.
  assert.ok(ended.streamedTokens >= 1_500 && ended.streamedTokens <= 2_500, `the unseen thinking counted at the rate for the time it was open: ${JSON.stringify(ended)}`);
  const store = memorySessionStore();
  const booking = await modelPortFor(await store.open('chat:esc'), { key: 'chat:esc', beforeRequest: () => ({ holdUsd: hold, stoppedUsd: escStoppedUsd }) });
  await booking.models.beforeRequest({ model: 'claude-opus-5-5' });
  await booking.models.afterRequest(usage, undefined, ended);
  assert.ok(booking.spentUsd() < 0.05, `booked at cents: $${booking.spentUsd()} of its $${hold} hold`);
  assert.ok(booking.spentUsd() >= escStoppedUsd(1_500), `never below what 1.5 s of thinking can cost: $${booking.spentUsd()}`);
});

/** That a stop `ms` in counted the unseen thinking the proxy's own speed for any model allows in that time
 *  (OUTPUT_TOKENS_PER_SECOND_MOST), with room for a loaded machine's few seconds: never the whole budget. */
const atProxySpeed = (ended, ms) => {
  assert.equal(ended.end, 'stopped');
  assert.ok(ended.streamedTokens >= (OUTPUT_TOKENS_PER_SECOND_MOST * ms) / 1000 && ended.streamedTokens <= (OUTPUT_TOKENS_PER_SECOND_MOST * (ms + 3_000)) / 1000, `at most ${OUTPUT_TOKENS_PER_SECOND_MOST} a second for the time it was open, never the 128,000 budget: ${JSON.stringify(ended)}`);
};

test("a stopped request of a model that is not Claude's, on the same policy, counts the unseen thinking the proxy's speed for any model allows (3,000 a second), never its whole budget", { timeout: 30_000 }, async () => {
  assert.equal(OUTPUT_TOKENS_PER_SECOND_MOST, 3_000);
  const { ended } = await escAfter('kimi-k3', 1_500);
  atProxySpeed(ended, 1_500);
});

test("a stopped request on a Claude session's small model that is not Claude's counts at the proxy's speed: the speed is read from each request's model", { timeout: 30_000 }, async () => {
  const { ended } = await escAfter('kimi-k3', 1_500, undefined, { model: 'claude-opus-5-5', smallModel: 'kimi-k3' });
  atProxySpeed(ended, 1_500);
});

test("a Claude policy told no speed of its own (outputTokensPerSecondMost null) counts a stopped request at the proxy's speed for any model", { timeout: 30_000 }, async () => {
  const { ended } = await escAfter('claude-opus-5-5', 1_500, null);
  atProxySpeed(ended, 1_500);
});

test("a Claude answer that comes whole as JSON with no usage says nothing of what it streamed (its content is not counted from JSON): booked at its hold, never priced by time", { timeout: 30_000 }, async () => {
  const model = 'claude-opus-5-5';
  const thinker = anthropicPolicy({ model, tools: [], maxOutputTokens: 128_000 });
  // A gateway's whole JSON answer, 6,000 tokens' worth of text, its usage left out.
  const whole = JSON.stringify({ id: 'msg_j', type: 'message', role: 'assistant', model, content: [{ type: 'text', text: 'The ledger balances. '.repeat(1_200) }], stop_reason: 'end_turn' });
  const answering = async () => new Response(whole, { headers: { 'content-type': 'application/json' } });
  let report;
  const done = new Promise((resolve) => (report = resolve));
  const proxy = await startModelProxy({ policy: thinker, model, origin: 'https://provider.invalid', credential: () => 'provider-secret', price: priced, hooks: { beforeRequest: async () => {}, afterRequest: async (usage, _ticket, ended) => report({ usage, ended }) }, fetch: answering }, 'session-key');
  try {
    await new Promise((resolve) => {
      const req = request(`${proxy.url}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer session-key', 'anthropic-version': '2023-06-01' } }, (res) => { res.resume(); res.on('end', resolve); res.on('error', resolve); });
      req.on('error', resolve);
      req.end(JSON.stringify(body({ model, max_tokens: 32_000 })));
    });
    const { ended } = await done;
    assert.equal(ended.end, 'answered');
    assert.equal(ended.usd, null, `its cost unknown: ${JSON.stringify(ended)}`);
    assert.equal(ended.streamedTokens, undefined, `nothing said of what it streamed, so it books at its hold: ${JSON.stringify(ended)}`);
  } finally {
    await proxy.close();
  }
});

test("the content a Messages stream shows, as the policy reads each event: text, thinking and a tool call's JSON count their delta's bytes; a signature and every other event count none", () => {
  const event = (type, extra) => `event: ${type}\ndata: ${JSON.stringify({ type, ...extra })}`;
  const bytes = (e) => policy.contentBytesOf?.(e);
  assert.deepEqual(
    [
      bytes(event('content_block_delta', { index: 1, delta: { type: 'text_delta', text: 'The answer é' } })),
      bytes(event('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: 'Weighing' } })),
      bytes(event('content_block_delta', { index: 2, delta: { type: 'input_json_delta', partial_json: '{"q":' } })),
      bytes(event('content_block_delta', { index: 0, delta: { type: 'signature_delta', signature: 'EqQBCgIYAhIM' } })),
      bytes(event('message_start', { message: { id: 'msg_1', content: [], usage: { input_tokens: 10, output_tokens: 1 } } })),
      bytes(event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 9 } })),
    ],
    [Buffer.byteLength('The answer é'), 8, 5, 0, 0, 0],
  );
});

/** The #1592 walk on claude-agent, as the provider streams it: a message_start (the message's id, model and usage), a
 *  content block's start and a ping, then answer text a few characters a delta in the Messages API's own framing, then
 *  the person's stop. The cap holds the request at what is left (5,000 tokens of output here), counts the stop at what it
 *  streamed plus 1,024 tokens, and refuses the next request unless 1,024 tokens fit. */
async function claudeWalk({ perMillion, cap, chars }) {
  const writer = anthropicPolicy({ model: 'claude-main', tools: [], maxOutputTokens: 32_000 });
  const text = 'The quarterly figures reconcile once the deferred revenue moves into the period it was earned in. '.repeat(14).slice(0, chars);
  const sse = (type, extra) => `event: ${type}\ndata: ${JSON.stringify({ type, ...extra })}\n\n`;
  const stream = sse('message_start', { message: { id: 'msg_01XFDUDYJgAACzvnptvVoYEL', type: 'message', role: 'assistant', model: 'claude-main', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 2_120, cache_creation_input_tokens: 0, cache_read_input_tokens: 18_204, output_tokens: 1, service_tier: 'standard' } } })
    + sse('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
    + sse('ping', {})
    + Array.from({ length: Math.ceil(text.length / 3) }, (_, i) => sse('content_block_delta', { index: 0, delta: { type: 'text_delta', text: text.slice(i * 3, i * 3 + 3) } })).join('');
  const streaming = async (_url, init) => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(stream));
      init.signal.addEventListener('abort', () => controller.error(init.signal.reason), { once: true });
    },
  }), { headers: { 'content-type': 'text/event-stream' } });
  let report;
  const done = new Promise((resolve) => (report = resolve));
  const proxy = await startModelProxy({ policy: writer, model: 'claude-main', origin: 'https://provider.invalid', credential: () => 'provider-secret', price: priced, hooks: { beforeRequest: async () => {}, afterRequest: async (u) => report(u) }, fetch: streaming }, 'session-key');
  let booked;
  try {
    await new Promise((resolve) => {
      const req = request(`${proxy.url}/v1/messages?beta=true`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer session-key', 'anthropic-version': '2023-06-01' } }, (res) => {
        let read = 0;
        res.on('data', (chunk) => { read += chunk.length; if (read >= Buffer.byteLength(stream)) { req.destroy(); resolve(); } });
        res.on('error', resolve);
        res.on('close', resolve);
      });
      req.on('error', resolve);
      req.end(JSON.stringify(body({ stream: true, max_tokens: 5_000 })));
    });
    booked = await done;
  } finally {
    await proxy.close();
  }
  const price = (tokens) => tokens * perMillion / 1e6;
  const stoppedUsd = (tokens) => price(Math.min(5_000, tokens + 1_024));
  const store = memorySessionStore();
  const booking = await modelPortFor(await store.open('chat:walk'), { key: 'chat:walk', beforeRequest: (r) => (r.spentUsd === null || r.spentUsd + price(1_024) > cap ? { refuse: 'spend_cap_reached' } : { holdUsd: cap - r.spentUsd, stoppedUsd }) });
  await booking.models.beforeRequest({ model: 'claude-main' });
  await booking.models.afterRequest(booked);
  const nano = (usd) => Math.round(usd * 1e9) / 1e9;
  const goOn = await booking.models.beforeRequest({ model: 'claude-main' }).then(() => 'admitted', (error) => `refused: ${error?.message ?? error}`);
  return { wire: Buffer.byteLength(stream), text: Buffer.byteLength(text), seen: { streamed: booked.stoppedAfterBytes, counted: nano(booking.spentUsd()), goOn }, want: { streamed: Buffer.byteLength(text), counted: nano(stoppedUsd(Buffer.byteLength(text))), goOn: 'admitted' } };
}

test("the #1592 walk on claude-agent: a request at $100 a million output tokens under a $0.50 cap, stopped after 1,146 characters of answer text in the Messages API's own framing, counts that text and the allowance, not its whole hold, and the next request ('Go on.') is admitted", async () => {
  const run = await claudeWalk({ perMillion: 100, cap: 0.5, chars: 1_146 });
  assert.ok(run.wire > 20 * run.text, `setup: the wire is the provider's framing, ${run.wire} bytes for ${run.text} of text`);
  assert.deepEqual(run.seen, run.want, 'the text it showed and the allowance, $0.217 of the $0.50 cap, and "Go on." goes');
});

test("the #1592 walk on claude-agent at a catalog price: $15 a million output tokens under a $0.075 cap, stopped after 1,170 characters, counts that text and the allowance, far below its hold, and 'Go on.' is admitted", async () => {
  const run = await claudeWalk({ perMillion: 15, cap: 0.075, chars: 1_170 });
  assert.deepEqual(run.seen, run.want, 'the text and the allowance, about $0.033 of the $0.075 cap, and "Go on." goes');
});
