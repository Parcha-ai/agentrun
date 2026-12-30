// The budget card of a run parked at its cap (run-view.ts budgetOf), under the one worst-case cap: it carries no
// overshoot bound, since a request held at its worst case has none to pass the cap by, and a figure of nothing reads 0,
// never -0, which the card would print as "-0".
import assert from "node:assert/strict";
import { test } from "node:test";
import { budgetOf, micro } from "../dist/run-view.js";

const run = { meta: { max_cost_usd: 0.05 }, rows: [], updatedAt: new Date(0).toISOString() };
const park = (pending) => ({ id: 7, kind: "agentrun.budget", data: { pending: { kind: "budget", cap_usd: 0.05, ...pending }, words: "The run's next request could cost up to $0.06." } });

test("a parked run's budget card carries no overshoot bound, and nothing spent reads 0, never -0", () => {
  const card = budgetOf([park({ spent_usd: 0, needs_usd: 0.06 })], run);
  assert.equal("overshoot_bound_usd" in card, false, JSON.stringify(card));
  assert.ok(Object.is(card.spent_usd, 0), `spent_usd is ${Object.is(card.spent_usd, -0) ? "-0" : card.spent_usd}`);
  assert.deepEqual([card.cap_usd, card.needs_usd], [0.05, 0.06], JSON.stringify(card));
});

test("a figure to a millionth rounds to the nearest millionth", () => {
  assert.equal(micro(0.0123451), 0.012345);
  assert.equal(micro(0.0123456), 0.012346);
  assert.equal(micro(0.012345), 0.012345, "a whole millionth stays as it is");
});

test("on a run with allowances, the budget card says what the refused step could draw, as the park recorded it", () => {
  const allowance = { provider: "monid", allowance_left_usd: null, pool_left_usd: 0 };
  const card = budgetOf([park({ spent_usd: 0.0017, needs_usd: 0.05, least_cap_usd: 15.05, allowance })], { ...run, meta: { max_cost_usd: 15 } });
  assert.deepEqual(card.allowance, allowance);
  assert.equal("allowance" in budgetOf([park({ spent_usd: 0, needs_usd: 0.06 })], run), false, "a park without it shows none");
});

test("the budget card says what the refused step needs by itself, where the park recorded it, and offers the same raise", () => {
  const figures = { spent_usd: 0.01, needs_usd: 0.06, least_cap_usd: 0.08 };
  const card = budgetOf([park({ ...figures, fresh_needs_usd: 0.1234567, work_needs_usd: 0.4 })], run);
  const without = budgetOf([park(figures)], run);
  assert.deepEqual(card, { ...without, fresh_needs_usd: 0.123457, work_needs_usd: 0.4 });
  assert.equal("fresh_needs_usd" in without, false);
  assert.equal("work_needs_usd" in without, false);
});

test("a park under a ceiling for the cap that sends a cut request whole offers a raise at least that cap", () => {
  // $100 cap, nothing spent, a $2.10 whole ask its model key lacked $2.05 for: the least cap is $102.05. The need's raise
  // alone would be $101, which leaves the key short and parks the run again.
  const parked = { ...run, meta: { max_cost_usd: 100 } };
  const figures = { cap_usd: 100, spent_usd: 0, needs_usd: 2.1, least_cap_usd: 102.05 };
  const card = budgetOf([park({ ...figures, whole_ask: true })], parked);
  assert.equal(card.suggested_cap_usd, 102.05, JSON.stringify(card));
  assert.equal("whole_ask" in card, false, "the mark is the park's, never the card's");
  // Any other park offers the need's raise alone, as before.
  assert.equal(budgetOf([park(figures)], parked).suggested_cap_usd, 101);
  // A need's raise past the least cap is kept as it was.
  assert.equal(budgetOf([park({ ...figures, needs_usd: 20, least_cap_usd: 120, whole_ask: true })], parked).suggested_cap_usd, 200);
});
