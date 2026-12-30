// What a refusal does to the run, and what a raise does. A refusal for room parks the run, unsent, with what it needs (its
// pending figures and the raise its words name); a refusal no raise could fix fails it. A raise is a number above the
// run's cap beyond a float's tail; the same raise again is a retry that changes nothing, and resumes the run once. A
// parked run raised goes on with one follow-up in the server's words.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CapRefused, capRule, checkRaise, followUpOf, parkOf, takeRaises } from "../dist/kernel/cap/index.js";
import { capOn, modelRequest, SONNET } from "./kernel-cap-support.mjs";

const refusedFor = async (capUsd, spentUsd = 0) => capOn(capUsd, { spentUsd }).cap.admit(modelRequest(SONNET, 10_000, 4_096)).catch((error) => error);

test("a refusal for room parks the run unsent, with pending (least, raise) in the refusal's words and no error", async () => {
  const refusal = await refusedFor(0.05, 0.01);
  assert.ok(refusal instanceof CapRefused && !refusal.forGood);
  const park = parkOf(refusal, 0.05);
  assert.equal(park.outcome, "parked");
  assert.equal(park.error, undefined);
  assert.deepEqual(park.pending, { kind: "budget", cap_usd: 0.05, spent_usd: 0.01, held_usd: 0, needs_usd: 0.05286, least_cap_usd: 0.07, suggested_cap_usd: 1 });
  assert.equal(park.words, refusal.message.replace(/^spend_cap_reached \(out of budget\): /, ""));
});

test("a park's pending says what was spent and what was held apart: a hold is never spend, and the raise covers both", () => {
  const refusal = new CapRefused("spend_cap_reached (out of budget): Not sent: no room", { forGood: false, spentUsd: 0.03, figures: { spentUsd: 0.03, heldUsd: 0.47, needsUsd: 0.1, leastCapUsd: 0.6 } });
  const { pending } = parkOf(refusal, 0.5);
  assert.deepEqual([pending.spent_usd, pending.held_usd, pending.needs_usd], [0.03, 0.47, 0.1]);
  // $0.03 + $0.47 + 10 x $0.10 = $1.50: the next dollar up.
  assert.equal(pending.suggested_cap_usd, 2);
});

test("a park's pending names no bound: a refused step's need is its worst case, so nothing could pass it", () => {
  const refusal = new CapRefused("spend_cap_reached (out of budget): Not sent: the next step needs more", { forGood: false, spentUsd: 0.1, figures: { spentUsd: 0.1, needsUsd: 0.2, leastCapUsd: 0.31 } });
  const pending = parkOf(refusal, 0.25).pending;
  assert.equal("bound_usd" in pending, false, JSON.stringify(pending));
  assert.deepEqual([pending.needs_usd, pending.least_cap_usd], [0.2, 0.31]);
});

test("a park's pending says what the step needs by itself, its input uncached: never under its need, and only when that is known", async () => {
  const pendingOf = async (extra) => {
    const refusal = await capOn(0.05, { spentUsd: 0.04 }).cap.admit(modelRequest(SONNET, 10_000, 4_096, extra)).catch((error) => error);
    return parkOf(refusal, 0.05).pending;
  };
  const known = await pendingOf({ alone: { inputTokensMax: 30_000 } });
  // 10,000 and 30,000 tokens at the cache-write rate, beside the same 1,024-token answer.
  assert.deepEqual([known.needs_usd, known.fresh_needs_usd], [0.05286, 0.12786]);
  const lower = await pendingOf({ alone: { inputTokensMax: 5_000 } });
  assert.equal(lower.fresh_needs_usd, lower.needs_usd, "a count under its bound says its need");
  const answer = await pendingOf({ outputTokensLeast: 1_024, alone: { inputTokensMax: 10_000, outputTokensLeast: 4_096 } });
  assert.deepEqual([answer.needs_usd, answer.fresh_needs_usd], [0.05286, 0.09894], "and the answer's least by itself");
  const cached = await pendingOf({ alone: { inputTokensMax: 10_000 }, cachedInputTokens: 9_000 });
  assert.ok(cached.needs_usd < 0.05286 && cached.fresh_needs_usd === 0.05286, JSON.stringify(cached));
  assert.equal("fresh_needs_usd" in (await pendingOf({})), false);
  // It sizes nothing: the least cap and the raise offered are the same with it as without.
  assert.ok(known.work_needs_usd >= known.fresh_needs_usd);
  assert.equal("work_needs_usd" in (await pendingOf({})), false);
  const { fresh_needs_usd: _fresh, work_needs_usd: _work, ...rest } = known;
  assert.deepEqual(rest, await pendingOf({}));
});

