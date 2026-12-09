// Codex's own live web search, model by model, on the pinned binary. With `web_search = "live"`, Codex offers it in one
// of three ways (as of 0.174, whose catalog runs gpt-6.1-terra and gpt-6.2-* in code mode too):
// - a model its catalog does not list (gpt-6.3-terra, gpt-7-sol, a gateway's own id): `{ type, external_web_access }`;
// - a classic model its catalog lists (gpt-5.5): the same with `search_content_types: ["text", "image"]`;
// - a model its catalog runs in code mode (gpt-6.1-sol, gpt-6.1-terra, gpt-6.2-sol, gpt-6-luna, gpt-5.6-*): no web
//   search at all.
// The session's proxy passed only the first, so a gpt-5.5 run with Codex's search failed every request with a 403, and a
// code-mode run had no search though its plane said native. Now the proxy passes the second too, and the facts say the
// third has no search of Codex's own (webSearchOff), so the host never picks it there.
//
// The unit test needs no binary. The others run the pinned Codex through the adapter with a scripted provider behind the
// session's proxy. No network. Without the binary they skip; with AGENTRUN_CODEX_REQUIRE_BINARY=1 (CI) they fail.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createHarnessRunner } from '@parcha/agentrun-kernel';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { CODE_MODE_CATALOG, codexAdapter } from '@parcha/agentrun-harness-codex';
import { facts } from '@parcha/agentrun-harness-codex/facts';
import { findCodex } from '../dist/binary.js';
import { verifyCodexBinary } from '../dist/verify.js';

const binary = verifyCodexBinary(findCodex());
const problem = binary instanceof Error ? binary.message : undefined;
const skip = problem && process.env.AGENTRUN_CODEX_REQUIRE_BINARY !== '1' ? problem : false;
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-search-models-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));

const usage = { input_tokens: 100, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, output_tokens: 10, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 110 };
const sse = (n, items, searches) => [
  { type: 'response.created', response: { id: `resp_${n}`, object: 'response', status: 'in_progress' } },
  ...items.flatMap((item, i) => [{ type: 'response.output_item.added', output_index: i, item: { ...item, status: 'in_progress' } }, { type: 'response.output_item.done', output_index: i, item }]),
  { type: 'response.completed', response: { id: `resp_${n}`, object: 'response', status: 'completed', output: items, usage, tool_usage: { web_search: { num_requests: searches } } } },
].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
const SAY = { type: 'message', role: 'assistant', id: 'msg_1', status: 'completed', content: [{ type: 'output_text', text: 'done', annotations: [] }] };
const searchOf = (body) => JSON.stringify(body).includes('"web_search"') ? (body.tools ?? []).find((t) => t.type === 'web_search') ?? 'elsewhere' : undefined;

test("the facts say which models Codex offers its own search on: none it runs in code mode", () => {
  for (const model of ['gpt-6.1-sol', 'openai/gpt-6-luna', 'gpt-5.6-terra', 'gpt-6-astra', 'gpt-6.1-terra', 'openai/gpt-6.2-sol', 'gpt-6.2-astra']) {
    assert.match(facts.webSearchOff?.(model) ?? '', /code mode/, model);
  }
  for (const model of ['gpt-5.5', 'openai/gpt-5.5', 'gpt-6.3-terra', 'openai/gpt-7-sol', 'classic-test']) {
    assert.equal(facts.webSearchOff?.(model), undefined, model);
  }
});

/** The web search tool the pinned Codex's first request offers on `model` with its search live, as the provider got it
 *  (undefined: none; 'elsewhere': named somewhere but not in `tools`); and how the turn ended. */
