// The runner's own ledger of a run's paid steps keeps a priced receipt (a step settled at a known charge, its ceiling that
// charge) beside the charge: a report of the units delivered lowers its tally once, never raises it, and a later claim of
// the run takes no second report. Only the claim that holds the run's runner ledger amends: a stale claim never writes, and
// a report the runner committed before its acknowledgement was lost is delivered by the next claim at that amount.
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
  // `wrap` stands in for the run's ledger as the claim hands it to the runner (a lost acknowledgement).
  const claim = async (epoch, wrap = (paid) => paid) => {
    const own = runnerLedger({ settings, commands: async () => [] }, { runId: "r", epoch }, capUsd);
    const paid = await runCap({ sessions, capUsd: () => capUsd, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
    return { own, paid, booking: own.over(wrap(paid)) };
  };
  const first = await claim(1);
  const booking = first.booking;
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
  const again = next.booking;
  for (const price of [delivered(4), delivered(900), () => 0]) assert.equal(await again.amend("receipt", price), undefined);
  near(await next.own.spentUsd(), 0.048, "the runner's tally");
  near(next.paid.spentUsd(), 0.048, "the run's ledger");
  assert.equal((await charges()).length, 1);
});

test("a reclaim before the report lowers it once on the next claim", async () => {
  const { claim, charges } = await run();
  const next = await claim(2);
  const again = next.booking;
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

const outcome = async (pending) => {
  try {
    return { value: await pending };
  } catch (error) {
    return { thrown: String(error?.message ?? error) };
  }
};

test("a stale claim's amend after a reclaim throws and leaves the ledger as it was; the holder lowers it once", async () => {
  const { booking, claim, charges, row } = await run();
  const next = await claim(2);
  near(await next.own.spentUsd(), CHARGE, "the new claim takes the runner's ledger at the charge");
  const stale = await outcome(booking.amend("receipt", delivered(16)));
  assert.equal(row().settled, Math.round(CHARGE * 1e6), "the runner's ledger is unchanged");
  assert.equal(row().awaiting.receipt.reported, undefined, "no report committed");
  assert.match(stale.thrown ?? "", /written by another claim/, JSON.stringify(stale));
  assert.equal((await charges()).length, 0, "nothing reached the run's ledger");
  near(next.paid.spentUsd(), CHARGE, "the run's ledger is unchanged");
  assert.equal(await next.booking.amend("receipt", delivered(16)), 0.048);
  assert.equal(await next.booking.amend("receipt", delivered(8)), undefined);
  near(await next.own.spentUsd(), 0.048, "lowered once by the holder");
  near(next.paid.spentUsd(), 0.048, "the run's ledger");
  assert.equal((await charges()).length, 1);
});

test("after the holder's amend, a reclaim and the stale claim take nothing: it stays applied once", async () => {
  const { booking, claim, charges } = await run();
  assert.equal(await booking.amend("receipt", delivered(16)), 0.048);
  const next = await claim(2);
  for (const price of [delivered(4), delivered(900), () => 0]) assert.equal(await next.booking.amend("receipt", price), undefined);
  const stale = await outcome(booking.amend("receipt", delivered(4)));
  assert.ok(stale.thrown !== undefined || stale.value === undefined, JSON.stringify(stale));
  near(await next.own.spentUsd(), 0.048, "the runner's tally");
  near(next.paid.spentUsd(), 0.048, "the run's ledger");
  const third = await claim(3);
  near(await third.own.spentUsd(), 0.048, "a third claim");
  assert.equal((await charges()).length, 1);
});

test("a lost acknowledgement after the runner committed is delivered by the next claim at that amount, no second delta", async () => {
  const { claim, charges, row } = await run();
  // A claim whose run ledger answers the runner's price read, then loses the acknowledgement before it books.
  const lossy = await claim(2, (paid) => ({
    ...paid,
    amend: async (key, price) => {
      await price(undefined, key);
      throw new Error("acknowledgement lost");
    },
  }));
  assert.ok((await outcome(lossy.booking.amend("receipt", delivered(16)))).thrown !== undefined);
  assert.equal(row().awaiting.receipt.reported, 0.048, "the runner committed its report first");
  assert.equal((await charges()).length, 0, "the run's ledger never took it");
  const next = await claim(3);
  near(await next.own.spentUsd(), 0.048, "the next claim reads the committed tally");
  assert.equal(await next.booking.amend("receipt", delivered(4)), 0.048, "the committed amount, not 4 units");
  near(await next.own.spentUsd(), 0.048, "no second delta in the runner's tally");
  near(next.paid.spentUsd(), 0.048, "the run's ledger takes it once");
  assert.equal(await next.booking.amend("receipt", delivered(4)), undefined);
  assert.equal((await charges()).length, 1);
});

// Settings here have no claim fence (the store's replaceIf has one): the ledger's own later-claim check is what refuses
// a superseded claim whose first read of the ledger comes after the next claim's.
test("a superseded claim's first read after the next claim's is refused: the next claim's ledger stands and it lowers once", async () => {
  const { claim, row } = await run();
  const stale = await claim(1);
  const holder = await claim(2);
  near(await holder.own.spentUsd(), CHARGE, "the next claim holds the ledger at the charge");
  await assert.rejects(stale.own.spentUsd(), /a later claim of this run holds its ledger/);
  assert.equal(row().epoch, 2, "the ledger still names the next claim");
  assert.equal(await holder.booking.amend("receipt", delivered(16)), 0.048);
  near(await holder.own.spentUsd(), 0.048, "lowered once");
});

// A priced receipt's evidence (its quote's listed rate, unit and units, read at its submit) is kept beside it as written,
// carried to the next claim, and handed to its report exactly so: never worked out again from the charge.
const EVIDENCE = { listedUsd: 0.05, listedUnit: "1000 characters", quotedUnits: 2 };

test("a priced receipt's evidence survives its close and a reclaim, and its report is handed it byte for byte", async () => {
  const { claim, row } = await run({ hold: 0.1, receipt: { key: "receipt", unitUsd: 0.05, ceilingUsd: CHARGE, ...EVIDENCE } });
  assert.deepEqual([row().awaiting.receipt.listedUsd, row().awaiting.receipt.listedUnit, row().awaiting.receipt.quotedUnits], [0.05, "1000 characters", 2], "kept on the row as written");
  const next = await claim(2);
  const handed = [];
  assert.equal(await next.booking.amend("receipt", (unitUsd, _receipt, ceilingUsd, evidence) => (handed.push(evidence), ceilingUsd === undefined ? undefined : 0.05005)), 0.05005);
  assert.ok(handed.length >= 1 && handed.every((evidence) => JSON.stringify(evidence) === JSON.stringify(EVIDENCE)), JSON.stringify(handed));
});

test("a receipt with no evidence, or with some of its fields missing, hands its report none", async () => {
  for (const partial of [{}, { listedUsd: 0.05 }, { listedUsd: 0.05, listedUnit: "1000 characters" }, { listedUsd: "0.05", listedUnit: "1000 characters", quotedUnits: 2 }]) {
    const { booking } = await run({ receipt: { key: "receipt", unitUsd: RATE, ceilingUsd: CHARGE, ...partial } });
    const handed = [];
    await booking.amend("receipt", (_unitUsd, _receipt, _ceilingUsd, evidence) => (handed.push(evidence), undefined));
    assert.ok(handed.length >= 1 && handed.every((evidence) => evidence === undefined), `${JSON.stringify(partial)}: ${JSON.stringify(handed)}`);
  }
});

test("an open step's remembered receipt carries its evidence to the next claim's row", async () => {
  const sessions = memorySessionStore();
  let row;
  const settings = { get: async () => row, putIfAbsent: async (_, value) => (row ??= value), replaceIf: async (_, old, value) => row === old && Boolean(row = value) };
  const claim = async (epoch) => {
    const own = runnerLedger({ settings, commands: async () => [] }, { runId: "r", epoch }, 10);
    const paid = await runCap({ sessions, capUsd: () => 10, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
    return { own, booking: own.over(paid) };
  };
  const { booking } = await claim(1);
  await booking.admit({ id: "job", name: "fal fal-ai/elevenlabs/tts/turbo-v2.5", holdUsd: 0.05, basis: "quote", chargedBy: "fal" });
  await booking.rememberCharge("job", { key: "receipt", ...EVIDENCE });
  await (await claim(2)).own.spentUsd();
  const kept = row.awaiting.receipt;
  assert.deepEqual([kept.listedUsd, kept.listedUnit, kept.quotedUnits], [0.05, "1000 characters", 2]);
});

/** The receipt the MCP gateway keeps for a priced fal job a later claim may answer (custodyOf). */
const CUSTODY = { key: "receipt", source: "fal-mcp", endpoint: "fal-ai/nano-banana-pro", ceilingUsd: 0.3, listedUsd: 0.15, listedUnit: "images", quotedUnits: 2 };
/** A priced pending fal MCP job admitted at $0.30 and its receipt remembered, its claim then lost (no settle): the next claim. */
async function leftOpen(receipt) {
  const sessions = memorySessionStore();
  let row;
  const settings = { get: async () => row, putIfAbsent: async (_, value) => (row ??= value), replaceIf: async (_, old, value) => row === old && Boolean(row = value) };
  const claim = async (epoch) => {
    const own = runnerLedger({ settings, commands: async () => [] }, { runId: "r", epoch }, 10);
    const paid = await runCap({ sessions, capUsd: () => 10, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
    return { own, paid, booking: own.over(paid) };
  };
  const first = await claim(1);
  await first.booking.admit({ id: "job", name: "mcp:fal/submit_job", holdUsd: 0.3, basis: "quote", chargedBy: "fal", pending: true });
  await first.booking.rememberCharge("job", receipt);
  const written = JSON.stringify(row.open.job.receipt);
  const next = await claim(2);
  await next.own.spentUsd();
  return { ...next, sessions, written, row: () => row };
}

test("a priced fal MCP job a lost claim left open: both ledgers keep its receipt as written beside its hold, and its report lowers both once", async () => {
  const { booking, own, paid, sessions, written, row } = await leftOpen(CUSTODY);
  assert.equal(written, JSON.stringify(CUSTODY), "the open step keeps the receipt byte for byte");
  const kept = row().awaiting.receipt;
  assert.deepEqual({ usd: kept.usd, ceilingUsd: kept.ceilingUsd, endpoint: kept.endpoint, listedUsd: kept.listedUsd, listedUnit: kept.listedUnit, quotedUnits: kept.quotedUnits }, { usd: 300_000, ceilingUsd: 0.3, endpoint: "fal-ai/nano-banana-pro", listedUsd: 0.15, listedUnit: "images", quotedUnits: 2 }, "the runner's ledger: its hold, its ceiling and its evidence");
  const turn = (await sessions.read(TOOL_SESSION)).find((r) => r.kind === "runner.turn").data;
  assert.equal(JSON.stringify(turn.awaitingCharge), JSON.stringify(CUSTODY), "the run's ledger: the same receipt, byte for byte");
  near(await own.spentUsd(), 0.3, "the runner's tally at its hold");
  const asked = [];
  near(await booking.amend("receipt", (...args) => (asked.push(args), 0.15)), 0.15, "lowered");
  assert.deepEqual(asked.map(([, , ceiling, evidence]) => [ceiling, evidence?.endpoint, evidence?.quotedUnits]), [[0.3, "fal-ai/nano-banana-pro", 2]]);
  near(await own.spentUsd(), 0.15, "the runner's tally");
  near(paid.spentUsd(), 0.15, "the run's spend");
  assert.equal(await booking.amend("receipt", () => assert.fail("asked again")), undefined, "a replay takes no second report");
  near(await own.spentUsd(), 0.15, "still lowered once");
  near(paid.spentUsd(), 0.15, "the run's spend, once");
  assert.equal((await sessions.read(TOOL_SESSION)).filter((r) => r.kind === "runner.charge").length, 1, "one report");
});

test("a recovered priced fal MCP job's report above its hold changes neither ledger, and a lower after it still applies once", async () => {
  const { booking, own, paid } = await leftOpen(CUSTODY);
  assert.equal(await booking.amend("receipt", () => 0.4), undefined, "a report above its hold");
  near(await own.spentUsd(), 0.3, "the runner's tally at its hold");
  near(paid.spentUsd(), 0.3, "the run's spend at its hold");
  near(await booking.amend("receipt", () => 0.15), 0.15, "then lowered");
  near(await own.spentUsd(), 0.15, "the runner's tally");
  near(paid.spentUsd(), 0.15, "the run's spend");
});

for (const [why, receipt] of [
  ["no source", (({ source: _s, ...rest }) => rest)(CUSTODY)],
  ["another source", { ...CUSTODY, source: "browser" }],
  ["no endpoint", (({ endpoint: _e, ...rest }) => rest)(CUSTODY)],
  ["a ceiling other than its hold", { ...CUSTODY, ceilingUsd: 0.25 }],
]) test(`a remembered receipt with a ceiling but ${why} is not kept by either ledger: the step stays at its hold and takes no report`, async () => {
  const { booking, own, paid, row } = await leftOpen(receipt);
  assert.equal(row().awaiting?.receipt, undefined, "the runner's ledger keeps no awaiting entry");
  assert.equal(await booking.amend("receipt", () => assert.fail("asked")), undefined);
  near(await own.spentUsd(), 0.3, "the runner's tally at its hold");
  near(paid.spentUsd(), 0.3, "the run's spend at its hold");
});
