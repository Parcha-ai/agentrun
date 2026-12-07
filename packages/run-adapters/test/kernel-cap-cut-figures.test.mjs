// A request the cap sends with less output than it asks (its output limited to what is left) is admitted with what its
// harness says if the provider cuts its answer at that limit: the run's cap, and the least cap that sends the request at
// all it asked, so a cut final answer ends the run naming both. The hold stays the request's worst case at the output it
// is sent with: the cap is never passed, whatever the answer does.
import assert from "node:assert/strict";
import { test } from "node:test";
import { beforeRequestOf, pricingOf, raiseFigure } from "../dist/kernel/cap/index.js";
import { capCutAgain, capCutOf, capCutTicketOf } from "../dist/process/index.js";

/** GPT-6.1 Sol as the catalog prices it: $2 in, $10 out, $0.10 a cache read, $2.50 a cache write; 128,000 out. */
const SOL = Object.freeze({ id: "gpt-6.1-sol", api: "openai-responses", price: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }, outputCeiling: 128_000, reasoning: true });
const judge = (capUsd, request, keepBackUsd) => beforeRequestOf({ capUsd: () => capUsd, modelOf: () => SOL, ...(keepBackUsd === undefined ? {} : { keepBackUsd: () => keepBackUsd }) })({ model: SOL.id, key: "s", label: "s", turn: 6, maxTurns: null, inFlight: [], ...request });
const worst = (input, output) => pricingOf(SOL.price)(input, output);

test("a request sent with less output than it asks carries the cap and the least cap that sends it whole once its cut answer is billed", async () => {
  // The walk's sixth request: $0.169 spent of $0.50, 60,000 tokens in, 128,000 out asked, 2,224 needed.
  const asked = { inputTokensMax: 60_000, outputTokensAsked: 128_000, outputTokensLeast: 2_224, spentUsd: 0.169 };
  const verdict = await judge(0.5, asked);
  assert.ok("holdUsd" in verdict, JSON.stringify(verdict));
  assert.ok(verdict.outputTokensMax < 128_000, `limited: ${verdict.outputTokensMax}`);
  // The cut answer is billed before the request is asked again, at most its hold: the cap that sends it whole holds that too.
  const from = 0.169 + verdict.holdUsd + worst(60_000, 128_000);
  assert.deepEqual(verdict.capCut, { capUsd: 0.5, raiseToUsd: raiseFigure(0.5, from), again: verdict.capCut.again }, "the cap a cut would be said against, and the cap that sends it whole after the cut's bill");
  // The figure for the step asked again with more input, before its rounding: the step's whole ask priced at that input.
  assert.ok(Math.abs(verdict.capCut.again(0) - from) < 1e-12, `${verdict.capCut.again(0)} against ${from}`);
  assert.ok(Math.abs(verdict.capCut.again(1_000) - (from - worst(60_000, 128_000) + worst(61_000, 128_000))) < 1e-12);
  assert.equal(verdict.capCut.again(-1), undefined);
  assert.equal(verdict.capCut.again(1.5), undefined);
});

test("a request sent with all it asks carries no cut figures: no cut of its answer is the cap's", async () => {
  const verdict = await judge(5, { inputTokensMax: 60_000, outputTokensAsked: 32_000, outputTokensLeast: 2_224, spentUsd: 0.169 });
  assert.equal(verdict.outputTokensMax, 32_000);
  assert.equal(verdict.capCut, undefined);
});

test("the hold is the worst case at the output the request is sent with, whatever least it was admitted at", async () => {
  for (const least of [1_024, 2_224, 9_216]) {
    const verdict = await judge(0.5, { inputTokensMax: 60_000, outputTokensAsked: 128_000, outputTokensLeast: least, spentUsd: 0.169 });
    assert.ok(Math.abs(verdict.holdUsd - worst(60_000, verdict.outputTokensMax)) < 1e-12, `least ${least}: held ${verdict.holdUsd}, worst case ${worst(60_000, verdict.outputTokensMax)}`);
    assert.ok(0.169 + verdict.holdUsd <= 0.5 + 1e-12, `never past the cap: ${0.169 + verdict.holdUsd}`);
  }
});