async function offered(model) {
  const seen = [];
  const fetch = async (_url, init) => {
    seen.push(JSON.parse(init.body));
    return new Response(sse(seen.length, [SAY], 0), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const codex = codexAdapter({ model, webSearch: 'live', provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' }, sessionsDir: mkdtempSync(join(ROOT, 'sessions-')), fetch });
  const store = memorySessionStore();
  const session = await codex.open({ key: 'step:s', label: 's', system: [], tools: [], context: 'fresh' }, { writer: await store.open('step:s'), models: { beforeRequest: async () => ({ turn: 0 }), afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: () => {}, permission: async () => 'allow' });
  try {
    await session.send('Search the web.');
    const end = await session.turnEnd();
    return { end, tool: seen.length ? searchOf(seen[0]) : undefined };
  } finally {
    await session.close();
  }
}

test("on the pinned binary, the facts refuse Codex's search exactly where Codex offers none, and every model it offers it on gets its turn through the proxy", { skip, timeout: 300_000 }, async () => {
  const ids = [...Object.keys(CODE_MODE_CATALOG), 'gpt-6.3-terra', 'openai/gpt-6.3-terra', 'gpt-7-sol', 'openai/gpt-6.1-terra', 'openai/gpt-6.1-sol', 'openai/gpt-5.5'];
  const seen = [];
  for (let at = 0; at < ids.length; at += 5) seen.push(...(await Promise.all(ids.slice(at, at + 5).map(async (model) => [model, await offered(model)]))));
  for (const [model, { end, tool }] of seen) {
    assert.equal(end.status, 'completed', `${model}: ${JSON.stringify(end)}`);
    assert.notEqual(tool, 'elsewhere', `${model}: a search the proxy would not see`);
    assert.equal(facts.webSearchOff(model) === undefined, tool !== undefined, `${model}: the facts say ${facts.webSearchOff(model) ?? 'search'}, Codex offered ${JSON.stringify(tool)}`);
  }
  const shapes = Object.fromEntries(seen.filter(([, { tool }]) => tool).map(([model, { tool }]) => [model, tool]));
  assert.deepEqual(shapes['gpt-5.5'], { type: 'web_search', external_web_access: true, search_content_types: ['text', 'image'] }, 'a classic catalog model');
  assert.deepEqual(shapes['gpt-6.3-terra'], { type: 'web_search', external_web_access: true }, 'a model the catalog lacks');
});

test('gpt-5.5 searches through the proxy: the run completes past a web_search_call, and the search is booked', { skip, timeout: 120_000 }, async () => {
  const seen = [];
  const SEARCH = { type: 'web_search_call', id: 'ws_1', status: 'completed', action: { type: 'search', query: 'capital of France' } };
  const SUBMIT = { type: 'function_call', name: 'submit', arguments: JSON.stringify({ value: { answer: 'Paris' } }), call_id: 'call_submit' };
  const fetch = async (_url, init) => {
    seen.push(JSON.parse(init.body));
    const first = seen.length === 1;
    return new Response(sse(seen.length, first ? [SEARCH, SUBMIT] : [SAY], first ? 1 : 0), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const events = [];
  const codex = codexAdapter({ model: 'gpt-5.5', webSearch: 'live', provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' }, sessionsDir: mkdtempSync(join(ROOT, 'sessions-')), fetch, price: (_model, u) => (u.input * 2 + u.output * 8) / 1e6 });
  const runNode = createHarnessRunner(codex, { store: memorySessionStore(), timeoutMs: 90_000, onEvent: (e) => events.push(e) });
  const output = await runNode({ kind: 'agent', label: 'search', system: ['Answer.'], user: 'What is the capital of France?', schema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] }, tools: [] });
  assert.deepEqual(output, { answer: 'Paris' });
  assert.deepEqual(seen[0].tools.find((t) => t.type === 'web_search'), { type: 'web_search', external_web_access: true, search_content_types: ['text', 'image'] }, 'forwarded as Codex sent it');
  const booked = events.filter((e) => e.type === 'request_end').map((e) => e.usage);
  assert.deepEqual(booked.map((u) => u.webSearches), [1, 0]);
  const tokens = (100 * 2 + 10 * 8) / 1e6;
  assert.ok(Math.abs(booked[0].usd - (tokens + 0.01)) < 1e-12, JSON.stringify(booked));
});
