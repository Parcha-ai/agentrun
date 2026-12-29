// A stop whose answer reported no input, priced with the share of it its provider was expected to read from its cache.
// Such a stop once booked its whole input bound uncached, or the count its gateway gave of it, uncached too: a stop
// seconds after a turn that left 31,000 tokens of its context in the cache cost that context at the dearer rate. Its
// proxy now says what its provider was expected to read from the cache as it left (ModelRequest.inputTokensCached,
// within CACHE_WARM_MS of the turn before it): of a count, that part is its cache read; of a bound, the stop's price
// takes it at the cache-read rate (Ended.cachedInput) and the rest as the bound prices it. On every run, not only a run
// that prices "expected". Never past its hold.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bookRequest } from '@parcha/agentrun-kernel';
import { capRule } from '@parcha/agentrun-kernel/kernel/cap';

const GPT = { id: 'gpt-6.3-astra', api: 'openai-responses', price: { input: 8, output: 40, cacheRead: 0.4 }, outputCeiling: 128_000 };
const OPUS = { id: 'anthropic/claude-opus-5.5', api: 'anthropic-messages', price: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 }, outputCeiling: 128_000 };
const BOUND = 31_405;
const CACHED = 31_000;
const STREAMED = 1_569;
const judged = (model, extra = {}, capUsd = 50) => capRule.judge({ kind: 'model', id: 'r1', model, inputTokens: BOUND, outputAsked: 32_000, ...extra }, { capUsd, spentUsd: 0, heldUsd: 0 });
const booked = (j, ended) => bookRequest({ end: 'stopped', streamedTokens: STREAMED, seenOnly: true, ...ended }, { hold: j.heldUsd, stoppedPrice: j.stoppedUsd });
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} at ${b}`);

test('a stop with no input read, its cache warm, prices the cached share of its bound at the cache-read rate', () => {
  const j = judged(GPT);
  close(booked(j, { cachedInput: CACHED }).usd, ((BOUND - CACHED) * 8 + CACHED * 0.4 + STREAMED * 40) / 1e6);
  close(booked(j, {}).usd, (BOUND * 8 + STREAMED * 40) / 1e6);
});

test("the rest of the bound keeps the bound's price: the dearer of the input and cache-write rates", () => {
  const j = judged(OPUS);
  close(booked(j, { cachedInput: CACHED }).usd, ((BOUND - CACHED) * 6.25 + CACHED * 0.5 + STREAMED * 25) / 1e6);
});

test('an input read prices the stop, its cached share aside; a share that is no count, or past the bound, prices as the rule reads it', () => {
  const j = judged(GPT);
  const read = { input: 402, cacheRead: CACHED };
  close(booked(j, { input: read, cachedInput: 5 }).usd, (402 * 8 + CACHED * 0.4 + STREAMED * 40) / 1e6);
  for (const cachedInput of [0, -1, 1.5, Number.NaN]) close(booked(j, { cachedInput }).usd, (BOUND * 8 + STREAMED * 40) / 1e6);
  close(booked(j, { cachedInput: BOUND * 2 }).usd, (BOUND * 0.4 + STREAMED * 40) / 1e6);
});

test('never past its hold, and at its run rate', () => {
  const tight = judged(GPT, {}, ((BOUND * 8) + 1_024 * 40) / 1e6);
  const at = booked(tight, { cachedInput: CACHED });
  assert.ok(at.usd <= tight.heldUsd);
  const rated = judged(GPT, { rate: 2 });
  close(booked(rated, { cachedInput: CACHED }).usd, 2 * ((BOUND - CACHED) * 8 + CACHED * 0.4 + STREAMED * 40) / 1e6);
});
