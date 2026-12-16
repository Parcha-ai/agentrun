// A paid step settled at an unknown figure may carry the limits its later report is priced within (ReceiptLimits: the
// provider dollars it was reserved at, and the most units its provider's report may count), beside its rate. Both the
// run's ledger (its runner.turn's awaitingCharge, in the journal) and the runner's own ledger (its row's awaiting entry)
// keep them, a later claim included, and hand them to the report's price; a step settled at a known charge with a priced
// receipt is handed its ceiling alone, never limits. The report folds once into the unknown figure, never twice and never
// into a known one. fal's estimated jobs price their billed units this way (fal-price.ts estimatedUnitsUsd).
import assert from "node:assert/strict";
import { test } from "node:test";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { runnerLedger } from "../dist/runner/runner-ledger.js";
import { estimatedUnitsUsd, receiptRates } from "../dist/fal-price.js";

const HOLD = 4.7628;
const RATE = 0.0112;
const UNITS = 425.25;
const RECEIPT = { key: "receipt", unitUsd: RATE, limitUsd: HOLD, unitLimit: UNITS };

async function run({ receipt = RECEIPT, usd = null, hold = HOLD } = {}) {
  const sessions = memorySessionStore();
  let row;
  const settings = {
    get: async () => row,
    putIfAbsent: async (_, value) => (row ??= value),
    replaceIf: async (_, old, value) => row === old && Boolean(row = value),
  };
  const claim = async (epoch) => {
    const own = runnerLedger({ settings, commands: async () => [] }, { runId: "r", epoch }, 50);
    const paid = await runCap({ sessions, capUsd: () => 50, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
    return { own, paid, booking: own.over(paid) };
  };
  const first = await claim(1);
  await first.booking.admit({ id: "job", name: "fal bytedance/seedance-2.0/fast/text-to-video", holdUsd: hold, basis: "estimated", chargedBy: "fal" });
  await first.booking.settle("job", usd, { awaitingCharge: receipt });
  const records = async () => sessions.read(TOOL_SESSION);
  return { ...first, claim, records, row: () => row };
}

/** A price that records what it was handed and prices the units by the one step an estimated job's are priced by. */
const pricer = (units) => {
  const seen = [];
  const price = (unitUsd, _receipt, ceilingUsd, limits) => {
    seen.push({ unitUsd, ceilingUsd, limits });
    if (!limits) return undefined;
    const priced = estimatedUnitsUsd(units, { ...limits, unitUsd });
    return "usd" in priced ? priced.usd : undefined;
  };
  return { price, seen };
};

test("an unknown step's limits are kept by both ledgers and handed to its report's price, which folds once", async () => {
  const { booking, records, row } = await run();
  const turn = (await records()).find((r) => r.kind === "runner.turn");
  assert.equal(turn.data.usd, null, "unknown: its hold is the cap's, never its charge");
  assert.deepEqual(turn.data.awaitingCharge, RECEIPT, "the run's ledger keeps the rate and both limits");
  assert.equal(row().awaiting.receipt.limitUsd, HOLD, "the runner's ledger keeps the dollars");
  assert.equal(row().awaiting.receipt.unitLimit, UNITS, "and the units, apart from them");
  assert.equal(row().awaiting.receipt.ceilingUsd, undefined, "never a ceiling on an unknown step");
  const at = pricer(100);
  const amount = await booking.amend("receipt", at.price);
  assert.equal(amount, Math.round(100 * RATE * 1e6) / 1e6);
  assert.deepEqual(at.seen[0], { unitUsd: RATE, ceilingUsd: undefined, limits: { limitUsd: HOLD, unitLimit: UNITS } });
  assert.equal(await booking.amend("receipt", pricer(200).price), undefined, "one correction: no second report");
  assert.equal((await records()).filter((r) => r.kind === "runner.charge").length, 1);
});

test("a later claim hands the same limits to the report's price: the units at the bound fold at the reserved dollars", async () => {
  const { claim, records } = await run();
  const next = await claim(2);
  const at = pricer(UNITS);
  assert.equal(await next.booking.amend("receipt", at.price), HOLD, "at the bound: its units at its rate, the reserved dollars");
  assert.deepEqual(at.seen[0].limits, { limitUsd: HOLD, unitLimit: UNITS }, "from the journal and the runner's row, after the restart");
  assert.equal(await next.booking.amend("receipt", pricer(UNITS).price), undefined, "replayed: no second report");
  assert.equal((await records()).filter((r) => r.kind === "runner.charge").length, 1);
});

test("units past the bound, or none, are no report: the step stays unknown, on this claim and the next", async () => {
  const { booking, claim, records } = await run();
  assert.equal(await booking.amend("receipt", pricer(UNITS + 1).price), undefined, "over the bound");
  assert.equal(await booking.amend("receipt", pricer(0).price), undefined, "no units");
  const next = await claim(2);
  assert.equal(await next.booking.amend("receipt", pricer(UNITS * 10).price), undefined, "over the bound, later");
  assert.equal((await records()).filter((r) => r.kind === "runner.charge").length, 0);
  assert.equal((await records()).find((r) => r.kind === "runner.turn").data.usd, null, "still unknown: absorbed at the run's end");
});

test("a smaller reservation is not a smaller unit bound: units within the bound fold at most at the reserved dollars", async () => {
  const small = { ...RECEIPT, limitUsd: 1 };
  const { booking } = await run({ receipt: small, hold: 1 });
  // 300 units are within the bound of 425.25 (at $3.36 they are past the $1 reserved): priced, at the $1.
  assert.equal(await booking.amend("receipt", pricer(300).price), 1);
  assert.deepEqual(estimatedUnitsUsd(50, small), { usd: 0.56 }, "under both: its units at its rate");
  assert.deepEqual(estimatedUnitsUsd(426, small), { unpriced: "over_bound" }, "the unit bound is its own");
});

test("a known charge's priced receipt is handed its ceiling alone, never limits", async () => {
  const { booking } = await run({ usd: 2, receipt: { key: "receipt", unitUsd: RATE, ceilingUsd: 2 } });
  const at = pricer(10);
  await booking.amend("receipt", at.price);
  assert.deepEqual(at.seen[0], { unitUsd: RATE, ceilingUsd: 2, limits: undefined });
});

test("the one pricing step: verified units at most the bound, at the matching rate, at most the reserved dollars", () => {
  assert.deepEqual(estimatedUnitsUsd(10, RECEIPT), { usd: 0.112 });
  assert.deepEqual(estimatedUnitsUsd(UNITS, RECEIPT), { usd: HOLD });
  assert.deepEqual(estimatedUnitsUsd(UNITS + 0.01, RECEIPT), { unpriced: "over_bound" });
  assert.deepEqual(estimatedUnitsUsd(10, { limitUsd: HOLD, unitLimit: UNITS }), { unpriced: "unverified" }, "no matching rate: unverified");
  for (const units of [undefined, null, 0, -1, Number.NaN, "10"]) assert.deepEqual(estimatedUnitsUsd(units, RECEIPT), { unpriced: "none" }, String(units));
});

test("an estimated job's receipt carries its verified rate alone, never another rate its quote holds; any other job's carries its rate", () => {
  const unverified = { limitUsd: HOLD, unitLimit: UNITS };
  assert.deepEqual(receiptRates(unverified, 0.5), unverified, "a rate its quote holds is not its units' rate");
  assert.deepEqual(receiptRates({ ...unverified, unitUsd: RATE }, 0.5), { ...unverified, unitUsd: RATE });
  assert.deepEqual(receiptRates(undefined, 0.5), { unitUsd: 0.5 });
  assert.deepEqual(receiptRates(undefined, undefined), {});
});