test("with a keep-back (serve's wrap-up reserve), the cap a cut names sends the request whole beside it", async () => {
  // The walk's sixth request beside a $0.05 reserve: its least and the reserve fit $0.50, so it is clamped to keep the
  // reserve free. The cap the cut names must leave room for the reserve too: at that cap, the same request with the same
  // reserve is sent with all it asks, the reserve still free.
  const asked = { inputTokensMax: 60_000, outputTokensAsked: 128_000, outputTokensLeast: 2_224, spentUsd: 0.169 };
  const keepUsd = 0.05;
  const cut = await judge(0.5, asked, keepUsd);
  assert.ok(cut.outputTokensMax < 128_000 && cut.capCut, JSON.stringify(cut));
  // Asked again after the cut answer is billed at its hold.
  const spentUsd = 0.169 + cut.holdUsd;
  const raised = await judge(cut.capCut.raiseToUsd, { ...asked, spentUsd }, keepUsd);
  assert.equal(raised.outputTokensMax, 128_000, `at the named $${cut.capCut.raiseToUsd}, sent whole: ${raised.outputTokensMax}`);
  assert.equal(raised.capCut, undefined, "no cut of its answer is the cap's at the named cap");
  assert.ok(spentUsd + raised.holdUsd + keepUsd <= cut.capCut.raiseToUsd, `the reserve still free: ${spentUsd + raised.holdUsd + keepUsd}`);
});

test("without a keep-back, the cap a cut names sends the same request whole once the cut answer is billed, and a cent less does not", async () => {
  const asked = { inputTokensMax: 60_000, outputTokensAsked: 128_000, outputTokensLeast: 2_224, spentUsd: 0.169 };
  const cut = await judge(0.5, asked);
  const again = { ...asked, spentUsd: 0.169 + cut.holdUsd };
  const raised = await judge(cut.capCut.raiseToUsd, again);
  assert.equal(raised.outputTokensMax, 128_000);
  assert.equal(raised.capCut, undefined);
  assert.ok((await judge(cut.capCut.raiseToUsd - 0.01, again)).outputTokensMax < 128_000, "a cent less cuts it again");
});

test("asked again with more input than it had (an answer kept in its client's history, the prompt sent again), the cap a cut names grown to that input sends the step whole; the figure it named does not", async () => {
  const asked = { inputTokensMax: 60_000, outputTokensAsked: 128_000, outputTokensLeast: 2_224, spentUsd: 0.169 };
  const cut = await judge(0.5, asked);
  const again = { ...asked, inputTokensMax: 60_000 + 40_000, spentUsd: 0.169 + cut.holdUsd };
  const grown = capCutAgain(cut.capCut, 40_000);
  assert.deepEqual(grown, { capUsd: 0.5, raiseToUsd: raiseFigure(0.5, cut.capCut.again(40_000)) });
  assert.ok(grown.raiseToUsd > cut.capCut.raiseToUsd, `${grown.raiseToUsd} over ${cut.capCut.raiseToUsd}`);
  assert.equal((await judge(grown.raiseToUsd, again)).outputTokensMax, 128_000, "at the grown figure, sent whole");
  assert.ok((await judge(cut.capCut.raiseToUsd, again)).outputTokensMax < 128_000, "at the figure it named, cut again");
  // No tokens, a cut with no figure for it asked again, or one that is none: as it was. Never below the figure it named.
  const as = { capUsd: 0.5, raiseToUsd: 0.9 };
  assert.deepEqual(capCutAgain(cut.capCut, 0), { capUsd: 0.5, raiseToUsd: cut.capCut.raiseToUsd });
  assert.deepEqual(capCutAgain(as, 40_000), as);
  for (const figure of [() => 0.6, () => undefined, () => Number.NaN, () => -1, () => { throw new Error("no price"); }]) assert.deepEqual(capCutAgain({ ...as, again: figure }, 40_000), as);
});

test("past a price tier, the cap a cut names for the step asked again prices all its input at that tier, as the provider bills it", async () => {
  // Gemini's long-context tier: above 200,000 input tokens, every token at the dearer rate.
  const TIERED = Object.freeze({ id: "tiered", api: "gemini-generate", price: { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0, tiers: [{ inputTokensAbove: 200_000, input: 4, output: 18, cacheRead: 0.4, cacheWrite: 0 }] }, outputCeiling: 65_536 });
  const tiered = (capUsd, request) => beforeRequestOf({ capUsd: () => capUsd, modelOf: () => TIERED })({ model: TIERED.id, key: "s", label: "s", turn: 6, maxTurns: null, inFlight: [], ...request });
  const asked = { inputTokensMax: 190_000, outputTokensAsked: 65_536, outputTokensLeast: 2_048, spentUsd: 0.1 };
  const cut = await tiered(1, asked);
  assert.ok(cut.capCut, JSON.stringify(cut));
  const price = pricingOf(TIERED.price);
  assert.ok(Math.abs(cut.capCut.again(30_000) - cut.capCut.again(0) - (price(220_000, 65_536) - price(190_000, 65_536))) < 1e-12, "the whole ask priced again at the tier");
  const grown = capCutAgain(cut.capCut, 30_000);
  assert.equal((await tiered(grown.raiseToUsd, { ...asked, inputTokensMax: 220_000, spentUsd: 0.1 + cut.holdUsd })).outputTokensMax, 65_536, `sent whole at $${grown.raiseToUsd}`);
  // Under agy's share, with the side request's 4,096 output tokens kept back beside it: that reserve too is priced at
  // the tier the larger input passes, so the step asked again gets the output the figure promised.
  const share = { inFlight: 1, least: 1_024, most: 65_535, beside: 4_096 };
  const shared = await tiered(1, { ...asked, outputTokensAsked: 65_535, outputTokensLeast: 1_024, outputShare: share });
  assert.ok(shared.capCut, JSON.stringify(shared));
  const named = capCutAgain(shared.capCut, 30_000);
  const again = await tiered(named.raiseToUsd, { ...asked, inputTokensMax: 220_000, outputTokensAsked: 65_535, outputTokensLeast: 1_024, outputShare: share, spentUsd: 0.1 + shared.holdUsd });
  assert.ok(again.outputTokensMax >= Math.min(2 * shared.outputTokensMax, 65_535), `cut at ${shared.outputTokensMax}, asked again at $${named.raiseToUsd}: ${again.outputTokensMax}`);
});

