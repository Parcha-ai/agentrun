// A model that is not Claude's, translated onto Messages by a LiteLLM gateway, starts its stream with no input
// (`message_start` at 0 input tokens): a stop after its first chunk, which the gateway keeps no record of, once booked
// its whole input bound. It is now booked at the input the provider counts, asked at the gateway's Messages count
// (`/v1/messages/count_tokens`) as the request leaves. A Claude model states its input at the start and asks no count.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { startModelProxy } from '@parcha/agentrun-kernel/host';
import { anthropicPolicy, messagesStoppedCounter } from '../dist/host/policy.js';

const KEY = 'session-key';
const COUNTED = 31_402;
const sse = (type, extra) => `event: ${type}\ndata: ${JSON.stringify({ type, ...extra })}\n\n`;

const gateway = (seen, model, input) => async (url, init) => {
  if (String(url).includes('/v1/messages/count_tokens')) {
    seen.counts.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ input_tokens: COUNTED, litellm_count_source: 'provider' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  const first = sse('message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model, content: [], usage: { input_tokens: input, output_tokens: 0 } } })
    + sse('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
    + sse('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'The ledger balances.' } });
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(first));
      init.signal.addEventListener('abort', () => controller.error(init.signal.reason), { once: true });
    },
  }), { headers: { 'content-type': 'text/event-stream', 'x-litellm-call-id': 'call-1' } });
};

async function stopAfterFirstChunk(t, model, input) {
  const seen = { counts: [] };
  let report;
  const done = new Promise((resolve) => (report = resolve));
  const p = await startModelProxy({ policy: anthropicPolicy({ model, tools: [], maxOutputTokens: 32_000 }), model, origin: 'https://gateway.invalid', gateway: 'litellm', credential: () => 'gateway-key', price: () => 0.001, log: () => {}, hooks: { beforeRequest: async () => {}, afterRequest: async (usage, _ticket, ended) => report({ usage, ended }) }, fetch: gateway(seen, model, input) }, KEY);
  t.after(() => p.close());
  await new Promise((resolve) => {
    const req = request(`${p.url}/v1/messages?beta=true`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}`, 'anthropic-version': '2023-06-01' } }, (res) => {
      res.once('data', () => { setTimeout(() => { req.destroy(); resolve(); }, 50); });
      res.on('error', resolve);
    });
    req.on('error', resolve);
    req.end(JSON.stringify({ model, max_tokens: 32_000, stream: true, system: 'You keep ledgers.', messages: [{ role: 'user', content: 'Explain the ledger.' }] }));
  });
  const { ended } = await done;
  return { ended, seen };
}

test("a stopped GPT request translated onto Messages behind LiteLLM books the input its provider counts", { timeout: 20_000 }, async (t) => {
  const { ended, seen } = await stopAfterFirstChunk(t, 'gpt-6.3-astra', 0);
  assert.equal(ended.end, 'stopped');
  assert.equal(ended.seenOnly, true);
  assert.deepEqual(ended.input, { input: COUNTED, cacheRead: 0 });
  assert.equal(seen.counts.length, 1);
  assert.equal(seen.counts[0].url, 'https://gateway.invalid/v1/messages/count_tokens');
  assert.deepEqual(seen.counts[0].body, { model: 'gpt-6.3-astra', messages: [{ role: 'user', content: 'Explain the ledger.' }], system: 'You keep ledgers.' });
});

test('a stopped Claude request reads its input from message_start and asks no count', { timeout: 20_000 }, async (t) => {
  const { ended, seen } = await stopAfterFirstChunk(t, 'claude-opus-5-5', 1_234);
  assert.equal(ended.end, 'stopped');
  assert.equal(ended.input?.input, 1_234);
  assert.equal(seen.counts.length, 0);
});

test('the Messages counter: its path, its body, only a provider count, and only for a model that is not Claude', () => {
  assert.equal(messagesStoppedCounter.path('/v1/messages'), '/v1/messages/count_tokens');
  assert.equal(messagesStoppedCounter.path('/anthropic/v1/messages'), '/anthropic/v1/messages/count_tokens');
  assert.equal(messagesStoppedCounter.path('/v1/messages/count_tokens'), undefined);
  assert.equal(messagesStoppedCounter.tokensOf({ input_tokens: 7, litellm_count_source: 'provider' }), 7);
  assert.equal(messagesStoppedCounter.tokensOf({ input_tokens: 7, litellm_count_source: 'token_count_model' }), undefined);
  assert.equal(anthropicPolicy({ model: 'anthropic/claude-sonnet-5-5', tools: [] }).countStoppedInput, undefined);
  assert.equal(anthropicPolicy({ model: 'gpt-6.3-astra', tools: [] }).countStoppedInput, messagesStoppedCounter);
});
