// The two figures of a stopped request. The cap keeps its upper bound (`bookedUsd`: the content that streamed counted one
// token a byte). Beside it, `stoppedCostUsd` counts that content as estimated tokens: what a usage line's `stopped_usd`
// is made of, and nothing else.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { bookRequest, modelPortFor, ratedRecords } from '@parcha/agentrun-kernel';
import { capRule } from '@parcha/agentrun-kernel/kernel/cap';
import { estimatedTokens, responsesContentBytes, responsesContentTokens, responsesReasoningBytes, o200kTokens, startModelProxy } from '@parcha/agentrun-kernel/host';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';

const KEY = 'session-key-for-tests';
const OPUS = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 };
const READ = { input: 1_200, cacheRead: 100_000 };
const INPUT_USD = (READ.input * OPUS.input + READ.cacheRead * OPUS.cacheRead) / 1e6;
const judged = (extra = {}) => capRule.judge({ kind: 'model', id: 'r1', model: { id: 'm', api: 'anthropic-messages', price: OPUS, outputCeiling: 128_000 }, inputTokens: 101_200, outputAsked: 32_000, ...extra }, { capUsd: 50, spentUsd: 0, heldUsd: 0 });
const nano = (usd) => Math.round(usd * 1e9) / 1e9;

const delta = (type, text) => `data: ${JSON.stringify({ type, delta: text })}\n\n`;
const TEXT = 'response.output_text.delta';
const THINKING = 'response.reasoning_summary_text.delta';
const ARGS = 'response.function_call_arguments.delta';
const policy = {
  id: 'test',
  routes: [{ method: 'POST', path: '/v1/test' }],
  keyOf: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
  authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
  apply: (body) => ({ ...body, model: 'session-model' }),
  usageOf: () => undefined,
  contentBytesOf: responsesContentBytes,
  contentTokensOf: responsesContentTokens,
  reasoningBytesOf: responsesReasoningBytes,
  inputReadOf: () => READ,
};

/** How the proxy says a request ended whose client left once it had `stream`. */
async function stopped(t, stream, extra = {}) {
  let report;
  const done = new Promise((resolve) => (report = resolve));
  const p = await startModelProxy({ policy: { ...policy, ...extra }, model: 'session-model', origin: 'https://provider.invalid', credential: () => 'provider-secret', price: () => 0.001, log: () => {}, hooks: { beforeRequest: async () => {}, afterRequest: async (usage, _ticket, ended) => report({ usage, ended }) }, fetch: async (_url, init) => new Response(new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode(stream)); init.signal.addEventListener('abort', () => c.error(new Error('aborted')), { once: true }); },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } }) }, KEY);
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

/** One request admitted and ended as `ended` says, through the runner's booking: its record. */
async function bookedTurn(admission, usage, ended) {
  const store = memorySessionStore();
  const session = await store.open('chat:s');
  const port = async () => modelPortFor(await store.open('chat:s'), { key: 'chat:s', beforeRequest: () => admission });
  const booking = await modelPortFor(session, { key: 'chat:s', beforeRequest: () => admission });
  await booking.models.beforeRequest({ model: 'session-model' });
  await booking.models.afterRequest(usage, undefined, ended);
  const records = await (await store.open('chat:s')).read();
  return { turn: records.find((r) => r.kind === 'runner.turn').data, records, spentUsd: booking.spentUsd(), reopened: (await port()).spentUsd() };
}
const admitted = (j) => ({ holdUsd: j.heldUsd, stoppedUsd: j.stoppedUsd });

const SENTENCE = 'The ledger balances once the March entries move to April. ';
const ANSWER = SENTENCE.repeat(40);
const PROSE = 'To make a simple lentil soup, first chop an onion and a carrot into small pieces and cook them in olive oil until they are soft. Then add the washed red lentils, pour in hot water or stock, and bring it to a boil. Turn the heat down and let it cook for about twenty minutes, stirring now and then so that nothing sticks to the bottom of the pot.';

test('tokens are estimated by a character: 1/8 for a space, 1/4 for others of 1 or 2 bytes, 5/8 or 5/16 for 3, 2 for 4', () => {
  assert.equal(estimatedTokens('abcd'), 1);
  assert.equal(estimatedTokens('дом!'), 1);
  assert.equal(estimatedTokens('    '), 0.5);
  assert.equal(estimatedTokens('中文かな한글。！'), 8 * 0.625);
  assert.equal(estimatedTokens('कखगघ'), 4 * 0.3125);
  assert.equal(estimatedTokens('😀😀'), 4);
  assert.equal(estimatedTokens(''), 0);
});