test("a request a share sends (agy's) is cut with its step priced again at the larger input, once for each request the share sends together", async () => {
  const share = { inFlight: 2, least: 1_024, most: 65_535 };
  const cut = await judge(0.5, { inputTokensMax: 20_000, outputTokensAsked: 65_535, outputTokensLeast: 1_024, outputShare: share, spentUsd: 0.1 });
  assert.ok(cut.capCut, JSON.stringify(cut));
  assert.equal(cut.capCut.raiseToUsd, raiseFigure(0.5, cut.capCut.again(0)));
  assert.ok(Math.abs(cut.capCut.again(10_000) - cut.capCut.again(0) - 2 * worst(10_000, 0)) < 1e-12, `${cut.capCut.again(10_000) - cut.capCut.again(0)}`);
});

test("a ticket's cut keeps its figure for the step asked again when that is one; the cut a turn's end says never carries it", () => {
  const again = (tokens) => 0.61 + tokens * 3.3e-6;
  assert.deepEqual(capCutTicketOf({ capUsd: 0.5, raiseToUsd: 0.62, again }), { capUsd: 0.5, raiseToUsd: 0.62, again });
  for (const bad of [{ fromUsd: 0.6, tokenUsd: 1e-6 }, 0.6, null]) assert.deepEqual(capCutTicketOf({ capUsd: 0.5, raiseToUsd: 0.62, again: bad }), { capUsd: 0.5, raiseToUsd: 0.62 }, JSON.stringify(bad));
  assert.equal(capCutTicketOf({ capUsd: 0.5 }), undefined);
  assert.deepEqual(capCutOf({ capUsd: 0.5, raiseToUsd: 0.62, again }), { capUsd: 0.5, raiseToUsd: 0.62 });
});

test("a request refused for room whose client asks again with more input (inputTokensAgain) names the cap that sends that next request; one admitted, or with none, is judged as ever", async () => {
  const asked = { inputTokensMax: 60_000, outputTokensAsked: 8_000, outputTokensLeast: 2_224, spentUsd: 0.169 };
  const plain = await judge(0.2, asked);
  const told = await judge(0.2, { ...asked, inputTokensAgain: 1_500 });
  assert.ok("refuse" in plain && "refuse" in told, JSON.stringify([plain, told]));
  // The next request's need: its 1,500 tokens more at the input's worst case; and its words name that figure.
  assert.ok(Math.abs(told.figures.needsUsd - plain.figures.needsUsd - worst(1_500, 0)) < 1e-12, JSON.stringify([plain.figures, told.figures]));
  assert.equal(told.figures.leastCapUsd, raiseFigure(0.2, 0.169 + told.figures.needsUsd));
  assert.ok(told.refuse.includes(`at least $${told.figures.leastCapUsd.toFixed(2)} to continue`), told.refuse);
  // At the cap it names, the request asked again with that input is sent.
  assert.ok(!("refuse" in (await judge(told.figures.leastCapUsd, { ...asked, inputTokensMax: 61_500 }))));
  // Admitted, it is judged as ever; a figure that is no count of tokens is none.
  assert.equal(JSON.stringify(await judge(5, { ...asked, inputTokensAgain: 1_500 })), JSON.stringify(await judge(5, asked)));
  for (const none of [0, -5, 1.5, Number.NaN]) assert.deepEqual(await judge(0.2, { ...asked, inputTokensAgain: none }), plain, String(none));
});