test("a park emits the refusal as a pause event, not an error", async () => {
  const park = parkOf(await refusedFor(0.05), 0.05);
  assert.equal(park.event.kind, "pause");
  assert.match(park.event.text, /^Not sent: the next step needs at least \$0\.06/);
});

test("a parked run's next step stays refused until the cap is raised, then goes", async () => {
  let capUsd = 0.05;
  const { cap } = capOn(() => capUsd);
  await assert.rejects(cap.admit(modelRequest(SONNET, 10_000, 4_096)), CapRefused);
  await assert.rejects(cap.admit(modelRequest(SONNET, 10_000, 4_096)), CapRefused, "no message moves it");
  capUsd = 0.1;
  await cap.admit(modelRequest(SONNET, 10_000, 4_096));
});

test("a refusal for good fails the run, never parks it", async () => {
  const forGood = await capOn(1).cap.admit(modelRequest({ ...SONNET, outputCeiling: null }, 10)).catch((error) => error);
  const park = parkOf(forGood, 1);
  assert.equal(park.outcome, "failed");
  assert.equal(park.error, forGood.message);
  assert.equal(park.pending, undefined);
  // For good, whatever figures it carries: no raise could send it.
  const withFigures = new CapRefused("spend_cap_reached: Not sent: no output ceiling", { forGood: true, spentUsd: 0.1, figures: { spentUsd: 0.1, needsUsd: 0.2, leastCapUsd: 0.31 } });
  assert.equal(parkOf(withFigures, 1).outcome, "failed");
});

