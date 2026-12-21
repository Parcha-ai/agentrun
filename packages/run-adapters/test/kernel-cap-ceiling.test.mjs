// A run with a ceiling (its host's `ceiling_usd`): the cap is where the run parks, the ceiling how far its host may raise
// that cap without asking anyone. The wrap-up counts what is left against the higher of the two, so a run whose host
// grows its cap in steps is not told to finish at each step. And a run's model key that its host grows with each raise
// (a run with a ceiling) is no longer final: a request the key cannot hold parks the run for room, with figures, so the
// host can raise the key and the cap together, where without a ceiling it fails the run for good.
import assert from "node:assert/strict";
import { test } from "node:test";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { beforeRequestOf, capReachOf, createCap, noteFor, parkOf, runCap } from "../dist/kernel/cap/index.js";
import { modelRequest, SONNET } from "./kernel-cap-support.mjs";

test("a cap's reach is the higher of the cap and the ceiling; no ceiling, or one below the cap, is the cap", () => {
  assert.equal(capReachOf(1, 5), 5);
  assert.equal(capReachOf(1, undefined), 1);
  assert.equal(capReachOf(3, 2), 3);
  assert.equal(capReachOf(undefined, 5), undefined, "no cap, no reach");
  assert.equal(capReachOf(1, Number.NaN), 1, "a ceiling that is no figure is none");
});

test("the wrap-up counts what is left against the ceiling: due at $0.95 of $1 alone, not when the host may go to $5", () => {
  const request = modelRequest(SONNET, 10_000, 4_096);
  const state = { capUsd: 1, spentUsd: 0.95, heldUsd: 0, costs: [0.05, 0.05], told: false };
  const alone = noteFor(request, state);
  assert.ok(alone, "due at its cap");
  assert.equal(noteFor(request, { ...state, ceilingUsd: 5 }), undefined, "not due under its ceiling");
  const near = noteFor(request, { ...state, spentUsd: 4.95, capUsd: 5, ceilingUsd: 5 });
  assert.ok(near && Math.abs(near.leftUsd - 0.05) < 1e-9, `due at the ceiling: ${JSON.stringify(near)}`);
  assert.deepEqual(noteFor(request, { ...state, ceilingUsd: 0.5 }), alone, "a ceiling below the cap changes nothing");
});

test("a cap of its own ledger reads its ceiling too: the note waits for the ceiling, the admission stops at the cap", async () => {
  let ceilingUsd = 5;
  const cap = createCap({ capUsd: () => 0.1, ceilingUsd: () => ceilingUsd });
  const request = modelRequest(SONNET, 10_000, 4_096);
  assert.equal(cap.note(request), undefined, "nothing to wrap up for while the host may raise to $5");
  ceilingUsd = 0.1;
  assert.ok(cap.note(request), "the host lowered its ceiling to the cap: due");
});

/** Gemini 4 Neon at $3.30 in, $16.50 out. */
const NEON = Object.freeze({ id: "gemini-4-neon", api: "gemini-generate", price: { input: 3.3, output: 16.5, cacheRead: 0.165, cacheWrite: 0 }, outputCeiling: 32_000 });
const asked = { model: NEON.id, key: "s", label: "s", turn: 1, maxTurns: null, inFlight: [], inputTokensMax: 20_000, outputTokensAsked: 32_000, outputTokensLeast: 1_024, spentUsd: 1 };

test("a key its host grows with a raise refuses for room with the run's figures, so the run parks for the host's raise", async () => {
  // $3 cap, its key $1.05, $1 spent on model requests: the key has $0.05, less than the request's least ($0.083).
  const judge = (grows) => beforeRequestOf({ capUsd: () => 3, modelOf: () => NEON, modelKeyUsd: () => 1.05, ...(grows === undefined ? {} : { keyGrows: () => grows }) })(asked);
  const final = await judge(undefined);
  assert.equal(final.forGood, true, `without a host that grows it, for good: ${JSON.stringify(final)}`);
  assert.equal((await judge(false)).forGood, true, "a host that will not grow it now: for good");
  const room = await judge(true);
  assert.equal(room.forGood, false, JSON.stringify(room));
  assert.match(room.refuse, /budget for model requests \(\$1\.05\) has \$0\.05 left/);
  assert.doesNotMatch(room.refuse, /does not add to it/);
  const park = parkOf({ message: room.refuse, forGood: room.forGood, figures: room.figures }, 3);
  assert.equal(park.outcome, "parked", JSON.stringify(park));
  assert.equal(park.pending.cap_usd, 3);
  assert.equal(park.pending.spent_usd, 1, "what the run spent");
  assert.ok(park.pending.needs_usd > 0.05, JSON.stringify(park.pending));
  assert.ok(park.pending.least_cap_usd > 3, `the least cap that sends it is past the cap by what the key lacks: ${park.pending.least_cap_usd}`);
  assert.ok(park.pending.suggested_cap_usd > 3);
});

