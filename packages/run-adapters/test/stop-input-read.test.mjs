// A stop priced by the input its answer reported. A request a person stops part way (an Esc) is booked at what streamed,
// with its input. That input was the request's whole input bound, every token uncached at the dearer of the input and
// cache-write rates: in a long session with its context cached, an Esc cost about what the whole context costs uncached
// ($0.50 and up on Claude Opus at 100,000 tokens). When the answer reported its input at its start (Anthropic's
// message_start, Gemini's usageMetadata, or a host's route that writes its own start), the stop now prices that input as
// the provider bills it: its cache reads at the cache-read rate. With none reported, the bound, as before.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import * as kernel from '@parcha/agentrun-kernel';
import { capRule } from '@parcha/agentrun-kernel/kernel/cap';
import { startModelProxy } from '@parcha/agentrun-kernel/host';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';

const { bookRequest, modelPortFor } = kernel;
const KEY = 'session-key-for-tests';
// Claude Opus 5.5's list price, in dollars a million tokens.
const OPUS = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 };
// A long session: 100,000 tokens of its context read from the cache, 1,200 new.
const CACHED = 100_000;
const FRESH = 1_200;
const judged = (extra = {}) => capRule.judge({ kind: 'model', id: 'r1', model: { id: 'anthropic/claude-opus-5.5', api: 'anthropic-messages', price: OPUS, outputCeiling: 128_000 }, inputTokens: CACHED + FRESH, outputAsked: 32_000, ...extra }, { capUsd: 50, spentUsd: 0, heldUsd: 0 });
const nano = (usd) => Math.round(usd * 1e9) / 1e9;

test("a stop whose answer reported a 100,000-token cached context is priced at the cache-read rate: cents, not the $0.63 its whole input bound costs uncached", () => {
  const { stoppedUsd, heldUsd } = judged();
  const streamed = 400;
  const read = { input: FRESH, cacheRead: CACHED, cacheWrite: 0 };
  const counted = streamed + 1_024;
  const want = (FRESH * OPUS.input + CACHED * OPUS.cacheRead + counted * OPUS.output) / 1e6;
  assert.equal(nano(stoppedUsd(streamed, read)), nano(want), 'its input as billed, and what streamed with the allowance at the output rate');
  assert.ok(stoppedUsd(streamed, read) < 0.1, `cents: $${stoppedUsd(streamed, read)}`);
  // None reported: its whole input bound uncached at the dearer rate, as before.
  const bound = ((CACHED + FRESH) * OPUS.cacheWrite + counted * OPUS.output) / 1e6;
  assert.equal(nano(stoppedUsd(streamed)), nano(bound));
  assert.ok(bound > 0.6, `setup: the bound is what an Esc cost in a long session: $${bound}`);
  // Never past its hold, whatever was reported.
  assert.equal(stoppedUsd(streamed, { input: 5_000_000, cacheRead: 0, cacheWrite: 0 }), heldUsd);
});

test("a stop's reported input pays its cache writes at the cache-write rate, its tier read from its whole input, its fee and its run's rate", () => {
  const read = { input: 200, cacheRead: 0, cacheWrite: 50_000 };
  const { stoppedUsd } = judged({ feeUsd: 0.01, rate: 2 });
  const want = ((200 * OPUS.input + 50_000 * OPUS.cacheWrite + 1_024 * OPUS.output) / 1e6 + 0.01) * 2;
  assert.equal(nano(stoppedUsd(0, read)), nano(want));
  const tiered = { ...OPUS, tiers: [{ inputTokensAbove: 60_000, input: 10, output: 37.5, cacheRead: 1, cacheWrite: 12.5 }] };
  const { stoppedUsd: tieredUsd } = capRule.judge({ kind: 'model', id: 'r2', model: { id: 'm', api: 'anthropic-messages', price: tiered, outputCeiling: 128_000 }, inputTokens: CACHED + FRESH, outputAsked: 32_000 }, { capUsd: 50, spentUsd: 0, heldUsd: 0 });
  assert.equal(nano(tieredUsd(0, { input: FRESH, cacheRead: CACHED, cacheWrite: 0 })), nano((FRESH * 10 + CACHED * 1 + 1_024 * 37.5) / 1e6), 'the tier its whole input passes');
});

test("a stop is booked by the input it carries, and an input that is not whole counts (NaN, below 0, every count 0) prices nothing: the bound", () => {
  const { stoppedUsd, heldUsd } = judged();
  const read = { input: FRESH, cacheRead: CACHED, cacheWrite: 0 };
  assert.equal(nano(bookRequest({ end: 'stopped', streamedTokens: 400, input: read }, { hold: heldUsd, stoppedPrice: stoppedUsd }).usd), nano(stoppedUsd(400, read)));
  for (const junk of [{ input: Number.NaN, cacheRead: CACHED }, { input: -1, cacheRead: CACHED }, { input: 0, cacheRead: 0, cacheWrite: 0 }, { input: 1.5, cacheRead: 0 }, null, 'tokens']) {
    assert.equal(typeof kernel.inputReadOf, 'function', 'the kernel says how it reads an input');
    assert.equal(kernel.inputReadOf(junk), undefined, JSON.stringify(junk));
    assert.equal(nano(bookRequest({ end: 'stopped', streamedTokens: 400, input: junk }, { hold: heldUsd, stoppedPrice: stoppedUsd }).usd), nano(stoppedUsd(400)), `the bound: ${JSON.stringify(junk)}`);
  }
});

