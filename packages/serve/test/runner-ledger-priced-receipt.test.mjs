// The runner's own ledger of a run's paid steps keeps a priced receipt (a step settled at a known charge, its ceiling that
// charge) beside the charge: a report of the units delivered lowers its tally once, never raises it, and a later claim of
// the run takes no second report.
import assert from "node:assert/strict";
import { test } from "node:test";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { runnerLedger } from "../dist/runner/runner-ledger.js";

const CHARGE = 2.292;
const RATE = CHARGE / 764;
const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);
const delivered = (units) => (unitUsd, _receipt, ceilingUsd) => ceilingUsd === undefined ? undefined : Math.min(ceilingUsd, Math.round(units * unitUsd * 1e6) / 1e6);

async function run({ capUsd = 10, hold = CHARGE, receipt = { key: "receipt", unitUsd: RATE, ceilingUsd: CHARGE } } = {}) {
  const sessions = memorySessionStore();
  let row;
  const settings = {
    get: async () => row,
    putIfAbsent: async (_, value) => (row ??= value),
    replaceIf: async (_, old, value) => row === old && Boolean(row = value),
  };
  const claim = async (epoch) => ({
    own: runnerLedger({ settings, commands: async () => [] }, { runId: "r", epoch }, capUsd),
    paid: await runCap({ sessions, capUsd: () => capUsd, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION)),
  });
  const first = await claim(1);
  const booking = first.own.over(first.paid);
  await booking.admit({ id: "job", name: "fal fal-ai/flux/schnell", holdUsd: hold, basis: "quote", chargedBy: "fal" });
  await booking.settle("job", CHARGE, { awaitingCharge: receipt });
  const charges = async () => (await sessions.read(TOOL_SESSION)).filter((r) => r.kind === "runner.charge");
  return { ...first, booking, claim, charges, row: () => row };
}

test("the runner's tally of a priced step is lowered once to the units delivered, never raised", async () => {
  const { own, booking, charges, row } = await run();
  near(await own.spentUsd(), CHARGE, "held at the charge");
  assert.equal(row().awaiting.receipt.ceilingUsd, CHARGE, "the receipt keeps its ceiling");
  assert.equal(row().awaiting.receipt.usd, Math.round(CHARGE * 1e6), "beside the charge, not the hold");
  assert.equal(await booking.amend("receipt", delivered(764)), undefined, "at the charge: nothing");
  assert.equal(await booking.amend("receipt", () => 3), undefined, "above the charge: never");
  near(await own.spentUsd(), CHARGE, "unchanged");
  assert.equal(await booking.amend("receipt", delivered(16)), 0.048);
  near(await own.spentUsd(), 0.048, "lowered once");
  assert.equal(await booking.amend("receipt", delivered(8)), undefined, "no second report");
  near(await own.spentUsd(), 0.048, "still");
  assert.equal((await charges()).length, 1);
});

test("an operator's flat hold below the charge is lowered from the charge, not from the hold", async () => {
  const { own, booking } = await run({ hold: 0.003 });
  near(await own.spentUsd(), CHARGE, "counted at the charge past its hold");
  assert.equal(await booking.amend("receipt", delivered(16)), 0.048);
  near(await own.spentUsd(), 0.048, "lowered from the charge");
});

test("a reclaimed claim re-collecting the same job takes no second report, up or down", async () => {
  const { booking, claim, charges } = await run();
  assert.equal(await booking.amend("receipt", delivered(16)), 0.048);
  const next = await claim(2);
  const again = next.own.over(next.paid);
  for (const price of [delivered(4), delivered(900), () => 0]) assert.equal(await again.amend("receipt", price), undefined);
  near(await next.own.spentUsd(), 0.048, "the runner's tally");
  near(next.paid.spentUsd(), 0.048, "the run's ledger");
  assert.equal((await charges()).length, 1);
});

test("a reclaim before the report lowers it once on the next claim", async () => {
  const { claim, charges } = await run();
  const next = await claim(2);
  const again = next.own.over(next.paid);
  assert.equal(await again.amend("receipt", delivered(16)), 0.048);
  assert.equal(await again.amend("receipt", delivered(16)), undefined);
  near(await next.own.spentUsd(), 0.048, "the runner's tally");
  assert.equal((await charges()).length, 1);
});

test("a receipt beside a known charge it does not name as its ceiling is not kept by the runner", async () => {
  for (const receipt of [{ key: "receipt", unitUsd: RATE }, { key: "receipt", unitUsd: RATE, ceilingUsd: 3 }]) {
    const { booking, own, row } = await run({ receipt });
    assert.equal(row().awaiting, undefined, JSON.stringify(receipt));
    assert.equal(await booking.amend("receipt", () => 0.01), undefined);
    near(await own.spentUsd(), CHARGE, "unchanged");
  }
});