test("a key already past its budget (a cache miss priced expected) asks a raise that covers what it is over by too", async () => {
  // $3 cap, its key $1, $1.50 spent on model requests: the key is $0.50 over. The least cap that sends the request gives
  // the key that $0.50 and the request's least, never the least alone.
  const room = await beforeRequestOf({ capUsd: () => 3, modelOf: () => NEON, modelKeyUsd: () => 1, keyGrows: () => true })({ ...asked, spentUsd: 1.5 });
  assert.equal(room.forGood, false, JSON.stringify(room));
  assert.match(room.refuse, /has \$0 left/, "the words say none left, never a negative figure");
  const short = 0.5 + room.figures.needsUsd;
  assert.ok(room.figures.leastCapUsd >= 3 + short - 0.01, `least cap ${room.figures.leastCapUsd} covers $0.50 over and ${room.figures.needsUsd}`);
});

test("on the run's cap, a key its host grows parks the run at once with nothing in flight, never waits", async () => {
  const store = memorySessionStore();
  const run = runCap({ sessions: store, capUsd: () => 3, modelOf: (id) => (id === NEON.id ? NEON : undefined), modelKeyUsd: () => 0.05, keyGrows: () => true, waitStallMs: 60_000 });
  const began = Date.now();
  const verdict = await run.before({ ...asked, key: "chat", label: "chat", spentUsd: 0 });
  assert.ok(Date.now() - began < 1_000, "refused without waiting");
  assert.ok(verdict && "refuse" in verdict, JSON.stringify(verdict));
  assert.equal(verdict.forGood, false, JSON.stringify(verdict));
  assert.equal(parkOf({ message: verdict.refuse, forGood: verdict.forGood, figures: verdict.figures }, 3).outcome, "parked");
});

test("a host that raises the cap up to a higher ceiling never has a step sent cut: it parks for the raise instead", async () => {
  // $1 cap, $0.60 spent: $0.40 left, more than the request's least ($0.083) and less than its whole ask ($0.594). Sent
  // with less output, its answer could end the run cut at the cap; with a host that raises the cap, it waits for that.
  const judge = (grows) => beforeRequestOf({ capUsd: () => 1, modelOf: () => NEON, ...(grows === undefined ? {} : { keyGrows: () => grows }) })({ ...asked, spentUsd: 0.6 });
  const clamped = await judge(undefined);
  assert.ok(!("refuse" in clamped), JSON.stringify(clamped));
  assert.ok(clamped.outputTokensMax < asked.outputTokensAsked, `with no ceiling, sent cut as before: ${JSON.stringify(clamped)}`);
  assert.ok(clamped.capCut, "and its cut is the cap's");
  assert.ok(!("refuse" in (await judge(false))), "a host that will not raise it now: sent cut as before");
  const room = await judge(true);
  assert.equal(room.forGood, false, JSON.stringify(room));
  assert.ok(Math.abs(room.figures.needsUsd - 0.594) < 1e-6, `it needs its whole ask: ${room.figures.needsUsd}`);
  const park = parkOf({ message: room.refuse, forGood: room.forGood, figures: room.figures }, 1);
  assert.equal(park.outcome, "parked", JSON.stringify(park));
  assert.ok(park.pending.least_cap_usd >= 1.19, `the least cap sends the whole ask: ${park.pending.least_cap_usd}`);
});