test("a raise is checked: a number above the run's cap; none for a run with no cap or an ended run", () => {
  assert.match(checkRaise({ capUsd: undefined }, 5).refused, /no cap to raise/);
  assert.match(checkRaise({ capUsd: 1, final: true }, 5).refused, /ended/);
  assert.match(checkRaise({ capUsd: 1 }, Number.NaN).refused, /a number/);
  assert.match(checkRaise({ capUsd: 1 }, 0.5).refused, /A cap is only raised: name more than the run's \$1\./);
  assert.deepEqual(checkRaise({ capUsd: 1, pause: "p1" }, 2), { raised: true, resumes: true, pause: "p1" });
  assert.deepEqual(checkRaise({ capUsd: 1 }, 2), { raised: true, resumes: false }, "a working run holds it from its next paid step");
});

test("a cap a hair above the run's is no raise; a retry differing by a float's tail answers as the first", () => {
  assert.match(checkRaise({ capUsd: 1 }, 1 + 1e-12).refused, /only raised/);
  const after = { capUsd: 2, pause: undefined, lastRaise: { to: 2, pause: "p1" } };
  assert.deepEqual(checkRaise(after, 2 + 1e-12), { retry: true, resumed: true });
});

test("two raise commands resume once: the second is no raise", () => {
  const taken = takeRaises({ capUsd: 1, pause: "p1" }, [{ id: 1, usd: 2 }, { id: 2, usd: 2 }]);
  assert.equal(taken.capUsd, 2);
  assert.equal(taken.followUps, 1);
  assert.deepEqual(taken.results.map((r) => [r.id, r.raised ?? false, r.retry ?? false]), [[1, true, false], [2, false, true]]);
});

test("two raises before the run is claimed resume once, at the later cap", () => {
  const taken = takeRaises({ capUsd: 1, pause: "p1" }, [{ id: 1, usd: 2 }, { id: 2, usd: 3 }]);
  assert.equal(taken.capUsd, 3);
  assert.equal(taken.followUps, 1);
  assert.equal(taken.followUp.text, "The cap was raised to $3; continue the task.");
});

test("a retry of a raise after the run parked again under it is no raise: resumed false, still parked", () => {
  const parkedAgain = { capUsd: 2, pause: "p2", lastRaise: { to: 2, pause: "p1" } };
  assert.deepEqual(checkRaise(parkedAgain, 2), { retry: true, resumed: false });
});

test("a raise command not yet taken sends its follow-up once on the next claim; the same raise again changes nothing", () => {
  const first = takeRaises({ capUsd: 1, pause: "p1" }, [{ id: 7, usd: 5 }]);
  assert.equal(first.followUps, 1);
  const again = takeRaises({ capUsd: 5, lastRaise: { to: 5, pause: "p1" } }, [{ id: 8, usd: 5 }]);
  assert.equal(again.followUps, 0);
  assert.equal(again.capUsd, 5);
});

test("a parked run raised goes on: one follow-up in the server's words, under the new cap", () => {
  assert.deepEqual(followUpOf(1), { text: "The cap was raised to $1; continue the task.", author: "server", reason: "cap_raised" });
});

test("pending figures are to a millionth of a dollar", async () => {
  const park = parkOf(await refusedFor(0.05, 0.0123456789), 0.05);
  assert.equal(park.pending.spent_usd, 0.012346);
});

test("on a run with allowances, a park's pending says what the refused step could draw: its provider's allowance and the pool", async () => {
  // A paid call on a provider the run gives no allowance, with nothing left in the pool: a cap of $15 barely touched.
  const room = { provider: "monid", allowanceLeftUsd: null, poolLeftUsd: 0 };
  const refusal = await Promise.resolve()
    .then(() => capRule.judge({ kind: "tool", id: "call-1", name: "monid:exa/search", holdUsd: 0.05, basis: "its quote" }, { capUsd: 15, spentUsd: 0.0017, heldUsd: 0, room }))
    .catch((error) => error);
  assert.ok(refusal instanceof CapRefused && !refusal.forGood, String(refusal));
  const { pending } = parkOf(refusal, 15);
  assert.deepEqual(pending.allowance, { provider: "monid", allowance_left_usd: null, pool_left_usd: 0 });

  // openai past its allowance, the pool short of the request: each figure to a millionth, none below 0.
  const short = new CapRefused("spend_cap_reached (out of budget): Not sent: short", { forGood: false, spentUsd: 2.505, figures: { spentUsd: 2.505, heldUsd: 0, needsUsd: 2.0512, leastCapUsd: 5.55, allowance: { provider: "openai", allowanceLeftUsd: -0.0000001, poolLeftUsd: 1.5013999999999998 } } });
  assert.deepEqual(parkOf(short, 5).pending.allowance, { provider: "openai", allowance_left_usd: 0, pool_left_usd: 1.5014 });
});

test("a park on a run without allowances carries no allowance", async () => {
  const { pending } = parkOf(await refusedFor(0.05, 0.01), 0.05);
  assert.equal("allowance" in pending, false, JSON.stringify(pending));
});

test("a paid tool refusal has no work figure and a plan still admits the request at zero", async () => {
  const { cap } = capOn(0);
  const refused = await cap.admit({ kind: "tool", name: "read", id: "read", holdUsd: 1, basis: "one call" }).catch((error) => error);
  assert.equal("work_needs_usd" in parkOf(refused, 0).pending, false);
  const plan = await cap.admit(modelRequest({ ...SONNET, plan: true }, 100, 1024, { alone: { inputTokensMax: 100 } }));
  assert.equal(plan.heldUsd, 0);
  assert.equal("workNeedsUsd" in plan, false);
});

test("the displayed spend and hold leave room at the strict note threshold after rounding", async () => {
  const { cap } = capOn(0.05, { spentUsd: 0.01000049 });
  await cap.admit({ kind: "tool", name: "read", id: "held", holdUsd: 0.02000049, basis: "one call" });
  const request = modelRequest(SONNET, 10_000, 4_096, { cachedInputTokens: 9_000, alone: { inputTokensMax: 30_000 } });
  const refusal = await cap.admit(request).catch((error) => error);
  const p = parkOf(refusal, 0.05).pending;
  // $0.1125 uncached input plus $0.06144 output, three times. Both displayed amounts round down.
  assert.equal(p.work_needs_usd, 0.521821);
  const raised = capOn(p.spent_usd + p.held_usd + p.work_needs_usd, { spentUsd: 0.03000098 }).cap;
  assert.equal(raised.note(modelRequest(SONNET, 30_000, 4_096)), undefined);
});

test("a park covers the higher typical cost on either side of booking the request", () => {
  const model = { id: "faux", api: "openai-responses", price: { input: 0, output: 125 }, outputCeiling: 1_000 };
  const request = modelRequest(model, 0, 1_000, { alone: { inputTokensMax: 0 } });
  // The first answer sets the typical cost until the $0.125 request becomes the only warm answer.
  for (const [first, need] of [[0.02, 0.375], [0.25, 0.75]]) {
    const capUsd = first + 0.01;
    assert.throws(() => capRule.judge(request, { capUsd, spentUsd: first, heldUsd: 0, costs: [first] }), (error) => {
      assert.ok(error instanceof CapRefused);
      assert.equal(parkOf(error, capUsd).pending.work_needs_usd, need);
      return true;
    });
  }
});
