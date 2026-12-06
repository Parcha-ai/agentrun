// A person's Esc in a Claude pane once the answer is streaming: the stop is booked at what streamed (its content and the
// stop's allowance, with its input), never at the time it was open times the fastest speed a Claude model streams. The
// figures are a dogfood run's: the model thought, wrote two lines, and the person pressed Esc 12 s after the request
// left, booked at $0.548 where the whole 2.7k-token answer after it cost $0.058.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { modelPortFor } from '@parcha/agentrun-kernel';
import { startModelProxy } from '@parcha/agentrun-kernel/host';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { anthropicPolicy } from '@parcha/agentrun-harness-claude';

const MODEL = 'anthropic/claude-opus-5.5';
const sse = (type, extra) => `event: ${type}\ndata: ${JSON.stringify({ type, ...extra })}\n\n`;

/** A Claude answer streamed up to `stream`, its client gone `atMs` after the request left (the proxy's clock, moved on
 *  by the test): what the proxy tells the host, and how it ended. */
async function escAt(stream, atMs) {
  const policy = anthropicPolicy({ model: MODEL, tools: [], maxOutputTokens: 32_000 });
  let now = 1_000_000;
  const streaming = async (_url, init) => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(stream));
      init.signal.addEventListener('abort', () => controller.error(init.signal.reason), { once: true });
    },
  }), { headers: { 'content-type': 'text/event-stream' } });
  let report;
  const done = new Promise((resolve) => (report = resolve));
  const proxy = await startModelProxy({ policy, model: MODEL, origin: 'https://provider.invalid', credential: () => 'provider-secret', price: () => 0.001, now: () => now, log: () => {}, hooks: { beforeRequest: async () => {}, afterRequest: async (usage, _ticket, ended) => report({ usage, ended }) }, fetch: streaming }, 'session-key');
  try {
    await new Promise((resolve) => {
      const req = request(`${proxy.url}/v1/messages?beta=true`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer session-key', 'anthropic-version': '2023-06-01' } }, (res) => {
        let read = 0;
        res.on('data', (chunk) => {
          read += chunk.length;
          if (read >= Buffer.byteLength(stream)) { now += atMs; req.destroy(); resolve(); }
        });
        res.on('error', resolve);
        res.on('close', resolve);
      });
      req.on('error', resolve);
      req.end(JSON.stringify({ model: MODEL, max_tokens: 32_000, stream: true, thinking: { type: 'adaptive' }, messages: [{ role: 'user', content: 'Explain the ledger.' }] }));
    });
    return await done;
  } finally {
    await proxy.close();
  }
}

// Claude Opus 5.5 at $5 a million input tokens and $25 a million output tokens, its 82 input tokens, and the stop's
// 1,024-token allowance, within the 32,000 it was sent with (the kernel's stoppedPrice, as serve's cap gives it).
const stoppedUsd = (tokens) => 82 * 5 / 1e6 + Math.min(32_000, tokens + 1_024) * 25 / 1e6;
const nano = (usd) => Math.round(usd * 1e9) / 1e9;

async function booked(usage, ended) {
  const store = memorySessionStore();
  const booking = await modelPortFor(await store.open('chat:esc'), { key: 'chat:esc', beforeRequest: () => ({ holdUsd: stoppedUsd(32_000), stoppedUsd }) });
  await booking.models.beforeRequest({ model: MODEL });
  await booking.models.afterRequest(usage, undefined, ended);
  return booking.spentUsd();
}

test("Esc 12 s into a Claude answer, after its thinking and two streamed lines (71 tokens), books what streamed: cents, not 12 s at a Claude model's fastest speed", { timeout: 30_000 }, async () => {
  const thought = 'The user wants the ledger explained. Start with the March entries, then the April move. '.repeat(3);
  const lines = ['The ledger balances once the March entries move to April.\n', 'Here is each entry, in the order it was posted, with what it moved and why it moved there.\n'];
  // The translated route sends a thinking block whole at its end, then the text as it streams.
  const stream = sse('message_start', { message: { id: 'msg_e', type: 'message', role: 'assistant', model: MODEL, content: [], usage: { input_tokens: 0, output_tokens: 0 } } })
    + sse('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } })
    + sse('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: thought } })
    + sse('content_block_stop', { index: 0 })
    + sse('content_block_start', { index: 1, content_block: { type: 'text', text: '' } })
    + lines.map((text) => sse('content_block_delta', { index: 1, delta: { type: 'text_delta', text } })).join('');
  const { usage, ended } = await escAt(stream, 12_000);
  const content = Buffer.byteLength(thought) + lines.reduce((sum, text) => sum + Buffer.byteLength(text), 0);
  assert.equal(ended.end, 'stopped', JSON.stringify(ended));
  assert.equal(usage.stoppedAfterBytes, content, `what streamed is its content: ${JSON.stringify(usage)}`);
  assert.equal(ended.streamedTokens, content, `what streamed, and nothing of 12 s at 1,000 tokens a second: ${JSON.stringify(ended)}`);
  const usd = await booked(usage, ended);
  assert.equal(nano(usd), nano(stoppedUsd(content)), `booked at what streamed: $${usd}`);
  assert.ok(usd < 0.05, `cents, not the $0.548 the dogfood run booked: $${usd}`);
});

test("Esc 12 s into a Claude request whose thinking never streamed (no content seen) still counts its unseen thinking at most a Claude model's speed for the time it was open", { timeout: 30_000 }, async () => {
  const stream = sse('message_start', { message: { id: 'msg_t', type: 'message', role: 'assistant', model: MODEL, content: [], usage: { input_tokens: 0, output_tokens: 0 } } })
    + sse('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } });
  const { usage, ended } = await escAt(stream, 12_000);
  assert.equal(ended.end, 'stopped', JSON.stringify(ended));
  assert.equal(usage.stoppedAfterBytes, 0);
  // 12 s, and the millisecond the clock rounds off, at 1,000 a second: the bound, as before.
  assert.equal(ended.streamedTokens, 12_001, JSON.stringify(ended));
});