test("a step whose whole ask fits is sent whole either way, and one under its least is refused as before", async () => {
  const judge = (spentUsd) => beforeRequestOf({ capUsd: () => 1, modelOf: () => NEON, keyGrows: () => true })({ ...asked, spentUsd });
  const whole = await judge(0.3);
  assert.ok(!("refuse" in whole), JSON.stringify(whole));
  assert.equal(whole.outputTokensMax, asked.outputTokensAsked, "fits whole: sent whole");
  const short = await judge(0.95);
  assert.equal(short.forGood, false, "under its least: refused for room, as before");
});

test("on the run's cap, a host that raises it parks the run at once rather than send a cut step", async () => {
  const store = memorySessionStore();
  const run = (grows) => runCap({ sessions: store, capUsd: () => 0.4, modelOf: (id) => (id === NEON.id ? NEON : undefined), keyGrows: () => grows, waitStallMs: 60_000 });
  const parked = await run(true).before({ ...asked, key: "chat", label: "chat", spentUsd: 0 });
  assert.ok(parked && "refuse" in parked && parked.forGood === false, JSON.stringify(parked));
  const sent = await run(false).before({ ...asked, key: "chat", label: "chat", spentUsd: 0 });
  assert.ok(sent && !("refuse" in sent) && sent.outputTokensMax < asked.outputTokensAsked, JSON.stringify(sent));
});

/** Under `options(capUsd)` at `capUsd`, `request` parks the run once, and a host that raises the cap to the park's least
 *  cap (and nothing more) has it sent whole: never parked a second time a cent higher. The park, for its figures. */
async function parksOnce(options, capUsd, request) {
  const room = await beforeRequestOf(options(capUsd))(request);
  assert.equal(room.forGood, false, `parked for room: ${JSON.stringify(room)}`);
  const park = parkOf({ message: room.refuse, forGood: room.forGood, figures: room.figures }, capUsd);
  assert.equal(park.outcome, "parked", JSON.stringify(park));
  const raised = await beforeRequestOf(options(park.pending.least_cap_usd))(request);
  assert.ok(!("refuse" in raised), `raised to its least cap $${park.pending.least_cap_usd}, it is sent, never parked again: ${JSON.stringify(raised)}`);
  assert.equal(raised.outputTokensMax, request.outputTokensAsked, `and sent whole at $${park.pending.least_cap_usd}`);
  return park;
}

test("a plain cut parks once: raised to its least cap, the step is sent whole", async () => {
  // $1 cap, $0.60 spent: the whole ask ($0.594) needs a $1.20 cap.
  const park = await parksOnce((cap) => ({ capUsd: () => cap, modelOf: () => NEON, keyGrows: () => true }), 1, { ...asked, spentUsd: 0.6 });
  assert.equal(park.pending.least_cap_usd, 1.2);
});

test("a cut by its host's keep-back parks once: the least cap holds the keep-back beside the whole ask", async () => {
  // $1.30 cap, $0.60 spent: $0.70 left holds the whole ask ($0.594) but not it and the $0.15 its host keeps back, so the
  // rule cuts it to keep that free. The least cap that sends it whole keeps the $0.15 free too: $1.35, never $1.31.
  const options = (cap) => ({ capUsd: () => cap, modelOf: () => NEON, keyGrows: () => true, keepBackUsd: () => 0.15 });
  const park = await parksOnce(options, 1.3, { ...asked, spentUsd: 0.6 });
  assert.equal(park.pending.least_cap_usd, 1.35);
  assert.match(park.words, /Raise the cap to at least \$1\.35 to continue/);
});

test("a cut on a run with allowances parks once: its least cap and words are the pool's, its pending carries its allowance", async () => {
  // $1 cap, $0.30 of it the computer's allowance, $0.60 spent by model requests: the pool has $0.10 left. The whole ask
  // ($0.594) needs the pool raised by $0.494: a $1.50 cap, never the $1.20 the cap less what was spent would say.
  const options = (cap) => ({ capUsd: () => cap, modelOf: () => NEON, keyGrows: () => true, allowances: () => [{ provider: "computer", usd: 0.3 }] });
  const park = await parksOnce(options, 1, { ...asked, spentUsd: 0.6 });
  assert.equal(park.pending.least_cap_usd, 1.5);
  assert.ok(Math.abs(park.pending.needs_usd - 0.594) < 1e-6, JSON.stringify(park.pending));
  assert.deepEqual(park.pending.allowance, { provider: null, allowance_left_usd: null, pool_left_usd: 0.1 });
  assert.match(park.words, /the run's remaining budget can't cover this request: it has \$0\.10 left, and the next step needs at least \$0\.60\. Raise the cap to at least \$1\.50/);
});

