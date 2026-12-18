// A stop after the first chunk of a Responses answer behind a LiteLLM gateway, which keeps no record of the stop: the
// stream gives its input only at its end, so the stop once booked its whole input bound. It is now booked at the input
// the provider counts, asked at the gateway's Responses count (`/v1/responses/input_tokens`) as the request leaves.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { startModelProxy } from '@parcha/agentrun-kernel/host';
import { codexPolicy, responsesStoppedCounter } from '../dist/host/policy.js';

const MODEL = 'gpt-6.3-astra';
const KEY = 'session-key';
const COUNTED = 8_064;

/** A LiteLLM-like gateway: its count answers `answer` (the provider's count by default); its Responses answer sends its
 *  headers with its call id and one chunk, then nothing until the proxy aborts (a stream still at work). */
const gateway = (seen, answer = { object: 'response.input_tokens', input_tokens: COUNTED, litellm_count_source: 'provider' }) => async (url, init) => {
  if (String(url).endsWith('/v1/responses/input_tokens')) {
    seen.counts.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  seen.sent += 1;
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_1', status: 'in_progress' } })}\n\n`));
      init.signal.addEventListener('abort', () => controller.error(init.signal.reason), { once: true });
    },
  }), { headers: { 'content-type': 'text/event-stream', 'x-litellm-call-id': 'call-1' } });
};

async function stopAfterFirstChunk(t, answer) {
  const seen = { counts: [], sent: 0 };
  const said = [];
  let report;
  const done = new Promise((resolve) => (report = resolve));
  const p = await startModelProxy({ policy: codexPolicy({ model: MODEL, tools: [] }), model: MODEL, origin: 'https://gateway.invalid', gateway: 'litellm', credential: () => 'gateway-key', price: () => 0.001, log: (line) => said.push(line), hooks: { beforeRequest: async () => {}, afterRequest: async (usage, _ticket, ended) => report({ usage, ended }) }, fetch: gateway(seen, answer) }, KEY);
  t.after(() => p.close());
  await new Promise((resolve) => {
    const req = request(`${p.url}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, (res) => {
      res.once('data', () => { setTimeout(() => { req.destroy(); resolve(); }, 50); });
      res.on('error', resolve);
    });
    req.on('error', resolve);
    req.end(JSON.stringify({ model: MODEL, stream: true, input: [{ role: 'user', content: [{ type: 'input_text', text: 'Summarize the ledger.' }] }] }));
  });
  const { ended } = await done;
  return { ended, seen, said };
}

test('a stopped Responses request behind LiteLLM books the input its provider counts, asked as it left', { timeout: 20_000 }, async (t) => {
  const { ended, seen, said } = await stopAfterFirstChunk(t);
  assert.equal(ended.end, 'stopped');
  assert.equal(ended.seenOnly, true);
  assert.deepEqual(ended.input, { input: COUNTED, cacheRead: 0 });
  assert.equal(seen.counts.length, 1);
  assert.equal(seen.counts[0].url, 'https://gateway.invalid/v1/responses/input_tokens');
  assert.equal(seen.counts[0].body.model, MODEL);
  assert.ok(Array.isArray(seen.counts[0].body.input));
  assert.ok(said.some((line) => line.includes('counted by its provider through the gateway')));
});

test("the gateway's own estimate is no count: the stop keeps its bound", { timeout: 20_000 }, async (t) => {
  const { ended } = await stopAfterFirstChunk(t, { object: 'response.input_tokens', input_tokens: 10, litellm_count_source: 'local_estimate' });
  assert.equal(ended.end, 'stopped');
  assert.equal(ended.input, undefined);
});

test('the Responses counter: its path, its body, and only a provider count', () => {
  assert.equal(responsesStoppedCounter.path('/v1/responses'), '/v1/responses/input_tokens');
  assert.equal(responsesStoppedCounter.path('/openai/v1/responses'), '/openai/v1/responses/input_tokens');
  assert.equal(responsesStoppedCounter.path('/v1/chat/completions'), '/v1/responses/input_tokens');
  assert.equal(responsesStoppedCounter.path('/v1/embeddings'), undefined);
  assert.deepEqual(responsesStoppedCounter.body({ model: MODEL, input: 'hi', tools: [{ type: 'function', name: 'f' }], stream: true, reasoning: { effort: 'high' } }), { model: MODEL, input: 'hi', tools: [{ type: 'function', name: 'f' }] });
  assert.deepEqual(responsesStoppedCounter.body({ model: 'particle-1', messages: [{ role: 'user', content: 'hi' }] }), { model: 'particle-1', input: [{ role: 'user', content: 'hi' }] });
  assert.equal(responsesStoppedCounter.tokensOf({ input_tokens: 42, litellm_count_source: 'provider' }), 42);
  assert.equal(responsesStoppedCounter.tokensOf({ input_tokens: 42, litellm_count_source: 'local_estimate' }), undefined);
  assert.equal(responsesStoppedCounter.tokensOf({ input_tokens: 42 }), undefined);
});

test("a ChatGPT plan's route is held at $0 and asks no count", () => {
  assert.equal(codexPolicy({ model: MODEL, tools: [], plan: true }).countStoppedInput, undefined);
  assert.equal(codexPolicy({ model: MODEL, tools: [] }).countStoppedInput, responsesStoppedCounter);
});
