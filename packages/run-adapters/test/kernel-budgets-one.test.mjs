// A run with no `limits` has one budget, `other`, equal to its cap: every step draws on it, whoever charges it and
// whatever it is, and it admits, clamps and refuses exactly as the cap's one rule does, in the same words and figures.
// Each case below is a request and a state from the cap's own tests, judged both ways.
import assert from "node:assert/strict";
import { test } from "node:test";
import { budgetLinesOf, BudgetBook, capRule, CapRefused, createCap, drawsOf, judgeBudgets, parkOf } from "../dist/kernel/cap/index.js";
import { FREE, GPT, SONNET, UNPRICED } from "./kernel-cap-support.mjs";

const SOL = Object.freeze({ id: "gpt-6.1-sol", api: "openai-responses", price: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 }, outputCeiling: 128_000, reasoning: true });
const PLAN = Object.freeze({ id: "gpt-plan", api: "openai-codex-responses", price: { input: 1.25, output: 10 }, outputCeiling: 128_000, plan: true });
const NO_CEILING = Object.freeze({ id: "open-ended", api: "openai-completions", price: { input: 1, output: 2 }, outputCeiling: null });

const model = (id, m, inputTokens, outputAsked, extra = {}) => ({ kind: "model", id, model: m, inputTokens, ...(outputAsked === undefined ? {} : { outputAsked }), ...extra });
const tool = (id, holdUsd, extra = {}) => ({ kind: "tool", id, name: "Firecrawl's scrape", holdUsd, basis: "its quote", ...extra });

const REQUESTS = [
  model("sonnet-small", SONNET, 10_000, 4_096),
  model("sonnet-whole", SONNET, 10_000, 64_000),
  model("sonnet-least", SONNET, 10_000, 4_096, { outputTokensLeast: 3_000 }),
  model("sonnet-thinking", SONNET, 20_000, 32_000, { thinkingBudget: 16_000 }),
  model("sonnet-fee", SONNET, 5_000, 2_000, { feeUsd: 0.01 }),
  model("sonnet-no-ask", SONNET, 5_000, undefined),
  model("sonnet-side", SONNET, 2_000, 1_000, { side: true }),
  model("sol-codex", SOL, 52_000, 32_000, { outputTokensLeast: 3_072 }),
  model("gpt", GPT, 100_000, 8_000),
  model("free", FREE, 4_000, 4_096),
  model("plan", PLAN, 50_000, 32_000),
  model("unpriced", UNPRICED, 1_000, 1_000),
  model("unmeasured", SONNET, undefined, 4_096),
  model("no-ceiling", NO_CEILING, 1_000, undefined),
  tool("tool-whole", 0.05),
  tool("tool-big", 9.9),
  tool("tool-least", 9.9, { least: { usd: 0.00099, basis: "one page" } }),
  tool("tool-free", 0),
  tool("tool-nan", Number.NaN),
  tool("tool-negative", -1),
];
const STATES = [
  { capUsd: 20, spentUsd: 0, heldUsd: 0 },
  { capUsd: 1, spentUsd: 0, heldUsd: 0 },
  { capUsd: 0.7, spentUsd: 0.03, heldUsd: 0, keepUsd: 0.2 },
  { capUsd: 0.5, spentUsd: 0.1, heldUsd: 0.05, keepUsd: 10 },
  { capUsd: 0.2, spentUsd: 0.05, heldUsd: 0.1 },
  { capUsd: 0.1, spentUsd: 0, heldUsd: 0 },
  { capUsd: 0.05, spentUsd: 0, heldUsd: 0 },
  { capUsd: 0.06, spentUsd: 0.04, heldUsd: 0.015 },
  { capUsd: 1, spentUsd: 1, heldUsd: 0 },
  { capUsd: 1, spentUsd: 1.5, heldUsd: 0 },
  { capUsd: 1, spentUsd: 0.5, heldUsd: 0.6 },
  { capUsd: 1, spentUsd: null, heldUsd: 0 },
  { capUsd: 1, spentUsd: 0, heldUsd: null },
  { capUsd: 1, spentUsd: Number.NaN, heldUsd: 0 },
  { capUsd: 0, spentUsd: 0, heldUsd: 0 },
];
/** Whoever charges a step and whatever it is: with no limits, all of it is the one budget's. */
const STEPS = [{}, { tool: "compute", chargedBy: "daytona" }, { tool: "browser", chargedBy: "browserbase" }, { chargedBy: "anthropic" }, { tool: "web_search", chargedBy: "parallel" }];

/** A verdict as a test compares it: an admission's figures (and what a stop counts at, at a few points), or a refusal's
 *  class, words, finality and figures. */
function verdictOf(judge) {
  try {
    const judged = judge();
    const { stoppedUsd, draws: _draws, ...rest } = judged;
    return { admitted: rest, stopped: [0, 100, 1_000, 1e9].map((n) => stoppedUsd(n)) };
  } catch (error) {
    if (!(error instanceof CapRefused)) return { threw: String(error) };
    return { refused: error.message, forGood: error.forGood, spentUsd: error.spentUsd, figures: error.figures ?? null, code: error.code };
  }
}