test("a cut by the model key alone parks once: the least cap grows the key by what the whole ask lacks, said in the key's words", async () => {
  // $3 cap, $1 spent: the cap has $2 left. The key ($1.30, grown with each raise by what the raise adds) has $0.30 left,
  // less than the whole ask ($0.594): the least cap gives the key the $0.294 it lacks, $3.30, never $3.01.
  const options = (cap) => ({ capUsd: () => cap, modelOf: () => NEON, modelKeyUsd: () => 1.3 + (cap - 3), keyGrows: () => true });
  const park = await parksOnce(options, 3, { ...asked, spentUsd: 1 });
  assert.equal(park.pending.least_cap_usd, 3.3);
  assert.match(park.words, /budget for model requests \(\$1\.30\) has \$0\.30 left/);
  assert.match(park.words, /Raise the cap to at least \$3\.30 to continue/);
  assert.doesNotMatch(park.words, /of its \$3 cap/, "the cap has room: its words never blame it");
});

for (const rate of [2, 0.5]) test(`a cut by the model key on a run with rates parks once: a raise grows the key by what it adds, whatever the rates (cap rate ${rate}, key rate 1)`, async () => {
  // $3 cap; a provider dollar counts $${rate} against the cap and $1 against the key. A raise of the run's budgets grows the
  // key by the same dollars (serve's run limits: the key is their other_usd and the allowances billed on it). The key
  // ($0.30) has $0.10 left after $0.20 spent, less than the whole ask ($0.594): it lacks $0.494, so the least cap is
  // $3.50 at either rate, never $3.99 (more than it needs at 2) or $3.25 (parked again at 0.5).
  const options = (cap) => ({ capUsd: () => cap, modelOf: () => NEON, rateOf: () => rate, keyRateOf: () => 1, modelKeyUsd: () => 0.3 + (cap - 3), keyGrows: () => true });
  const park = await parksOnce(options, 3, { ...asked, spentUsd: 0.2 });
  assert.equal(park.pending.least_cap_usd, 3.5);
  assert.match(park.words, /budget for model requests \(\$0\.30\) has \$0\.10 left/);
});

test("a request only its model key cuts, with room left on the cap, parks for the raise; without a host that grows it, sent at the key's output", async () => {
  // $3 cap, $1 spent, the key $1.30: the cap would send the whole ask, the key alone cuts it.
  const judge = (grows) => beforeRequestOf({ capUsd: () => 3, modelOf: () => NEON, modelKeyUsd: () => 1.3, keyGrows: () => grows })({ ...asked, spentUsd: 1 });
  const capped = await beforeRequestOf({ capUsd: () => 3, modelOf: () => NEON, keyGrows: () => true })({ ...asked, spentUsd: 1 });
  assert.equal(capped.outputTokensMax, asked.outputTokensAsked, "the cap alone sends it whole");
  const sent = await judge(false);
  assert.ok(!("refuse" in sent) && sent.outputTokensMax < asked.outputTokensAsked, `the key cuts it: ${JSON.stringify(sent)}`);
  const room = await judge(true);
  assert.equal(room.forGood, false, `the key's cut parks it: ${JSON.stringify(room)}`);
  assert.match(room.refuse, /budget for model requests/, room.refuse);
});

test("a cut whose least cap is past the host's ceiling is sent cut as before: no park the host could not answer", async () => {
  // $1 cap, $0.90 spent: the whole ask needs a $1.50 cap. A host whose ceiling is $1.20 could never raise to it.
  const judge = (ceiling) => beforeRequestOf({ capUsd: () => 1, modelOf: () => NEON, keyGrows: (least) => least === undefined || least <= ceiling })({ ...asked, spentUsd: 0.9 });
  const sent = await judge(1.2);
  assert.ok(!("refuse" in sent), `sent: ${JSON.stringify(sent)}`);
  assert.ok(sent.outputTokensMax < asked.outputTokensAsked && sent.capCut, `cut at the cap, as before: ${JSON.stringify(sent)}`);
  const room = await judge(2);
  assert.equal(room.forGood, false, `under a $2 ceiling, parked: ${JSON.stringify(room)}`);
  assert.equal(room.figures.leastCapUsd, 1.5);
});

