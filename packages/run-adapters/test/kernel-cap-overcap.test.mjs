// The over-cap row: a request's cost is booked once it answers, never clipped. A request is held at its worst case, a cache
// miss included, so only a charge past its hold (a hosted tool's usage-priced charge) can pass the cap. After the usage
// row that passes it, one row says by how much, in cents (a cap under a cent, to the decimals it takes); none at or under
// the cap, or with no cap or no known cost.
import assert from "node:assert/strict";
import { test } from "node:test";
import { overCapEnd, overCapFigures, overCapWords } from "../dist/kernel/cap/index.js";

test("the over-cap row follows the usage row once the booked cost passes the cap, saying by how much; none at or under it", () => {
  assert.equal(overCapWords(1.2345, 1), "Spent $1.23, $0.23 over the run's cap of $1");
  assert.equal(overCapWords(1, 1), undefined);
  assert.equal(overCapWords(0.5, 1), undefined);
  assert.equal(overCapWords(1.2, undefined), undefined, "no cap");
  assert.equal(overCapWords(null, 1), undefined, "no known cost");
});

test("no row excuses a spend past the cap as a cache miss: even a fraction of a cent counts", () => {
  assert.equal(overCapWords(0.5034, 0.5), "Spent $0.50, less than $0.01 over the run's cap of $0.50");
  assert.equal(overCapWords(0.12038, 0.1), "Spent $0.12, $0.02 over the run's cap of $0.10");
  assert.equal(overCapWords(0.53, 0.5), "Spent $0.53, $0.03 over the run's cap of $0.50");
});


test("a cap under a cent: the end and the row say spent, over and cap to the decimals the cap takes, never $0.01 three times", () => {
  assert.equal(overCapEnd(0.012, 0.005), "spend_cap_reached: The run cost $0.012, $0.007 over its cap of $0.005.");
  assert.equal(overCapWords(0.0052, 0.005), "Spent $0.005, less than $0.001 over the run's cap of $0.005");
  assert.equal(overCapWords(0.012, 0.005), "Spent $0.012, $0.007 over the run's cap of $0.005");
  assert.deepEqual(overCapFigures(0.0123, 0.0012), { spent: "$0.0123", over: "$0.0111", cap: "$0.0012" });
});

test("a cap of whole cents keeps its words in cents", () => {
  assert.equal(overCapEnd(0.7, 0.5), "spend_cap_reached: The run cost $0.70, $0.20 over its cap of $0.50.");
  assert.equal(overCapEnd(1.004, 1), "spend_cap_reached: The run cost $1, less than $0.01 over its cap of $1.");
  assert.equal(overCapEnd(0.012, 0.01), "spend_cap_reached: The run cost $0.01, less than $0.01 over its cap of $0.01.");
  assert.equal(overCapWords(1.2345, 1), "Spent $1.23, $0.23 over the run's cap of $1");
  // A cap a hair off whole cents (a rate's float) reads within 1% at cents, so it stays in cents.
  assert.deepEqual(overCapFigures(0.5, 0.38020940000000003), { spent: "$0.50", over: "$0.12", cap: "$0.38" });
});

test("exact sentences add up and upper bounds cover the real excess", () => {
  // Compare in hundred-thousandths of a dollar, the finest input in the table.
  const units = (usd) => Math.round(Number(usd) * 100000);
  for (const [cost, cap, unit] of [
    [1.2345, 1, 0.01], [0.12038, 0.1, 0.01], [1.004, 1, 0.01], [0.53, 0.5, 0.01],
    [1.0184, 1.0051, 0.01], [0.0052, 0.005, 0.001], [0.0123, 0.0012, 0.0001],
  ]) {
    for (const sentence of [overCapWords, overCapEnd]) {
      const exact = sentence(cost, cap);
      const [spent, over, limit] = [...exact.matchAll(/\$(\d+(?:\.\d+)?)/g)].map((match) => units(match[1]));
      assert.equal(limit, units(Math.round(cap / unit) * unit), exact);
      assert.equal(exact.includes("less than"), spent === limit, exact);
      assert.equal(over, spent === limit ? units(unit) : spent - limit, exact);
      const bound = sentence(cost, cap, true);
      const [most, excess] = [...bound.matchAll(/at most \$(\d+(?:\.\d+)?)/g)].map((match) => units(match[1]));
      assert.ok(most >= units(cost), bound);
      assert.ok(excess >= units(cost) - units(cap), bound);
      if (limit === units(cap)) assert.equal(excess, most - limit, bound);
    }
  }
});
