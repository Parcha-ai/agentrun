// The one rule over a run's budgets: a step is admitted only if every budget it draws on holds its share (its allowance
// first, the rest on its general budget), a model request's output is clamped to what those budgets have left between
// them, and a refusal names the budgets it could not fit, with the raise of the general budget that sends it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BudgetBook, budgetLinesOf, CapRefused, judgeBudgets, parkOf, roomFor } from "../dist/kernel/cap/index.js";
import { SONNET, usd } from "./kernel-cap-support.mjs";

const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);
const refusalOf = (judge) => {
  try {
    judge();
  } catch (error) {
    if (error instanceof CapRefused) return error;
    throw error;
  }
  assert.fail("admitted");
};
const line = (budget, limitUsd, spentUsd = 0, heldUsd = 0) => ({ budget, limitUsd, spentUsd, heldUsd });
const ANTHROPIC = { allowance: "anthropic" };
const DAYTONA = { allowance: "daytona" };
const model = (id, inputTokens, outputAsked) => ({ kind: "model", id, model: SONNET, inputTokens, outputAsked });

test("a model-heavy run with a Daytona allowance and $1 of other pauses at other, Daytona's allowance untouched", () => {
  const book = new BudgetBook(budgetLinesOf({ timeUsd: 0, otherUsd: 1, allowances: [{ provider: "daytona", usd: 2 }] }, 3));
  const step = { chargedBy: "anthropic" };
  let refusal;
  for (let k = 0; k < 100 && !refusal; k++) {
    try {
      const held = book.hold(`m${k}`, model(`m${k}`, 10_000, 4_096), step);
      book.book(`m${k}`, held.heldUsd);
    } catch (error) {
      refusal = error;
    }
  }
  assert.ok(refusal instanceof CapRefused, "refused within 100 requests");
  assert.match(refusal.message, /^spend_cap_reached \(out of budget\): Not sent: the \$1\.00 other budget (is used up|has \$0\.\d\d left)/, refusal.message);
  assert.doesNotMatch(refusal.message, /Daytona|time budget/, refusal.message);
  assert.match(refusal.message, /Raise the other budget to at least \$1\.\d\d to continue\./, refusal.message);
  const [daytona, time, other] = book.lines();
  assert.deepEqual([daytona.spentUsd, daytona.heldUsd], [0, 0], "Daytona's allowance untouched");
  assert.deepEqual([time.spentUsd, time.heldUsd], [0, 0]);
  assert.ok(other.spentUsd <= 1 && other.spentUsd > 0.9, `other spent to its limit: ${other.spentUsd}`);
  const parked = parkOf(refusal, 3);
  assert.equal(parked.outcome, "parked");
  assert.deepEqual(parked.pending.budgets.map((one) => one.budget), ["other"], "the pause carries the budget it stopped at");
  assert.ok(parked.pending.least_cap_usd > 3 && parked.pending.least_cap_usd < 3.1, `the least cap is the run's: ${parked.pending.least_cap_usd}`);
});

test("a model step charged by a provider with an allowance draws the allowance first, then spills to other", () => {
  const lines = [line(ANTHROPIC, 0.05), line("time", 0), line("other", 1)];
  const request = model("m", 10_000, 4_096);
  const judged = judgeBudgets(request, lines, { chargedBy: "anthropic" });
  const cost = usd(10_000, 3.75) + usd(4_096, 15);
  near(judged.heldUsd, cost, "held at its worst case");
  assert.deepEqual(judged.draws.map((draw) => draw.budget), [ANTHROPIC, "other"]);
  near(judged.draws[0].usd, 0.05, "the allowance first, all of it");
  near(judged.draws[1].usd, cost - 0.05, "the rest on other");
  // With room in the allowance for all of it, other is not drawn on.
  const roomy = judgeBudgets(request, [line(ANTHROPIC, 1), line("time", 0), line("other", 1)], { chargedBy: "anthropic" });
  assert.deepEqual(roomy.draws, [{ budget: ANTHROPIC, usd: roomy.heldUsd }]);
});

test("a model request is clamped to what its budgets have left between them, never to what another budget has", () => {
  // $0.03 left of the allowance and $0.07 of other: $0.10 between them buys 4,166 output tokens beside 10,000 in.
  const lines = [line(ANTHROPIC, 1, 0.97), line("time", 5), line("other", 1, 0.93)];
  const judged = judgeBudgets(model("m", 10_000, 64_000), lines, { chargedBy: "anthropic" });
  assert.equal(judged.outputTokensMax, 4_166);
  near(judged.heldUsd, usd(10_000, 3.75) + usd(4_166, 15), "held at that");
  near(roomFor(lines, { chargedBy: "anthropic" }), 0.1, "its room");
  near(roomFor(lines, { tool: "compute", chargedBy: "daytona" }), 5, "a computer step's room is time's");
});

test("a budget over its limit gives no room, and takes none from the allowance beside it", () => {
  // Time is $0.50 over (owed time); Daytona's allowance has $0.40: a $0.30 stretch fits it alone.
  const lines = [line(DAYTONA, 2, 1.6), line("time", 1, 1.5), line("other", 1)];
  const step = { tool: "compute", chargedBy: "daytona" };
  near(roomFor(lines, step), 0.4, "the allowance's room alone");
  const judged = judgeBudgets({ kind: "tool", id: "t", name: "daytona's computer time", holdUsd: 0.3, basis: "its next 300 s" }, lines, step);
  assert.deepEqual(judged.draws, [{ budget: DAYTONA, usd: 0.3 }]);
  const refused = refusalOf(() => judgeBudgets({ kind: "tool", id: "t", name: "daytona's computer time", holdUsd: 0.5, basis: "its next 300 s" }, lines, step));
  assert.equal(
    refused.message,
    "spend_cap_reached: Not sent: Daytona's $2.00 allowance and the $1.00 time budget have $0.40 left between them, and the next step, daytona's computer time, could cost up to $0.50 (its next 300 s). Raise the time budget to at least $1.60 to continue.",
  );
  assert.deepEqual(refused.figures.budgets, [line(DAYTONA, 2, 1.6), line("time", 1, 1.5)]);
  near(refused.figures.needsUsd, 0.5, "it needs its hold");
  near(refused.figures.leastCapUsd, 4.6, "the run's least cap: $4 and the $0.60 time is raised by");
  assert.deepEqual(refused.figures.raise, { budget: "time", toUsd: 1.6 });
});

test("the words when nothing is left: the budgets are used up, with what was spent and held of them", () => {
  const lines = [line(DAYTONA, 2, 1.9, 0.1), line("time", 1, 1), line("other", 1)];
  const refused = refusalOf(() => judgeBudgets(model("m", 10_000, 4_096), lines, { tool: "browser", chargedBy: "daytona" }));
  assert.equal(
    refused.message,
    "spend_cap_reached (out of budget): Not sent: Daytona's $2.00 allowance and the $1.00 time budget are used up: this run has spent $2.90 of them and holds $0.10 for steps still running, and the next step needs at least $0.06. Raise the time budget to at least $1.06 to continue.",
  );
  assert.equal(refused.forGood, false);
});

test("a refusal for good under limits names the run's cap, as today's words do", () => {
  const lines = [line(DAYTONA, 2, null), line("time", 1, 0), line("other", 1)];
  const refused = refusalOf(() => judgeBudgets({ kind: "tool", id: "t", name: "x", holdUsd: 0.1, basis: "q" }, lines, { tool: "compute", chargedBy: "daytona" }));
  assert.equal(refused.forGood, true);
  assert.match(refused.message, /its cap of \$4 cannot be kept/, refused.message);
});
