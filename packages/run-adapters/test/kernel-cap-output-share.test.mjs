// A harness that sends a turn's requests together (ProviderPolicy.outputShare: agy, two at once) asks each for its share
// of what the run has left, priced at its model's output rate: a gateway holds each request's output priced in full before
// it sends it, so two requests that each ask for all the run has left are refused there mid-run. Each is sent with at most
// the share's own ceiling (past a lower one the host lists for its model), at least its floor so a turn's answer fits, and
// what the run cannot pay for at the floor is the cap's to refuse, as ever. Where the run's model key holds less than the
// cap (modelKeyUsd: limits that keep part of the cap for computer and browser time), a request is sized to what the key
// has left after the run's model requests and judged against it too, so the gateway never holds more than the key has.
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

test("under a model key that holds less than the cap, a share is sized on the key", async () => {
  // A $3 cap whose model key holds $1.50 (the rest is for computer time): each of two requests asks what $0.75 buys, as
  // on a $1.50 cap, never the 65,535 the whole $3 would buy.
  const keyed = await judge(3, {}, { modelKeyUsd: () => 1.5 });
  const plain = await judge(1.5);
  assert.equal(keyed.outputTokensMax, plain.outputTokensMax);
  assert.ok(keyed.outputTokensMax < 65_535);
  assert.equal((await judge(3)).outputTokensMax, 65_535, "the whole $3 for model requests buys the ceiling");
});

test("a key with less left than the floor costs, and nothing out, refuses the request for good, though the cap has room", async () => {
  // $3 cap, its key $1.50, $1 already spent on model requests: the key has $0.50, the cap $2. 32,768 tokens cost $0.54
  // at the gateway, so the request is refused here, never sent to be refused there; no raise of the cap adds to the key.
  const verdict = await judge(3, { spentUsd: 1 }, { modelKeyUsd: () => 1.5 });
  assert.ok("refuse" in verdict, JSON.stringify(verdict));
  assert.match(verdict.refuse, /budget for model requests \(\$1\.50\) has \$0\.50 left/);
  assert.equal(verdict.forGood, true);
});

test("a key another request holds part of refuses for room with its figures, so the run waits for that request", async () => {
  // $3 cap, its key $1: one request out holds ~$0.61 of it, so a second does not fit the key though the cap has room.
  // Refused for room with figures (run-cap.ts roomOf asks again once the first settles), never for good.
  const first = await judge(3, {}, { modelKeyUsd: () => 1 });
  const second = await judge(3, { inFlight: [{ model: NEON.id, holdUsd: first.holdUsd, inputTokensMax: INPUT, outputTokensMax: first.outputTokensMax }] }, { modelKeyUsd: () => 1 });
  assert.ok("refuse" in second, JSON.stringify(second));
  assert.equal(second.forGood, false);
  assert.ok(second.figures && second.figures.heldUsd > 0, JSON.stringify(second));
});

test("a decision is billed on its own provider, never judged against the run's model key", async () => {
  const verdict = await judge(3, { model: "decision:d1", spentUsd: 1.5 }, { modelKeyUsd: () => 1.5, modelOf: (id) => (id === "decision:d1" ? NEON : NEON) });
  assert.ok(!("refuse" in verdict), JSON.stringify(verdict));
});

test("what the run spent on its own tools and time is no key spend: it shrinks no share sized on the key", async () => {
  // $3 cap, its key $1.50, $1 spent beside the model requests (a host's priced call, never on the key): the key still
  // has all $1.50, so the share is what $0.75 buys, as with nothing spent.
  const verdict = await judge(3, {}, { modelKeyUsd: () => 1.5, spentUsd: () => 1 });
  assert.equal(verdict.outputTokensMax, (await judge(1.5)).outputTokensMax);
});

test("two requests in flight under a key are held together within it", async () => {
  const first = await judge(3, {}, { modelKeyUsd: () => 1.5 });
  const second = await judge(3, { inFlight: [{ model: NEON.id, holdUsd: first.holdUsd, inputTokensMax: INPUT, outputTokensMax: first.outputTokensMax }] }, { modelKeyUsd: () => 1.5 });
  assert.ok("holdUsd" in second, JSON.stringify(second));
  assert.ok(first.holdUsd + second.holdUsd <= 1.5 + 1e-9, `both within the key: ${first.holdUsd + second.holdUsd}`);
});

