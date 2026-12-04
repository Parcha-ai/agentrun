// A run whose host prices "expected" (BeforeRequestOptions.capPricing): a model request's input its provider is expected
// to read from its cache (the proxy's inputTokensCached, ModelCapRequest.cachedInputTokens) is priced at the cache-read
// rate, the rest at the dearer of the input and cache-write rates, so a step fits what its cache makes it cost. Every
// reader of a request's price reads it alike: its admission, its least, the wrap-up's note and what a run keeps back. A
// miss of the cache can then book past the cap; the run's next step is refused for room, in figures a raise reads, and
// never for good. Without the option nothing changes: the figure is not read, and every request is held at its worst.
import assert from "node:assert/strict";
import { test } from "node:test";
import { beforeRequestOf, CapRefused, createCap, noteFor, pricingOf, requestFigures } from "../dist/kernel/cap/index.js";
import { GPT, SONNET, T0, usd } from "./kernel-cap-support.mjs";

const near = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 1e-9, `${message ?? ""} ${actual} vs ${expected}`);
/** A Responses model at $10 a million input tokens, $1 cached and $40 output: a long Codex step's shape. */
const DEAR = Object.freeze({ id: "dear-model", api: "openai-responses", price: { input: 10, output: 40, cacheRead: 1 }, outputCeiling: 128_000, reasoning: true });
/** A Codex step of a long session: 134,000 input tokens, 133,888 of them its last request's, already cached. */
const STEP = { model: DEAR.id, inputTokensMax: 134_000, inputTokensCached: 133_888, outputTokensAsked: 16_384, outputTokensLeast: 1_024, turn: 9, maxTurns: null, inFlight: [] };
/** The host's rule on a run with `capUsd` and $`spentUsd` spent, priced `capPricing`. */
const hostRule = (capUsd, capPricing) => beforeRequestOf({ capUsd: () => capUsd, modelOf: () => DEAR, now: () => T0, ...(capPricing ? { capPricing } : {}) });

test("a 134,000-token step whose last request is cached, with $1.21 left: refused at its worst case, admitted at what its cache makes it cost", () => {
  const capUsd = 5;
  const spentUsd = capUsd - 1.21;
  const worst = hostRule(capUsd)({ ...STEP, spentUsd });
  assert.ok("refuse" in worst && worst.forGood === false, "the worst case: its least ($1.38) does not fit $1.21");
  near(worst.figures.needsUsd, usd(134_000, 10) + usd(1_024, 40));
  const expected = hostRule(capUsd, "expected")({ ...STEP, spentUsd });
  assert.ok(!("refuse" in expected), JSON.stringify(expected));
  // Held at its cached prefix at $1, its 112 new tokens at $10 and the output it may be sent with: about $0.19 at 1,024.
  near(expected.holdUsd, usd(133_888, 1) + usd(112, 10) + usd(expected.outputTokensMax, 40));
  assert.ok(expected.outputTokensMax > 16_000, `its output: ${expected.outputTokensMax}`);
  near(usd(133_888, 1) + usd(112, 10) + usd(1_024, 40), 0.175968, "its least: about $0.18");
});

test("a step whose expected cache went cold while it waited (past inputTokensCachedUntil) is priced at its worst case", () => {
  const capUsd = 5;
  const spentUsd = capUsd - 1.21;
  const rule = hostRule(capUsd, "expected");
  const warm = rule({ ...STEP, spentUsd, inputTokensCachedUntil: Date.now() + 60_000 });
  assert.ok(!("refuse" in warm), JSON.stringify(warm));
  const cold = rule({ ...STEP, spentUsd, inputTokensCachedUntil: Date.now() - 1 });
  assert.ok("refuse" in cold && cold.forGood === false, `cold: its least at the worst case does not fit: ${JSON.stringify(cold)}`);
  near(cold.figures.needsUsd, usd(134_000, 10) + usd(1_024, 40));
});

