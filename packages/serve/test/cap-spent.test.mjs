// What a run's cap counts of its cost (`cost.cap_spent_usd`): the cost less what its jobs' final bills took off, in the
// cost's own dollars. Equal to the cost where no bill came in, null where the cost is, and in the plain case the figure
// the cap itself reads. No key, no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { billsOffOf, bookedCapSpend, capSpentCanFall, capSpentOf, runCostOf } from "../dist/runner/metrics.js";
import { agent, follow, serve } from "./support.mjs";

const at = (conversationId, records) => records.map(([kind, data]) => ({ kind, conversationId, data }));
/** A job without a price, counted at `limit`; `bill`: its final cost, once known. */
const job = (turn, limit, bill) => [
  ["runner.request", { turn, tool: "fal", heldUsd: limit, charged_by: "fal" }],
  ["runner.turn", { turn, usd: limit, bookedUsd: limit, awaitingCharge: { key: `job-${turn}` } }],
  ...(bill === undefined ? [] : [["runner.bill", { turn, key: `job-${turn}`, usd: bill }]]),
];
const step = (turn, usd) => [["runner.request", { turn, model: "m", heldUsd: 9 }], ["runner.turn", { turn, usd, bookedUsd: usd }]];
const read = (entries) => {
  const { usd } = runCostOf(entries);
  return { usd, cap: capSpentOf(usd, billsOffOf(entries)) };
};
const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);

test("with no bill it is the cost to the last digit, and what the cap counts", () => {
  const entries = [...at(1, [...step(1, 0.1), ...step(2, 0.2)]), ...at(2, job(1, 3))];
  const { usd, cap } = read(entries);
  assert.equal(cap, usd);
  assert.equal(billsOffOf(entries), 0);
  near(cap, bookedCapSpend(entries), "the cap's own count");
});

test("a bill takes off exactly the limit less the bill, and only once; one at or above the limit takes nothing", () => {
  for (const [bill, off] of [[0, 3], [0.5, 2.5], [2.999, 0.001], [3, 0], [7, 0]]) {
    const entries = [...at(1, step(1, 0.25)), ...at(2, [...job(1, 3, bill), ...job(2, 1)])];
    const { usd, cap } = read(entries);
    near(usd, 4.25, "the cost keeps the job at its limit");
    near(cap, 4.25 - off, `a bill of ${bill}`);
    near(cap, bookedCapSpend(entries), "the cap's own count");
    const twice = [...entries, ...at(2, [["runner.bill", { turn: 1, key: "job-1", usd: 0 }]])];
    near(read(twice).cap, cap, "the same bill again");
  }
});

test("a bill for another receipt takes nothing off", () => {
  const entries = at(2, [...job(1, 3), ["runner.bill", { turn: 1, key: "job-9", usd: 0 }]]);
  assert.deepEqual(read(entries), { usd: 3, cap: 3 });
});

test("a cost that is not known is no count either, however many bills are in", () => {
  const entries = [...at(1, [["runner.request", { turn: 1, model: "m" }], ["runner.turn", { turn: 1, usd: null, cut: true }]]), ...at(2, job(1, 3, 1))];
  assert.deepEqual(read(entries), { usd: null, cap: null });
  near(billsOffOf(entries), 2, "what the bill took off is known all the same");
});

test("a run's read says it on a run with a cap and never on one without; the capability names it", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t);
  assert.equal((await api("GET", "/capabilities")).body.budgets.cap_spent, true);
  assert.equal((await api("POST", "/agents", agent("counted"))).status, 201);
  const run = async (more) => {
    const created = await api("POST", "/agents/counted/runs", { input: { content: "Answer soon." }, ...more });
    assert.equal(created.status, 202, JSON.stringify(created.body));
    await follow(api, created.body.run_id, ["completed"]);
    return (await api("GET", `/runs/${created.body.run_id}`)).body.cost;
  };
  const capped = await run({ max_cost_usd: 2 });
  assert.ok("cap_spent_usd" in capped, JSON.stringify(capped));
  assert.equal(capped.cap_spent_usd, capped.usd);
  assert.equal(capped.cap_spent_can_fall, false);
  const uncapped = await run({});
  assert.ok(!("cap_spent_usd" in uncapped) && !("cap_spent_can_fall" in uncapped));
});

/** Entries in the order they were written; `root` ones are the run's, the rest its paid calls'. */
const written = (...entries) => entries.map(([kind, data], i) => ({ id: i + 1, kind, conversationId: String(kind).startsWith("runner.") ? 7 : 1, data }));
const HOLD = ["agentrun.turn.held", { text: "done" }];
test("a job counted now can still fall until its final bill, or the run's next rest, is on the record", () => {
  const [asked, booked] = job(1, 3);
  const later = job(2, 3);
  for (const [what, entries, can] of [
    ["no job", step(1, 1), false],
    ["a job sent and not booked yet", [asked], false],
    ["a job booked, the runner's note of it not written", [asked, booked], true],
    ["its turn over, the rest not written", [asked, booked, ["pi.assistant", {}]], true],
    ["its final bill in", job(1, 3, 1), false],
    ["the rest written", [asked, booked, HOLD], false],
    ["the rest written while the job was out", [asked, HOLD, booked], false],
    ["a bill that came too late to count, no rest since", [asked, booked, ["runner.bill", { turn: 1, key: "job-1", usd: 1, late: true }]], true],
    ["one billed, one open", [...job(1, 3, 1), ...later], true],
    ["a job sent after the rest", [asked, booked, HOLD, ...later], true],
    ["a job counted at nothing", job(1, 0), false],
    ["a job at a known price", [asked, ["runner.turn", { turn: 1, usd: 3, bookedUsd: 3, awaitingCharge: { key: "job-1", ceilingUsd: 3 } }]], false],
    ["another provider's open charge", [["runner.request", { turn: 1, tool: "monid", heldUsd: 3, charged_by: "monid" }], booked], false],
  ]) assert.equal(capSpentCanFall(written(...entries)), can, what);
});