test('a stop mid-answer: the cap keeps its byte bound to the digit, and the cost counts the written tokens', async (t) => {
  const j = judged();
  const { usage, ended } = await stopped(t, delta(TEXT, SENTENCE).repeat(40));
  const bytes = Buffer.byteLength(ANSWER);
  const tokens = Math.ceil(estimatedTokens(ANSWER));
  assert.deepEqual([ended.streamedTokens, ended.writtenTokens], [bytes, tokens], 'rounded up once, not per event');
  const { turn, spentUsd, reopened } = await bookedTurn(admitted(j), usage, ended);
  // The cap's: 1,200 new and 100,000 cached input, 2,320 bytes and the 1,024 allowance at the output rate. The cost has
  // no allowance.
  assert.equal(nano(turn.bookedUsd), 0.1396);
  assert.equal(nano(turn.stoppedCostUsd), nano(INPUT_USD + tokens * OPUS.output / 1e6));
  assert.ok(turn.stoppedCostUsd < turn.bookedUsd && turn.bookedUsd <= j.heldUsd);
  assert.equal(nano(spentUsd), 0.1396, "the cap's spend");
  assert.equal(nano(reopened), 0.1396, "a new process on the same records has the same room: it takes the cap's figure");
});

test('on every route the stop costs no more than the same answer finished', async () => {
  const j = judged();
  // The answer finished, its output as o200k counts it.
  const finished = INPUT_USD + (await o200kTokens(PROSE)) * OPUS.output / 1e6;
  for (const route of [{ seenOnly: true }, {}]) {
    const ended = { end: 'stopped', streamedTokens: Buffer.byteLength(PROSE), writtenTokens: Math.ceil(estimatedTokens(PROSE)), input: READ, ...route };
    const { stoppedCostUsd } = bookRequest(ended, { hold: j.heldUsd, stoppedPrice: j.stoppedUsd });
    assert.ok(stoppedCostUsd <= finished + 1e-12, `${stoppedCostUsd} against ${finished}`);
    assert.ok(stoppedCostUsd > INPUT_USD);
  }
});

test('stopped before any word: the cost is the input alone, the cap keeps its allowance', async (t) => {
  const { ended } = await stopped(t, delta('response.created', ''));
  const j = judged();
  const booked = bookRequest(ended, { hold: j.heldUsd, stoppedPrice: j.stoppedUsd });
  assert.equal(nano(booked.stoppedCostUsd), nano(INPUT_USD));
  assert.equal(nano(booked.usd), nano(INPUT_USD + 1_024 * OPUS.output / 1e6));
});

test('reasoning alone, tool arguments alone, Russian and Chinese: counted as tokens, never nothing', async (t) => {
  const j = judged();
  for (const [type, text] of [[THINKING, SENTENCE], [ARGS, '{"path":"/workspace/ledger.csv"}'], [TEXT, 'Баланс сходится после переноса. '], [TEXT, '把三月的分录移到四月以后账就平了。']]) {
    const { ended } = await stopped(t, delta(type, text));
    assert.deepEqual([ended.streamedTokens, ended.writtenTokens], [Buffer.byteLength(text), Math.ceil(estimatedTokens(text))], text);
    const seen = bookRequest({ ...ended, seenOnly: true }, { hold: j.heldUsd, stoppedPrice: j.stoppedUsd });
    assert.ok(seen.stoppedCostUsd > INPUT_USD && seen.stoppedCostUsd < seen.usd, text);
  }
});

test('where the policy reads no content, 4 bytes as sent are one token; a byte reader alone gives no cost figure', async (t) => {
  const stream = delta(TEXT, SENTENCE);
  const { ended } = await stopped(t, stream, { contentBytesOf: undefined, contentTokensOf: undefined });
  assert.equal(ended.writtenTokens, Math.ceil(ended.streamedTokens / 4));
  const { ended: bytesOnly } = await stopped(t, stream, { contentTokensOf: undefined });
  assert.ok(!('writtenTokens' in bytesOnly));
});

test('never above the figure it is beside, at or under the hold; none on a free model; 0 on a plan', async () => {
  const j = judged();
  const ended = { end: 'stopped', streamedTokens: 4_000_000, writtenTokens: 1_000_000 };
  const full = bookRequest(ended, { hold: j.heldUsd, stoppedPrice: j.stoppedUsd });
  assert.deepEqual(full, { usd: j.heldUsd, rule: 'stopped', atMost: true, stoppedCostUsd: j.heldUsd });
  assert.deepEqual(bookRequest(ended, { hold: j.heldUsd, stoppedPrice: j.stoppedUsd, free: true }), { usd: 0, rule: 'stopped' });
  const plan = bookRequest(ended, { hold: 0, stoppedPrice: () => 0 });
  assert.deepEqual([plan.usd, plan.stoppedCostUsd], [0, 0]);
});

test("a run with rates reads both figures at the provider's rate", async () => {
  const j = judged();
  const { records } = await bookedTurn(admitted(j), { usd: null, input: 0, output: 0, cacheRead: 0, stoppedAfterBytes: 4_000 }, { end: 'stopped', streamedTokens: 4_000, writtenTokens: 1_000, input: READ });
  const before = records.find((r) => r.kind === 'runner.turn').data;
  const after = ratedRecords(records, () => 2).find((r) => r.kind === 'runner.turn').data;
  assert.deepEqual([after.bookedUsd, after.stoppedCostUsd], [before.bookedUsd * 2, before.stoppedCostUsd * 2]);
});