test("a request sized to its harness's output share is sent cut under a ceiling as before: a raise grows its share too, so a park would repeat", async () => {
  // One request in flight at a time, a side request's 4,096 tokens and a $0.25 keep-back beside it: the share's whole ask
  // grows with each raise, so the least cap of one park ($1.19) would only park it again ($1.38).
  const share = { inFlight: 1, least: 1_024, most: 65_535, beside: 4_096 };
  const sent = await beforeRequestOf({ capUsd: () => 1, modelOf: () => NEON, keyGrows: () => true, keepBackUsd: () => 0.25 })({ ...asked, spentUsd: 0, outputTokensAsked: 65_536, outputShare: share });
  assert.ok(!("refuse" in sent), `sent, never parked: ${JSON.stringify(sent)}`);
  assert.ok(sent.outputTokensMax < 65_535, `cut, as with no ceiling: ${sent.outputTokensMax}`);
});

test("a keep-back that cannot fit beside even the least output is not added to the least cap: the rule sends the whole ask without it", async () => {
  // $1 cap, $0.60 spent, a $0.60 keep-back: at a $1.20 cap, $0.60 is left, less than the least output and the keep-back,
  // so the rule spends what is left without it and sends the whole ask ($0.594): $1.20, never $1.80 (past the ceiling).
  const options = (cap) => ({ capUsd: () => cap, modelOf: () => NEON, keyGrows: (least) => least === undefined || least <= 1.2, keepBackUsd: () => 0.6 });
  const park = await parksOnce(options, 1, { ...asked, spentUsd: 0.6 });
  assert.equal(park.pending.least_cap_usd, 1.2);
});

test("a request its client asks again with more input parks for the cap that sends the larger ask whole, and past the ceiling is sent cut", async () => {
  // $1 cap, $0.60 spent: the request alone needs $1.20; asked again with 20,000 more input tokens ($0.66 whole), $1.26.
  const judge = (ceiling) => beforeRequestOf({ capUsd: () => 1, modelOf: () => NEON, keyGrows: (least) => least === undefined || least <= ceiling })({ ...asked, spentUsd: 0.6, inputTokensAgain: 20_000 });
  const room = await judge(2);
  assert.equal(room.figures?.leastCapUsd, 1.26, `the larger ask's least cap: ${JSON.stringify(room)}`);
  const sent = await judge(1.25);
  assert.ok(!("refuse" in sent), `under a $1.25 ceiling the larger ask is never sent whole: sent cut, never parked at $1.20: ${JSON.stringify(sent)}`);
  assert.ok(sent.outputTokensMax < asked.outputTokensAsked && sent.capCut, JSON.stringify(sent));
});

for (const keyLeft of [0.1, 0.05]) test(`a keep-back judged at the key's least cap, where it fits, parks once (key left $${keyLeft})`, async () => {
  // $1 cap, $0.60 spent, a $0.60 keep-back; the key (grown by what each raise adds) has $${keyLeft} left. The key needs a
  // $1.50 cap (or more) for the whole ask, and there the keep-back fits beside the least output, so the rule keeps it
  // free: the least cap holds the whole ask and the keep-back, $1.80, never $1.50 and then $1.80.
  const options = (cap) => ({ capUsd: () => cap, modelOf: () => NEON, modelKeyUsd: () => 0.6 + keyLeft + (cap - 1), keyGrows: () => true, keepBackUsd: () => 0.6 });
  const park = await parksOnce(options, 1, { ...asked, spentUsd: 0.6 });
  assert.equal(park.pending.least_cap_usd, 1.8);
});

test("a request under its least output parks once, for the cap that sends its whole ask, never first for its least", async () => {
  // $1 cap, $0.95 spent: $0.05 is less than the least output ($0.083). Refused for the least alone ($1.04), it would be
  // cut there and parked again for its whole ask ($1.55).
  const park = await parksOnce((cap) => ({ capUsd: () => cap, modelOf: () => NEON, keyGrows: () => true }), 1, { ...asked, spentUsd: 0.95 });
  assert.equal(park.pending.least_cap_usd, 1.55);
});