test("a request of any harness is judged against the key: a plain request is cut to what the key holds", async () => {
  // No output share (pi, Codex, Claude Agents ask their own output): a $3 cap with $0.50 left on a $1.50 key, asking
  // 32,000 tokens ($0.53 held at the gateway). The cap alone sends it whole; under the key it goes with less output.
  const plain = await judge(3, { spentUsd: 1, outputShare: undefined });
  const keyed = await judge(3, { spentUsd: 1, outputShare: undefined }, { modelKeyUsd: () => 1.5 });
  assert.equal(plain.outputTokensMax ?? 32_000, 32_000, JSON.stringify(plain));
  assert.ok("holdUsd" in keyed && keyed.holdUsd <= 0.5 + 1e-9, JSON.stringify(keyed));
  assert.ok(keyed.outputTokensMax < 32_000, JSON.stringify(keyed));
});

test("with spend, the share is of what is left", async () => {
  const verdict = await judge(3, { spentUsd: 1.5 });
  assert.equal(verdict.outputTokensMax, (await judge(1.5)).outputTokensMax);
});

test("a share the cap sized below the request's own ask is the cap's cut, named with the least cap that sends it whole once the cut answer is billed", async () => {
  const cut = await judge(1.5);
  assert.ok(cut.outputTokensMax < SHARE.most, JSON.stringify(cut));
  assert.equal(cut.capCut?.capUsd, 1.5, JSON.stringify(cut));
  // The cut answer is billed before the step is asked again, at most its hold. At that cap, after it, the share sends the
  // same request whole, and a cent less does not: the cut's bill and two requests' worst cases at 65,535.
  const after = { spentUsd: cut.holdUsd };
  const raised = await judge(cut.capCut.raiseToUsd, after);
  assert.equal(raised.outputTokensMax, SHARE.most, `sent whole at ${cut.capCut.raiseToUsd}: ${JSON.stringify(raised)}`);
  assert.equal(raised.capCut, undefined, JSON.stringify(raised));
  assert.ok((await judge(cut.capCut.raiseToUsd - 0.01, after)).outputTokensMax < SHARE.most);
  assert.ok(Math.abs(cut.capCut.raiseToUsd - (cut.holdUsd + 2 * worst(SHARE.most))) < 0.01, `${cut.capCut.raiseToUsd} ~ ${cut.holdUsd + 2 * worst(SHARE.most)}`);
});

test("a request sent at the share's floor is the cap's cut too, after what the run spent", async () => {
  const cut = await judge(2, { spentUsd: 1 });
  assert.equal(cut.outputTokensMax, SHARE.least, JSON.stringify(cut));
  assert.equal(cut.capCut?.capUsd, 2, JSON.stringify(cut));
  assert.ok(Math.abs(cut.capCut.raiseToUsd - (1 + cut.holdUsd + 2 * worst(SHARE.most))) < 0.01, JSON.stringify(cut));
  assert.equal((await judge(cut.capCut.raiseToUsd, { spentUsd: 1 + cut.holdUsd })).outputTokensMax, SHARE.most);
});

test("a share cut's figure counts what the run's paid tools hold: at that cap the request is sent whole beside them", async () => {
  // A $2.20 cap with $1.50 held by tools: the share is sized from the $2.20 the run has not spent, and the cap's rule
  // sends it with what the $0.70 beside the tools buys. The cap that sends it whole leaves both requests' worst cases
  // beside those $1.50.
  const tools = { heldUsd: () => 1.5 };
  const cut = await judge(2.2, {}, tools);
  assert.ok(cut.outputTokensMax < SHARE.most && cut.capCut, JSON.stringify(cut));
  assert.ok(Math.abs(cut.capCut.raiseToUsd - (1.5 + cut.holdUsd + 2 * worst(SHARE.most))) < 0.01, JSON.stringify(cut));
  const raised = await judge(cut.capCut.raiseToUsd, { spentUsd: cut.holdUsd }, tools);
  assert.equal(raised.outputTokensMax, SHARE.most, `sent whole at ${cut.capCut.raiseToUsd}: ${JSON.stringify(raised)}`);
  assert.equal(raised.capCut, undefined, JSON.stringify(raised));
});

test("a share cut's figure keeps the host's keep-back: at that cap both requests of the turn are sent whole", async () => {
  const keep = { keepBackUsd: () => 0.25 };
  const cut = await judge(1.5, {}, keep);
  assert.ok(cut.capCut, JSON.stringify(cut));
  const first = await judge(cut.capCut.raiseToUsd, { spentUsd: cut.holdUsd }, keep);
  assert.equal(first.outputTokensMax, SHARE.most, `the first at ${cut.capCut.raiseToUsd}: ${JSON.stringify(first)}`);
  const second = await judge(cut.capCut.raiseToUsd, { spentUsd: cut.holdUsd, inFlight: [{ model: NEON.id, holdUsd: first.holdUsd, inputTokensMax: INPUT, outputTokensMax: first.outputTokensMax }] }, keep);
  assert.equal(second.outputTokensMax, SHARE.most, `the second beside it: ${JSON.stringify(second)}`);
  assert.equal(second.capCut, undefined, JSON.stringify(second));
});