test("with the option off, the expected cache is not read: every request held at its worst case, as ever", () => {
  const rule = hostRule(10);
  const plain = rule({ ...STEP, inputTokensCached: undefined, spentUsd: 0 });
  const cached = rule({ ...STEP, spentUsd: 0 });
  assert.deepEqual({ ...cached, stoppedUsd: undefined }, { ...plain, stoppedUsd: undefined });
  near(cached.holdUsd, usd(134_000, 10) + usd(16_384, 40));
});

test("the pricing rule: cached tokens at the read rate, the input rate where there is none, never dearer than uncached, the tier read on the whole input", () => {
  const price = pricingOf(SONNET.price);
  near(price(100_000, 1_000, 90_000), usd(90_000, 0.3) + usd(10_000, 3.75) + usd(1_000, 15));
  assert.equal(price(100_000, 1_000, 0), price(100_000, 1_000), "none cached: the worst case to the bit");
  near(price(100_000, 1_000, 500_000), usd(100_000, 0.3) + usd(1_000, 15), "never more cached than the input");
  near(pricingOf(GPT.price)(100_000, 1_000, 90_000), pricingOf(GPT.price)(100_000, 1_000), "no read rate: the input rate");
  const tiered = pricingOf({ input: 2, output: 10, cacheRead: 0.1, tiers: [{ inputTokensAbove: 272_000, input: 4, output: 15, cacheRead: 0.2 }] });
  near(tiered(300_000, 1_000, 290_000), usd(290_000, 0.2) + usd(10_000, 4) + usd(1_000, 15), "past the tier on its whole input");
});

test("the request's least and step-0 figures, and the wrap-up's note, read the same expected price", () => {
  const cold = { kind: "model", id: "w", model: DEAR, inputTokens: 134_000, outputAsked: 16_384 };
  const warm = { ...cold, cachedInputTokens: 133_888 };
  near(requestFigures(warm).leastUsd, usd(133_888, 1) + usd(112, 10) + usd(1_024, 40));
  assert.ok(requestFigures(warm).step0Usd < requestFigures(cold).step0Usd);
  // Its typical step $0.20 (the median of its warm steps), so the note is due under $0.60 left, or under twice the
  // request's least: $2.76 cold, $0.35 warm. With $1.21 left the cold request is told to finish; the warm one is not.
  const state = { capUsd: 5, spentUsd: 5 - 1.21, heldUsd: 0, costs: [0.3, 0.2, 0.2], told: false };
  assert.ok(noteFor(cold, state), "cold: $1.21 is under twice its $1.38 least");
  assert.equal(noteFor(warm, state), undefined, "warm: $1.21 is over three typical steps and twice its $0.18 least");
  assert.ok(noteFor(warm, { ...state, spentUsd: 5 - 0.5 }), "warm, $0.50 left: under three typical steps");
});

test("a miss of the cached prefix books past the cap; the next step is refused for room, with the figures a raise reads, never for good", async () => {
  const cap = createCap({ capUsd: () => 5, spentUsd: 5 - 1.21, now: () => T0 });
  const step = { kind: "model", id: "miss", model: DEAR, inputTokens: 134_000, cachedInputTokens: 133_888, outputAsked: 1_024 };
  const admitted = await cap.admit(step);
  near(admitted.heldUsd, usd(133_888, 1) + usd(112, 10) + usd(1_024, 40));
  // The provider missed: the whole input billed at $10.
  const missed = usd(134_000, 10) + usd(1_024, 40);
  await cap.settle("miss", { end: "answered", usd: missed });
  assert.ok(cap.spentUsd() > 5, `booked past the cap: ${cap.spentUsd()}`);
  await assert.rejects(cap.admit({ ...step, id: "next" }), (error) => {
    assert.ok(error instanceof CapRefused, String(error));
    assert.equal(error.forGood, false, error.message);
    assert.ok(error.figures.leastCapUsd > cap.spentUsd(), `the least cap that sends it: ${error.figures.leastCapUsd}`);
    return true;
  });
});