/** A policy that reads its content and the input its answer's start reported (`"start":{"in":N,"read":M}`). */
const policy = {
  id: 'test',
  routes: [{ method: 'POST', path: '/v1/test' }],
  keyOf: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
  authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
  apply: (body) => ({ ...body, model: 'session-model' }),
  usageOf: () => undefined,
  contentBytesOf: (event) => { const m = /"text":"([^"]*)"/.exec(event); return m ? Buffer.byteLength(m[1]) : 0; },
  inputReadOf: (text) => { const m = /"start":\{"in":(\d+),"read":(\d+)\}/.exec(text); return m ? { input: Number(m[1]), cacheRead: Number(m[2]) } : undefined; },
};

/** A request whose client leaves once it has `stream`, the provider holding it open: how the proxy says it ended. The
 *  route (`fetch`) is told `init` as the proxy gives it, and `onInit` sees it. */
async function stopped(t, stream, onInit = () => {}) {
  let report;
  const done = new Promise((resolve) => (report = resolve));
  const p = await startModelProxy({ policy, model: 'session-model', origin: 'https://provider.invalid', credential: () => 'provider-secret', price: () => 0.001, log: () => {}, hooks: { beforeRequest: async () => {}, afterRequest: async (usage, _ticket, ended) => report({ usage, ended }) }, fetch: async (_url, init) => {
    onInit(init);
    return new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode(stream)); init.signal.addEventListener('abort', () => c.error(new Error('aborted')), { once: true }); },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  } }, KEY);
  t.after(() => p.close());
  const { hostname, port } = new URL(p.url);
  await new Promise((resolve) => {
    const req = request({ host: hostname, port, method: 'POST', path: '/v1/test', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, (res) => {
      let read = 0;
      res.on('data', (chunk) => { read += chunk.length; if (read >= Buffer.byteLength(stream)) { req.destroy(); resolve(); } });
      res.on('error', resolve);
      res.on('close', resolve);
    });
    req.on('error', resolve);
    req.end('{}');
  });
  return done;
}

test("a stopped answer whose start reported its input says it with the stop (the policy's inputReadOf), and one that reported none says none", async (t) => {
  const text = 'The ledger balances.';
  const { ended } = await stopped(t, `data: {"start":{"in":${FRESH},"read":${CACHED}}}\n\ndata: {"text":"${text}"}\n\n`);
  assert.deepEqual(ended, { end: 'stopped', streamedTokens: Buffer.byteLength(text), input: { input: FRESH, cacheRead: CACHED } });
  const { ended: none } = await stopped(t, `data: {"text":"${text}"}\n\n`);
  assert.deepEqual(none, { end: 'stopped', streamedTokens: Buffer.byteLength(text) });
});

test("a host's route that writes its own start tells the input its provider reported (init.inputRead), which the stop says over the policy's reading of the route's start", async (t) => {
  const text = 'The ledger balances.';
  // The route's own start says 0 of each; its provider's came after, and the route told it.
  const { ended } = await stopped(t, `data: {"start":{"in":0,"read":0}}\n\ndata: {"text":"${text}"}\n\n`, (init) => {
    assert.equal(typeof init.inputRead, 'function', 'the route is given inputRead');
    init.inputRead({ input: FRESH, cacheRead: CACHED, cacheWrite: 300 });
  });
  assert.deepEqual(ended, { end: 'stopped', streamedTokens: Buffer.byteLength(text), input: { input: FRESH, cacheRead: CACHED, cacheWrite: 300 } });
});

test("a stopped answer in a long cached session, booked through the runner: cents at the cache-read rate, not its whole context uncached", async (t) => {
  const { stoppedUsd, heldUsd } = judged();
  const store = memorySessionStore();
  const booking = await modelPortFor(await store.open('chat:s'), { key: 'chat:s', beforeRequest: () => ({ holdUsd: heldUsd, stoppedUsd }) });
  await booking.models.beforeRequest({ model: 'session-model' });
  const text = 'The ledger balances once the March entries move to April. '.repeat(6);
  const { usage, ended } = await stopped(t, `data: {"start":{"in":${FRESH},"read":${CACHED}}}\n\ndata: {"text":"${text}"}\n\n`);
  await booking.models.afterRequest(usage, undefined, ended);
  const want = stoppedUsd(Buffer.byteLength(text), { input: FRESH, cacheRead: CACHED });
  assert.equal(nano(booking.spentUsd()), nano(want));
  assert.ok(booking.spentUsd() < 0.1, `cents, not $${stoppedUsd(Buffer.byteLength(text))}: $${booking.spentUsd()}`);
});