test("every request in every state, under one budget, is judged as the cap's one rule judges it", () => {
  let compared = 0;
  for (const request of REQUESTS) {
    for (const state of STATES) {
      const today = verdictOf(() => capRule.judge(request, state));
      const lines = [{ budget: "other", limitUsd: state.capUsd, spentUsd: state.spentUsd, heldUsd: state.heldUsd }];
      for (const step of STEPS) {
        const budgeted = verdictOf(() => judgeBudgets(request, lines, step, state.keepUsd));
        assert.deepEqual(budgeted, today, `${request.id} at ${JSON.stringify(state)}, step ${JSON.stringify(step)}`);
        compared++;
      }
    }
  }
  assert.equal(compared, REQUESTS.length * STATES.length * STEPS.length);
});

test("no limits: one budget, other, at the cap, and every step draws on it alone", () => {
  assert.deepEqual(budgetLinesOf(undefined, 5), [{ budget: "other", limitUsd: 5, spentUsd: 0, heldUsd: 0 }]);
  const lines = budgetLinesOf(undefined, 5);
  for (const step of STEPS) assert.deepEqual(drawsOf(lines, step, 1.25), [{ budget: "other", usd: 1.25 }], JSON.stringify(step));
  // An admission's draws are its hold's.
  const judged = judgeBudgets(tool("t", 0.4), lines, { tool: "compute", chargedBy: "daytona" });
  assert.deepEqual(judged.draws, [{ budget: "other", usd: 0.4 }]);
});

test("with limits, the lines are each allowance, then time, then other, at their figures", () => {
  assert.deepEqual(budgetLinesOf({ timeUsd: 1, otherUsd: 0, allowances: [{ provider: "daytona", usd: 2 }] }, 3), [
    { budget: { allowance: "daytona" }, limitUsd: 2, spentUsd: 0, heldUsd: 0 },
    { budget: "time", limitUsd: 1, spentUsd: 0, heldUsd: 0 },
    { budget: "other", limitUsd: 0, spentUsd: 0, heldUsd: 0 },
  ]);
});

test("a run of steps on one budget admits, settles and refuses as the cap's own ledger does", async () => {
  // The same steps on the cap's ledger (createCap) and on a book of one budget: each admission's figures and each
  // refusal's words alike, and what each has spent and holds after every step.
  const cap = createCap({ capUsd: () => 0.3 });
  const book = new BudgetBook(budgetLinesOf(undefined, 0.3));
  const steps = [
    { admit: model("a", SONNET, 10_000, 4_096) },
    { admit: tool("b", 0.05) },
    { admit: model("c", SONNET, 10_000, 64_000) },
    { admit: model("d", SONNET, 10_000, 4_096) },
    { settle: "a", ended: { end: "answered", usd: 0.02 } },
    { settle: "b", ended: { end: "charged", usd: null } },
    { admit: tool("e", 0.5, { least: { usd: 0.01, basis: "one page" } }) },
    { settle: "c", ended: { end: "charged", usd: 0.1 } },
    { admit: model("f", SONNET, 10_000, 64_000) },
    { settle: "e", ended: { end: "charged", usd: 0.001 } },
    { admit: model("g", GPT, 1_000, 1_000) },
  ];
  const step = { tool: "compute", chargedBy: "daytona" };
  for (const one of steps) {
    if (one.admit) {
      const today = await cap.admit(one.admit).then((admitted) => ({ held: admitted.heldUsd, out: admitted.outputTokensMax ?? null }), (error) => ({ refused: error.message, figures: error.figures }));
      const budgeted = (() => {
        try {
          const held = book.hold(one.admit.id, one.admit, step);
          return { held: held.heldUsd, out: held.outputTokensMax ?? null };
        } catch (error) {
          return { refused: error.message, figures: error.figures };
        }
      })();
      assert.deepEqual(budgeted, today, `admit ${one.admit.id}`);
    } else {
      const today = await cap.settle(one.settle, one.ended);
      const usd = one.ended.end === "charged" ? one.ended.usd : one.ended.usd;
      book.book(one.settle, usd);
      const [line] = book.lines();
      assert.ok(Math.abs(line.spentUsd - cap.spentUsd()) < 1e-12, `spent after ${one.settle}: ${line.spentUsd} vs ${cap.spentUsd()} (${today})`);
    }
    const [line] = book.lines();
    assert.ok(Math.abs(line.heldUsd - cap.heldUsd()) < 1e-12, `held after ${JSON.stringify(one)}: ${line.heldUsd} vs ${cap.heldUsd()}`);
  }
});

test("a refusal under one budget parks the run as it does today: the same pending, no budgets named", () => {
  const lines = [{ budget: "other", limitUsd: 0.06, spentUsd: 0.04, heldUsd: 0.015 }];
  const request = model("r", SONNET, 10_000, 4_096);
  const today = (() => { try { capRule.judge(request, { capUsd: 0.06, spentUsd: 0.04, heldUsd: 0.015 }); } catch (error) { return error; } })();
  const budgeted = (() => { try { judgeBudgets(request, lines, {}); } catch (error) { return error; } })();
  assert.deepEqual(parkOf(budgeted, 0.06), parkOf(today, 0.06));
  assert.equal("budgets" in parkOf(budgeted, 0.06).pending, false, "no budgets on a run with none");
});