test("a request under its least output on the model key parks once, for the cap that gives the key the whole ask", async () => {
  // $3 cap, $1 spent, the key (grown by what each raise adds) $1.05: $0.05 left, less than the least output.
  const options = (cap) => ({ capUsd: () => cap, modelOf: () => NEON, modelKeyUsd: () => 1.05 + (cap - 3), keyGrows: () => true });
  const park = await parksOnce(options, 3, { ...asked, spentUsd: 1 });
  assert.equal(park.pending.least_cap_usd, 3.55);
});

test("a request under its least output whose whole ask is past the ceiling is refused for its least, as before", async () => {
  // $1 cap, $0.95 spent, a $1.20 ceiling: the whole ask needs $1.55, so the refusal names the least's $1.04.
  const room = await beforeRequestOf({ capUsd: () => 1, modelOf: () => NEON, keyGrows: (least) => least === undefined || least <= 1.2 })({ ...asked, spentUsd: 0.95 });
  assert.equal(room.forGood, false, JSON.stringify(room));
  assert.equal(room.figures.leastCapUsd, 1.04);
});

/** A model whose whole ask is mostly output: $30 a million output tokens, input free, a 70,000-token ceiling. */
const WIDE = Object.freeze({ id: "wide", api: "openai-responses", price: { input: 0, output: 30, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 70_000 });

test("the raise a park under a ceiling suggests sends the whole ask: never below its least cap", async () => {
  // $100 cap, its key $0.05, nothing spent: the whole ask ($2.10) needs the key grown by $2.05, a $102.05 cap. The
  // suggestion by its need alone would be $101, which leaves the key short and parks the run again.
  const request = { ...asked, model: WIDE.id, inputTokensMax: 1_000, outputTokensAsked: 70_000, outputTokensLeast: 1_024, spentUsd: 0 };
  const room = await beforeRequestOf({ capUsd: () => 100, modelOf: () => WIDE, modelKeyUsd: () => 0.05, keyGrows: () => true })(request);
  assert.equal(room.forGood, false, JSON.stringify(room));
  const park = parkOf({ message: room.refuse, forGood: room.forGood, figures: room.figures }, 100);
  assert.equal(park.pending.least_cap_usd, 102.05);
  assert.equal(park.pending.suggested_cap_usd, 102.05, `the least cap itself, never a whole dollar past it: ${JSON.stringify(park.pending)}`);
  assert.equal(park.pending.whole_ask, true, "the park says its least cap sends a cut request whole");
});

test("a park with no ceiling suggests the raise it always did", async () => {
  // A run with allowances parked at its least, no ceiling: its suggestion is the need's alone, as before this change.
  const options = { capUsd: () => 100, modelOf: () => NEON, allowances: () => [{ provider: "computer", usd: 99.5 }] };
  const room = await beforeRequestOf(options)({ ...asked, spentUsd: 0.45 });
  const park = parkOf({ message: room.refuse, forGood: room.forGood, figures: room.figures }, 100);
  const { suggestedRaise } = await import("../dist/kernel/cap/index.js");
  assert.equal(park.pending.suggested_cap_usd, suggestedRaise(100, room.figures.spentUsd + (room.figures.heldUsd ?? 0), room.figures.needsUsd));
  assert.equal("whole_ask" in park.pending, false);
});

test("a host note that would cut a request that fits whole without it parks for the cap that sends both whole, under a ceiling that reaches it", async () => {
  // $1 cap, $0.40 spent: the request alone ($0.594) fits whole; with a host note's 3,000 tokens ($0.604) it would be cut.
  const noted = { ...asked, spentUsd: 0.4, noted: true, inputTokensMaxWithoutNote: 20_000, inputTokensMax: 23_000 };
  const options = (ceiling) => (cap) => ({ capUsd: () => cap, modelOf: () => NEON, keyGrows: (least) => least === undefined || least <= ceiling });
  const park = await parksOnce(options(2), 1, noted);
  assert.equal(park.pending.least_cap_usd, 1.01);
  const raised = await beforeRequestOf(options(2)(1.01))(noted);
  assert.ok(!raised.withoutNote, `raised, sent whole with its note: ${JSON.stringify(raised)}`);
  // A ceiling that cannot reach it: the note is kept at a shortened output, as with no ceiling.
  const plain = await beforeRequestOf({ capUsd: () => 1, modelOf: () => NEON })(noted);
  const under = await beforeRequestOf(options(1.005)(1))(noted);
  assert.ok(!plain.withoutNote && plain.outputTokensMax < asked.outputTokensAsked, JSON.stringify(plain));
  assert.deepEqual(JSON.parse(JSON.stringify(under)), JSON.parse(JSON.stringify(plain)), "the same request as with no ceiling");
});

test("a request already cut without the server's note parks once, for the cap that sends it whole with the note", async () => {
  // $1 cap, $0.60 spent: the request alone needs $1.20, with its note's 3,000 tokens $1.21. Parked at $1.20, it would be
  // cut again with the note there and parked again.
  const noted = { ...asked, spentUsd: 0.6, noted: true, inputTokensMaxWithoutNote: 20_000, inputTokensMax: 23_000 };
  const options = (cap) => ({ capUsd: () => cap, modelOf: () => NEON, keyGrows: () => true });
  const park = await parksOnce(options, 1, noted);
  assert.equal(park.pending.least_cap_usd, 1.21);
  const raised = await beforeRequestOf(options(1.21))(noted);
  assert.ok(!raised.withoutNote, `sent whole with its note: ${JSON.stringify(raised)}`);
});

for (const outstanding of [true, false]) test(`a protected turn ${outstanding ? "whose usage cut is outstanding (no raise can be offered) sends a cut step cut, as with no ceiling" : "with nothing outstanding still parks a cut step under a ceiling"}`, async () => {
  // A $1 cap, $0.60 of it the turn's: $0.40 left, the whole ask $0.594. A turn with a reservation it has not read back
  // (raiseUnavailable) cannot be offered a raise: a refusal for room there is an error, never a park.
  const turnBudget = async () => ({ guardUsd: 2, spentUsd: 0.6, earlierUsd: 0, heldUsd: 0, earlierHeldUsd: 0, ...(outstanding ? { raiseUnavailable: () => new Error("usage cut unavailable") } : {}) });
  const run = (grows) => runCap({ sessions: memorySessionStore(), capUsd: () => 1, modelOf: (id) => (id === NEON.id ? NEON : undefined), turnBudget, ...(grows ? { keyGrows: () => true } : {}), waitStallMs: 60_000 });
  const request = { ...asked, key: "chat", label: "chat", spentUsd: 0 };
  const plain = await run(false).before(request);
  assert.ok(plain && !("refuse" in plain) && plain.outputTokensMax < asked.outputTokensAsked, `with no ceiling, sent cut: ${JSON.stringify(plain)}`);
  if (outstanding) {
    const ceiled = await run(true).before(request);
    assert.deepEqual(JSON.parse(JSON.stringify(ceiled)), JSON.parse(JSON.stringify(plain)), "the same cut step as with no ceiling");
  } else {
    const parked = await run(true).before(request);
    assert.ok(parked && "refuse" in parked && parked.forGood === false && parked.figures?.wholeAsk, JSON.stringify(parked));
  }
});

for (const mark of ["side", "unanswered", undefined]) test(`under a ceiling, ${mark ? `a ${mark} request (no answer of the turn) is sent cut as with no ceiling, never parking the run` : "the turn's own answering request still parks"}`, async () => {
  // $1 cap, $0.60 spent: $0.40 left, the whole ask $0.594. A title or a summary cut there never ends the turn.
  const request = { ...asked, spentUsd: 0.6, ...(mark ? { [mark]: true } : {}) };
  const plain = await beforeRequestOf({ capUsd: () => 1, modelOf: () => NEON })(request);
  const ceiled = await beforeRequestOf({ capUsd: () => 1, modelOf: () => NEON, keyGrows: () => true })(request);
  assert.ok(!("refuse" in plain) && plain.outputTokensMax < asked.outputTokensAsked, JSON.stringify(plain));
  if (mark) assert.deepEqual(JSON.parse(JSON.stringify(ceiled)), JSON.parse(JSON.stringify(plain)), "the same cut request as with no ceiling");
  else assert.ok("refuse" in ceiled && ceiled.forGood === false && ceiled.figures?.wholeAsk, JSON.stringify(ceiled));
});