test("a share at its ceiling, or one its model key sized, names no cut of the cap's", async () => {
  assert.equal((await judge(10)).capCut, undefined, "room: sent whole");
  const keyed = await judge(3, {}, { modelKeyUsd: () => 1.5 });
  assert.ok(keyed.outputTokensMax < SHARE.most, JSON.stringify(keyed));
  assert.equal(keyed.capCut, undefined, `the key sized it, and a higher cap would not: ${JSON.stringify(keyed)}`);
});

// agy's share since a request goes alone (OutputShare.beside): one request in flight, its least 1,024, and 4,096 output
// tokens kept back for a side request (its title) when nothing else of the run is in flight.
const ALONE = Object.freeze({ inFlight: 1, least: 1_024, most: 65_535, beside: 4_096 });
const BESIDE_USD = (4_096 * NEON.price.output) / 1e6;

test("a share that keeps a side request's tokens back asks what the run has left less them, when nothing else is in flight", async () => {
  const alone = await judge(0.5, { outputShare: ALONE });
  assert.ok(Math.abs(alone.outputTokensMax - fits(0.5 - BESIDE_USD)) <= 1, `$0.50 less the side's tokens: ${alone.outputTokensMax}, ${fits(0.5 - BESIDE_USD)}`);
  // With a side request in flight (held already), nothing more is kept back: the cap's rule leaves this one what is left beside it.
  const beside = await judge(0.5, { outputShare: ALONE, inFlight: [{ model: NEON.id, holdUsd: 0.05, inputTokensMax: 900, outputTokensMax: 3_072 }] });
  assert.ok(Math.abs(beside.outputTokensMax - fits(0.45)) <= 1, `$0.50 less the $0.05 held: ${beside.outputTokensMax}, ${fits(0.45)}`);
  // A reserve never refuses: a run that pays for the least beside what is held sends it.
  const tight = await judge(worst(1_024) + 0.001, { outputShare: ALONE });
  assert.ok("holdUsd" in tight && tight.outputTokensMax === 1_024, JSON.stringify(tight));
});

test("a share cut far below its ask names the cap that sends the same step with twice the output it was cut at, not its whole ask", async () => {
  const cut = await judge(0.4, { outputShare: ALONE, spentUsd: 0.02 });
  assert.ok(cut.outputTokensMax > 1_024 && cut.outputTokensMax < 32_000 && cut.capCut, JSON.stringify(cut));
  // $0.02 spent, the cut answer's bill (at most its hold), the side's tokens, and this request at twice its output: well
  // under its whole ask's worst case.
  const want = 0.02 + cut.holdUsd + BESIDE_USD + worst(2 * cut.outputTokensMax);
  assert.ok(Math.abs(cut.capCut.raiseToUsd - want) < 0.011, `${cut.capCut.raiseToUsd} ~ ${want}`);
  assert.ok(cut.capCut.raiseToUsd < worst(ALONE.most), "not the whole worst case");
  // The retry, after the cut answer is billed at its hold: at that cap the same step goes with twice that output (to a
  // token), short of its ask.
  const raised = await judge(cut.capCut.raiseToUsd, { outputShare: ALONE, spentUsd: 0.02 + cut.holdUsd });
  assert.ok(raised.outputTokensMax >= 2 * cut.outputTokensMax - 1 && raised.outputTokensMax < ALONE.most, `${raised.outputTokensMax} vs twice ${cut.outputTokensMax}`);
});

test("a refused share says what a run that has seen no answer needs for the same step: its least output is that run's, never the little this run has room for", async () => {
  const share = { inFlight: 1, least: 1_024, most: 65_535 };
  const alone = { inputTokensMax: INPUT, outputTokensLeast: 17_408 };
  const spentUsd = 1;
  for (const [name, outputShare] of [["a turn's request", share], ["a side request", { ...share, most: 1_024 }]]) {
    const refused = await judge(spentUsd + 0.001, { spentUsd, outputShare, alone });
    assert.ok("refuse" in refused, name);
    assert.ok(Math.abs(refused.figures.needsUsd - worst(1_024)) < 1e-9, `${name}: $${refused.figures.needsUsd}`);
    assert.ok(Math.abs(refused.figures.freshNeedsUsd - worst(alone.outputTokensLeast)) < 1e-9, `${name}: $${refused.figures.freshNeedsUsd}`);
  }
  const first = { outputTokensLeast: alone.outputTokensLeast, outputShare: share, alone };
  assert.ok("holdUsd" in (await judge(worst(alone.outputTokensLeast) + 1e-6, first)), "a new run is sent with that much");
  assert.ok("refuse" in (await judge(worst(alone.outputTokensLeast) - 1e-3, first)), "and refused with less");
});
