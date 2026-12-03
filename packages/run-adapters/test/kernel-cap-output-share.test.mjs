// A harness that sends a turn's requests together (ProviderPolicy.outputShare: agy, two at once) asks each for its share
// of what the run has left, priced at its model's output rate: a gateway holds each request's output priced in full before
// it sends it, so two requests that each ask for all the run has left are refused there mid-run. Each is sent with at most
// the share's own ceiling (past a lower one the host lists for its model), at least its floor so a turn's answer fits, and
// what the run cannot pay for at the floor is the cap's to refuse, as ever. The part of the cap only computer and browser
// time may spend (timeBudgetUsd: the run's limits' time_usd) is no model key's, so a share is sized without it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { beforeRequestOf, pricingOf } from "../dist/kernel/cap/index.js";

/** Gemini 4 Neon as a gateway host lists it: $3.30 in, $16.50 out, its output ceiling the host's 32,000 placeholder. */
const NEON = Object.freeze({ id: "gemini-4-neon", api: "gemini-generate", price: { input: 3.3, output: 16.5, cacheRead: 0.165, cacheWrite: 0 }, outputCeiling: 32_000 });
const SHARE = Object.freeze({ inFlight: 2, least: 32_768, most: 65_535 });
const INPUT = 20_000;
const worst = (output) => pricingOf(NEON.price)(INPUT, output);
const judge = (capUsd, request = {}, options = {}) =>
  beforeRequestOf({ capUsd: () => capUsd, modelOf: () => NEON, ...options })({
    model: NEON.id, key: "s", label: "s", turn: 1, maxTurns: null, inFlight: [], inputTokensMax: INPUT, outputTokensAsked: 65_536, outputTokensLeast: 1_024, spentUsd: 0, outputShare: SHARE, ...request,
  });
/** The most output `usd` pays for beside the request's input. */
const fits = (usd) => Math.floor((usd - worst(0)) / (NEON.price.output / 1e6));

test("with room, a request is sent with the share's ceiling, 65,535, past the 32,000 the host lists", async () => {
  const verdict = await judge(10);
  assert.ok("holdUsd" in verdict, JSON.stringify(verdict));
  assert.equal(verdict.outputTokensMax, 65_535);
  assert.ok(Math.abs(verdict.holdUsd - worst(65_535)) < 1e-12, `held at its worst case: ${verdict.holdUsd}`);
});

test("without a share, the request keeps the host's ceiling", async () => {
  const verdict = await judge(10, { outputShare: undefined });
  assert.ok(verdict.outputTokensMax <= 32_000, JSON.stringify(verdict));
});

test("on a $1.50 cap each of two requests asks what half the run buys, and both are held together within it", async () => {
  const first = await judge(1.5);
  assert.ok(Math.abs(first.outputTokensMax - fits(0.75)) <= 1, `half of $1.50: ${first.outputTokensMax}, ${fits(0.75)}`);
  assert.ok(first.outputTokensMax > SHARE.least && first.outputTokensMax < SHARE.most);
  const second = await judge(1.5, { inFlight: [{ model: NEON.id, holdUsd: first.holdUsd, inputTokensMax: INPUT, outputTokensMax: first.outputTokensMax }] });
  assert.ok("holdUsd" in second, JSON.stringify(second));
  assert.equal(second.outputTokensMax, first.outputTokensMax, "the same share beside it");
  assert.ok(first.holdUsd + second.holdUsd <= 1.5 + 1e-9, `both within the cap: ${first.holdUsd + second.holdUsd}`);
});

test("on a $1 cap a request is sent at the floor, 32,768, not less, so a turn can finish", async () => {
  // Half of $1 buys some 26,000 output tokens: below the floor, so it asks the floor, which $1 pays for once.
  assert.ok(fits(0.5) < SHARE.least);
  const verdict = await judge(1);
  assert.ok("holdUsd" in verdict, JSON.stringify(verdict));
  assert.equal(verdict.outputTokensMax, SHARE.least);
});

test("a run that cannot pay for one request at the floor is refused by the cap", async () => {
  assert.ok(worst(SHARE.least) > 0.5);
  const verdict = await judge(0.5);
  assert.ok("refuse" in verdict, JSON.stringify(verdict));
});

test("a run's time budget is no model key's: a share is sized from the cap without it", async () => {
  // A $3 cap whose $1.50 is for computer time: its model key holds $1.50, so each of two requests asks what $0.75 buys,
  // as on a $1.50 cap, never the 65,535 the whole $3 would buy.
  const timed = await judge(3, {}, { timeBudgetUsd: () => 1.5 });
  const plain = await judge(1.5);
  assert.equal(timed.outputTokensMax, plain.outputTokensMax);
  assert.ok(timed.outputTokensMax < 65_535);
  assert.equal((await judge(3)).outputTokensMax, 65_535, "the whole $3 for model requests buys the ceiling");
});

test("with spend, the share is of what is left", async () => {
  const verdict = await judge(3, { spentUsd: 1.5 });
  assert.equal(verdict.outputTokensMax, (await judge(1.5)).outputTokensMax);
});
