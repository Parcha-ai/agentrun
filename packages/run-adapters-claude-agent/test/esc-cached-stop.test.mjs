// An Esc in a long Claude session: its context (100,000 tokens) read from the cache, the answer a few deltas in. The stop
// is priced by the input the answer's message_start reported, its cache reads at the cache-read rate, never by the whole
// input bound uncached ($0.63 at Claude Opus 5.5's cache-write rate, the dearest an input token bills at).
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { modelPortFor } from '@parcha/agentrun-kernel';
import { capRule } from '@parcha/agentrun-kernel/kernel/cap';
import { startModelProxy } from '@parcha/agentrun-kernel/host';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { anthropicPolicy } from '@parcha/agentrun-harness-claude';

const MODEL = 'anthropic/claude-opus-5.5';
const OPUS = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 };
const CACHED = 100_000;
const FRESH = 1_200;
const sse = (type, extra) => `event: ${type}\ndata: ${JSON.stringify({ type, ...extra })}\n\n`;
const nano = (usd) => Math.round(usd * 1e9) / 1e9;

async function escAfter(stream) {
  const policy = anthropicPolicy({ model: MODEL, tools: [], maxOutputTokens: 32_000 });
  const streaming = async (_url, init) => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(stream));
      init.signal.addEventListener('abort', () => controller.error(init.signal.reason), { once: true });
    },
  }), { headers: { 'content-type': 'text/event-stream' } });
  let report;
  const done = new Promise((resolve) => (report = resolve));
  const proxy = await startModelProxy({ policy, model: MODEL, origin: 'https://provider.invalid', credential: () => 'provider-secret', price: () => 0.001, log: () => {}, hooks: { beforeRequest: async () => {}, afterRequest: async (usage, _ticket, ended) => report({ usage, ended }) }, fetch: streaming }, 'session-key');
  try {
    await new Promise((resolve) => {
      const req = request(`${proxy.url}/v1/messages?beta=true`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer session-key', 'anthropic-version': '2023-06-01' } }, (res) => {
        let read = 0;
        res.on('data', (chunk) => { read += chunk.length; if (read >= Buffer.byteLength(stream)) { req.destroy(); resolve(); } });
        res.on('error', resolve);
        res.on('close', resolve);
      });
      req.on('error', resolve);
      req.end(JSON.stringify({ model: MODEL, max_tokens: 32_000, stream: true, messages: [{ role: 'user', content: 'Go on.' }] }));
    });
    return await done;
  } finally {
    await proxy.close();
  }
}

test("Esc a few deltas into a Claude answer with 100,000 tokens of context read from the cache is booked near the cache-read price: cents, not $0.50 and up", { timeout: 30_000 }, async () => {
  const lines = ['The ledger balances once the March entries move to April.\n', 'Here is each entry, in the order it was posted.\n', 'First, the rent.\n'];
  const stream = sse('message_start', { message: { id: 'msg_c', type: 'message', role: 'assistant', model: MODEL, content: [], usage: { input_tokens: FRESH, cache_read_input_tokens: CACHED, cache_creation_input_tokens: 0, output_tokens: 1 } } })
    + sse('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
    + lines.map((text) => sse('content_block_delta', { index: 0, delta: { type: 'text_delta', text } })).join('');
  const { usage, ended } = await escAfter(stream);
  const content = lines.reduce((sum, text) => sum + Buffer.byteLength(text), 0);
  assert.deepEqual(ended, { end: 'stopped', streamedTokens: content, writtenTokens: 29, input: { input: FRESH, cacheRead: CACHED, cacheWrite: 0 } });
  // What the cap holds and counts for it: its 101,200-token input bound, at most 32,000 tokens out.
  const { heldUsd, stoppedUsd } = capRule.judge({ kind: 'model', id: 'r1', model: { id: MODEL, api: 'anthropic-messages', price: OPUS, outputCeiling: 128_000 }, inputTokens: FRESH + CACHED, outputAsked: 32_000 }, { capUsd: 50, spentUsd: 0, heldUsd: 0 });
  const store = memorySessionStore();
  const booking = await modelPortFor(await store.open('chat:esc'), { key: 'chat:esc', beforeRequest: () => ({ holdUsd: heldUsd, stoppedUsd }) });
  await booking.models.beforeRequest({ model: MODEL });
  await booking.models.afterRequest(usage, undefined, ended);
  const want = (FRESH * OPUS.input + CACHED * OPUS.cacheRead + (content + 1_024) * OPUS.output) / 1e6;
  assert.equal(nano(booking.spentUsd()), nano(want), `its input as billed and what streamed: $${booking.spentUsd()}`);
  assert.ok(booking.spentUsd() < 0.1, `cents: $${booking.spentUsd()}`);
  assert.ok(stoppedUsd(content) > 0.5, `setup: priced by its whole input bound uncached, the same stop is $${stoppedUsd(content)}`);
});

test("a translation's own message_start, its usage 0, reports no input: the stop says none, and is priced by its bound", { timeout: 30_000 }, async () => {
  const stream = sse('message_start', { message: { id: 'msg_z', type: 'message', role: 'assistant', model: MODEL, content: [], usage: { input_tokens: 0, output_tokens: 0 } } })
    + sse('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
    + sse('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'The ledger.' } });
  const { ended } = await escAfter(stream);
  assert.deepEqual(ended, { end: 'stopped', streamedTokens: Buffer.byteLength('The ledger.'), writtenTokens: 3 });
});

test("the input a message_start reports, read by the Anthropic policy: a cache count that is not a count makes the reading none, never 0", async () => {
  const { anthropicInputRead } = await import('../dist/host/policy.js');
  const start = (usage) => sse('message_start', { message: { id: 'msg_u', type: 'message', role: 'assistant', model: MODEL, content: [], usage } });
  assert.deepEqual(anthropicInputRead(start({ input_tokens: FRESH, cache_read_input_tokens: CACHED, cache_creation_input_tokens: 300, output_tokens: 1 })), { input: FRESH, cacheRead: CACHED, cacheWrite: 300 });
  assert.deepEqual(anthropicInputRead(start({ input_tokens: FRESH, output_tokens: 1 })), { input: FRESH, cacheRead: 0, cacheWrite: 0 }, 'no cache fields: none cached');
  assert.deepEqual(anthropicInputRead(start({ input_tokens: FRESH, cache_read_input_tokens: null, output_tokens: 1 })), { input: FRESH, cacheRead: 0, cacheWrite: 0 }, 'null: none cached');
  for (const bad of [1.5, -1, '100000', Number.MAX_SAFE_INTEGER + 2]) {
    assert.equal(anthropicInputRead(start({ input_tokens: FRESH, cache_read_input_tokens: bad, output_tokens: 1 })), undefined, `cache read ${JSON.stringify(bad)}`);
    assert.equal(anthropicInputRead(start({ input_tokens: FRESH, cache_creation_input_tokens: bad, output_tokens: 1 })), undefined, `cache write ${JSON.stringify(bad)}`);
  }
  assert.equal(anthropicInputRead(start({ input_tokens: 0, output_tokens: 0 })), undefined, "a translation's own start: none");
});
