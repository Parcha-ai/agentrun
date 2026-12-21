import assert from "node:assert/strict";
import { test } from "node:test";
import { reportedTurns, sessionSpendOf } from "@parcha/agentrun-kernel";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { createCap, memoryMarks, openCap, runCap, spendOf, TOOL_SESSION } from "../dist/kernel/cap/index.js";

for (const keyed of [false, true]) test("pending admission records a recovery key only when supplied: " + keyed, async () => {
  const sessions = memorySessionStore();
  const claim = async () => runCap({ sessions, capUsd: () => 0.03, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
  const first = await claim();
  await first.admit({ id: "call", name: "render", basis: "catalog", holdUsd: 0.02, pending: true,
    ...(keyed ? { pendingReceiptKey: "unused" } : {}) });
  const records = await sessions.read(TOOL_SESSION);
  assert.deepEqual(records.map(r => r.kind), keyed ? ["runner.request", "runner.pending"] : ["runner.request"]);
  const next = await claim();
  assert.equal(next.spentUsd(), 0.02);
  assert.equal(await next.amend("unused", () => 0), keyed ? 0 : undefined);
  assert.equal((await claim()).spentUsd(), keyed ? 0 : 0.02);
});

test("a cap without a marks store can amend the original booking exactly once", async () => {
  const cap = createCap({ capUsd: () => 1 });
  await cap.admit({ kind: "tool", id: "job", name: "render", holdUsd: 1, basis: "estimate" });
  await cap.settle("job", { end: "charged", usd: null, receiptKey: "receipt" });
  assert.equal(await cap.amend("job", "receipt", 0.25), 0.25);
  assert.equal(await cap.amend("job", "receipt", 1.5), undefined);
  assert.equal(cap.spentUsd(), 0.25);
});

test("ordinary admissions still reserve synchronously and never wait on a report on another cap", async () => {
  const first = createCap({ capUsd: () => 1 });
  const second = createCap({ capUsd: () => 1 });
  const job = { kind: "tool", id: "job", name: "render", holdUsd: 0.4, basis: "estimate" };
  await first.admit(job);
  await first.settle(job.id, { end: "charged", usd: null, receiptKey: "receipt" });
  const report = first.amend(job.id, "receipt", 1.5);
  const admission = second.admit(job);
  assert.equal(second.heldUsd(), 0.4);
  await Promise.all([report, admission]);
});

for (const kind of ["session", "ledger"]) {
  for (const fails of [false, true]) {
    test(`${kind} admission waits for an in-flight report that ${fails ? "fails" : "takes the run over its cap"}`, { timeout: 5000 }, async () => {
      const started = Promise.withResolvers();
      const release = Promise.withResolvers();
      const price = async () => {
        started.resolve();
        await release.promise;
        if (fails) throw new Error("report lost");
        return 1.5;
      };
      const job = { kind: "tool", name: "render", basis: "estimate" };
      const sessions = memorySessionStore();
      const cap = runCap({ sessions, capUsd: () => 1, modelOf: () => undefined });
      const marks = memoryMarks();
      const paid = kind === "session" ? await cap.tools(await sessions.open(TOOL_SESSION)) : createCap({
        capUsd: () => 1, marks: { ...marks, async write(mark) {
          if (mark.kind === "charge") await price();
          await marks.write(mark);
        } },
      });
      await paid.admit({ ...job, id: "one", holdUsd: 0.4 });
      if (kind === "session") await paid.settle("one", null, { awaitingCharge: { key: "job" } });
      else await paid.settle("one", { end: "charged", usd: null, receiptKey: "job" });
      const report = kind === "session" ? paid.amend("job", price) : paid.amend("one", "job", 1.5);
      await started.promise;
      let judged = false;
      const next = paid.admit({ ...job, id: "two", holdUsd: 0.6 }).finally(() => { judged = true; });
      const outcome = next.then(() => "admitted", (error) => error.code);
      await new Promise(setImmediate);
      const early = judged;
      release.resolve();
      if (fails) await assert.rejects(report);
      else assert.equal(await report, 1.5);
      assert.equal(early, false);
      assert.equal(await outcome, fails ? "admitted" : "spend_cap_reached");
      assert.equal(paid.spentUsd(), fails ? 0.4 : 1.5);
    });
  }
}

test("a stopped claim cannot amend an unknown step, even if the price was in flight", async () => {
  for (const during of [false, true]) {
    const sessions = memorySessionStore();
    const stop = new AbortController();
    const paid = await runCap({ sessions, capUsd: () => 2, modelOf: () => undefined, stopped: stop.signal }).tools(await sessions.open(TOOL_SESSION));
    await paid.admit({ id: "job", name: "render", holdUsd: 2, basis: "estimate" });
    await paid.settle("job", null, { awaitingCharge: { key: "receipt" } });
    if (!during) stop.abort();
    let asked = false;
    assert.equal(await paid.amend("receipt", async () => {
      asked = true;
      stop.abort();
      return 0.2;
    }), undefined);
    assert.equal(asked, during);
    assert.equal(paid.capSpentUsd(), 2);
    assert.equal((await sessions.read(TOOL_SESSION)).some((r) => r.kind === "runner.charge"), false);
  }
});

test("a later charge replaces just its original paid hold, including in a rated cap after restart", async () => {
  const sessions = memorySessionStore();
  const open = async () => runCap({
    sessions, capUsd: () => 10, modelOf: () => undefined, rateOf: (who) => who === "video" ? 2 : 1,
  }).tools(await sessions.open(TOOL_SESSION));
  const first = await open();
  for (const id of ["one", "two"]) {
    await first.admit({ id, name: "render", holdUsd: 2, basis: "estimate", chargedBy: "video" });
    await first.settle(id, null, { awaitingCharge: { key: id, unitUsd: 0.25 } });
  }
  assert.equal(first.capSpentUsd(), 8);
  assert.equal(await first.amend("one", () => NaN), undefined);
  assert.equal(await first.amend("two", (price) => 3 * price), 0.75);
  assert.equal(first.capSpentUsd(), 5.5);
  const next = await open();
  assert.equal(next.capSpentUsd(), 5.5);
  assert.equal(await next.amend("two", () => 42), undefined);
  assert.equal(await next.amend("one", () => 5), 5);
  assert.equal(next.spentUsd(), 5.75);
  assert.equal(next.capSpentUsd(), 11.5);
  const rows = await sessions.read(TOOL_SESSION);
  assert.equal(sessionSpendOf(rows).chargedUsd, 5.75);
  assert.deepEqual(reportedTurns(rows).filter((r) => r.kind === "runner.turn").map((r) => r.data.usd), [5, 0.75]);
  assert.equal(rows.filter((r) => r.kind === "runner.charge").length, 2);
  assert.equal((await open()).capSpentUsd(), 11.5);
  assert.equal(rows.find((r) => r.kind === "runner.charge" && r.data.key === "one").data.overHoldUsd, 3);
  await assert.rejects(next.admit({ id: "three", name: "render", holdUsd: 0.01, basis: "estimate", chargedBy: "video" }));
});

test("the step ledger amends the matched unknown charge once, before the next admission", async () => {
  const job = { kind: "tool", name: "render", holdUsd: 1, basis: "estimate" };
  for (const amount of [0.25, 1.25]) {
    const marks = memoryMarks();
    const options = { marks, capUsd: () => 1 };
    const ledger = createCap(options);
    await ledger.admit({ ...job, id: "one" });
    const end = { end: "charged", usd: null, receiptKey: "first" };
    await ledger.settle("one", end);
    assert.equal(ledger.spentUsd(), 1);
    assert.equal(spendOf(marks.all()).reportedUsd, null);
    assert.equal(await ledger.amend("one", "wrong", amount), undefined);
    assert.equal(await ledger.amend("two", "first", amount), undefined);
    marks.failNext();
    await assert.rejects(ledger.amend("one", "first", amount));
    assert.equal(ledger.spentUsd(), 1);
    assert.equal(await ledger.amend("one", "first", amount), amount);
    assert.equal(await ledger.settle("one", end), amount);
    assert.equal(await ledger.amend("one", "first", 9), undefined);
    assert.equal(ledger.spentUsd(), amount);
    const recovered = await openCap(options);
    assert.equal(recovered.spentUsd(), amount);
    assert.equal(await recovered.amend("one", "first", 9), undefined);
    assert.equal(spendOf(marks.all()).reportedUsd, amount);
    const reports = marks.all().filter((m) => m.kind === "charge");
    assert.equal(reports.length, 1);
    assert.equal(reports[0].overHoldUsd, amount > 1 ? 0.25 : undefined);
    const next = ledger.admit({ ...job, id: "two", holdUsd: 0.75 });
    if (amount > 1) await assert.rejects(next);
    else await next;
  }
});

test("uncapped receipt recovery does not change a known step or another step with a reused id", async () => {
  const options = { marks: memoryMarks(), capUsd: () => undefined };
  const first = createCap(options);
  const job = { kind: "tool", id: "one", name: "render", holdUsd: 1, basis: "estimate" };
  await first.admit(job);
  await first.settle("one", { end: "charged", usd: null, receiptKey: "first" });
  const next = await openCap(options);
  assert.equal(next.spentUsd(), null);
  assert.equal(await next.amend("one", "first", 0.5), 0.5);
  await next.admit(job);
  await next.settle("one", { end: "charged", usd: 0.25, receiptKey: "second" });
  assert.equal(await next.amend("one", "first", 2), undefined);
  assert.equal(await next.amend("one", "second", 2), undefined);
  assert.equal(next.spentUsd(), 0.75);
  assert.equal((await openCap(options)).spentUsd(), 0.75);
});

test("a receipt on an uncapped run can turn an unknown total into a known cost", async () => {
  const sessions = memorySessionStore();
  const paid = await runCap({ sessions, capUsd: () => undefined, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
  await paid.admit({ id: "one", name: "render", holdUsd: 3, basis: "estimate" });
  await paid.settle("one", null, { awaitingCharge: { key: "one" } });
  assert.equal(paid.spentUsd(), null);
  await paid.amend("one", () => 0.125);
  assert.equal(paid.spentUsd(), 0.125);
});

// A step settled at a known charge whose receipt names that charge as its ceiling (a fal job charged at its quote): a
// report of the units delivered lowers it once, never raises it, and the spend moves by what it took off the charge.
const PIN = { charge: 2.292, rate: 2.292 / 764 };
const priced = (key, extra = {}) => ({ awaitingCharge: { key, unitUsd: PIN.rate, ceilingUsd: PIN.charge, ...extra } });
const delivered = (units) => (unitUsd, _receipt, ceilingUsd) => ceilingUsd === undefined ? undefined : Math.min(ceilingUsd, Math.round(units * unitUsd * 1e6) / 1e6);
async function pricedRun({ capUsd = 10, hold = PIN.charge, sessions = memorySessionStore(), rateOf } = {}) {
  const open = async () => runCap({ sessions, capUsd: () => capUsd, modelOf: () => undefined, ...(rateOf ? { rateOf } : {}) }).tools(await sessions.open(TOOL_SESSION));
  const paid = await open();
  await paid.admit({ id: "job", name: "fal fal-ai/flux/schnell", holdUsd: hold, basis: "quote", chargedBy: "fal" });
  await paid.settle("job", PIN.charge, priced("receipt"));
  return { paid, open, sessions, charges: async () => (await sessions.read(TOOL_SESSION)).filter((r) => r.kind === "runner.charge") };
}

test("a priced receipt is lowered once to the units delivered, never raised, and a replay or restart takes no second report", async () => {
  const { paid, open, sessions, charges } = await pricedRun();
  assert.equal(paid.spentUsd(), PIN.charge);
  assert.equal(await paid.amend("receipt", delivered(764)), undefined, "units = charge: nothing written");
  assert.equal(await paid.amend("receipt", delivered(900)), undefined, "units above the charge: never raised");
  assert.equal(await paid.amend("receipt", () => 3), undefined, "a price above the ceiling is refused");
  assert.equal((await charges()).length, 0);
  assert.equal(await paid.amend("receipt", delivered(16)), 0.048);
  assert.ok(Math.abs(paid.spentUsd() - 0.048) < 1e-9, String(paid.spentUsd()));
  assert.equal(await paid.amend("receipt", delivered(8)), undefined, "a second report does not move it");
  assert.equal(await paid.amend("receipt", () => undefined), undefined, "a later read with no units does not undo it");
  const again = await open();
  assert.ok(Math.abs(again.spentUsd() - 0.048) < 1e-9, "a reclaim reads the lowered charge");
  assert.equal(await again.amend("receipt", delivered(4)), undefined, "a reclaimed claim takes no second report");
  const rows = await sessions.read(TOOL_SESSION);
  assert.equal((await charges()).length, 1);
  assert.deepEqual(reportedTurns(rows).filter((r) => r.kind === "runner.turn").map((r) => r.data.usd), [0.048]);
  assert.ok(Math.abs(sessionSpendOf(rows).chargedUsd - 0.048) < 1e-9);
});

test("the ceiling is the charge, not the hold: an operator's flat hold below the charge is lowered from the charge", async () => {
  const { paid, charges } = await pricedRun({ hold: 0.003 });
  assert.equal(await paid.amend("receipt", delivered(16)), 0.048);
  const [charge] = await charges();
  assert.equal(charge.data.usd, 0.048);
  assert.ok(Math.abs(charge.data.overHoldUsd - 0.045) < 1e-9, "what it cost past its hold is said against the hold");
  assert.ok(Math.abs(paid.spentUsd() - 0.048) < 1e-9);
});

test("room a lowered charge frees is seen by the next admission once", async () => {
  const { paid } = await pricedRun({ capUsd: PIN.charge });
  await assert.rejects(paid.admit({ id: "full", name: "next", holdUsd: 0.01, basis: "estimate" }), { code: "spend_cap_reached" });
  assert.equal(await paid.amend("receipt", delivered(16)), 0.048);
  assert.equal(await paid.amend("receipt", delivered(16)), undefined);
  await paid.admit({ id: "freed", name: "next", holdUsd: 2.244, basis: "estimate" });
  await paid.settle("freed", 2.244);
  await assert.rejects(paid.admit({ id: "twice", name: "next", holdUsd: 0.01, basis: "estimate" }), { code: "spend_cap_reached" });
});

test("a rated cap moves by the lowered amount at its provider's rate", async () => {
  const { paid, open } = await pricedRun({ rateOf: (who) => who === "fal" ? 2 : 1 });
  assert.ok(Math.abs(paid.capSpentUsd() - 2 * PIN.charge) < 1e-9);
  assert.equal(await paid.amend("receipt", delivered(16)), 0.048);
  assert.ok(Math.abs(paid.capSpentUsd() - 0.096) < 1e-9, String(paid.capSpentUsd()));
  assert.ok(Math.abs((await open()).capSpentUsd() - 0.096) < 1e-9);
});

test("a receipt beside a known charge it does not name as its ceiling is not kept, and a ceiling beside an unknown figure is not either", async () => {
  for (const [usd, receipt] of [[PIN.charge, { key: "r", unitUsd: PIN.rate }], [PIN.charge, { key: "r", unitUsd: PIN.rate, ceilingUsd: 3 }], [null, { key: "r", ceilingUsd: PIN.charge }], [0, { key: "r", ceilingUsd: 0 }]]) {
    const sessions = memorySessionStore();
    const paid = await runCap({ sessions, capUsd: () => 10, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
    await paid.admit({ id: "job", name: "render", holdUsd: 2.5, basis: "quote" });
    await paid.settle("job", usd, { awaitingCharge: receipt });
    const turn = (await sessions.read(TOOL_SESSION)).find((r) => r.kind === "runner.turn");
    assert.equal(turn.data.awaitingCharge, undefined, JSON.stringify(receipt));
    assert.equal(await paid.amend("r", () => 0.01), undefined);
  }
});

test("reportedTurns folds only the first report below a priced charge, and drops the over-hold the charge had", () => {
  const turn = { kind: "runner.turn", data: { turn: 1, usd: PIN.charge, overHoldUsd: 2.289, awaitingCharge: { key: "r", unitUsd: PIN.rate, ceilingUsd: PIN.charge } } };
  const charge = (usd, extra = {}) => ({ kind: "runner.charge", data: { turn: 1, key: "r", usd, ...extra } });
  const fold = (...rows) => reportedTurns([turn, ...rows])[0].data;
  assert.equal(fold(charge(3)).usd, PIN.charge, "above: never");
  assert.equal(fold(charge(PIN.charge)).usd, PIN.charge, "at the charge: nothing");
  const lowered = fold(charge(0.048, { overHoldUsd: 0.045 }), charge(0.012));
  assert.equal(lowered.usd, 0.048, "the first below the charge, once");
  assert.equal(lowered.overHoldUsd, 0.045);
  assert.equal(fold(charge(0.003)).overHoldUsd, undefined, "a charge lowered to its hold is over it no more");
  const unpriced = { kind: "runner.turn", data: { turn: 1, usd: PIN.charge, awaitingCharge: { key: "r" } } };
  assert.equal(reportedTurns([unpriced, charge(0.048)])[0].data.usd, PIN.charge, "a receipt without a ceiling never lowers a known charge");
});

// A charge lowered on a provider with a rate: where the lowered amount times the rate is the charge itself (2: $2 to $1;
// 1.5: $3 to $2; 1.25: $2.292 to $1.8336), a reader that folds again after rating must not take the report a second
// time. Rates 1 and 0.5 never reach the ceiling, as controls.
const RATED = [
  { rate: 2, charge: 2, lowered: 1 },
  { rate: 1.5, charge: 3, lowered: 2 },
  { rate: 1.25, charge: 2.292, lowered: 1.8336 },
  { rate: 1, charge: 2, lowered: 1 },
  { rate: 0.5, charge: 2, lowered: 1 },
];
const ratedTurn = ({ charge, lowered }, usd = lowered) => [
  { kind: "runner.request", data: { turn: 1, model: "paid:fal", paid: true, charged_by: "fal", heldUsd: charge } },
  { kind: "runner.turn", data: { turn: 1, usd: charge, awaitingCharge: { key: "receipt", ceilingUsd: charge } } },
  { kind: "runner.charge", data: { turn: 1, key: "receipt", usd } },
];
const near9 = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);

for (const row of RATED) {
  test(`at rate ${row.rate}, a report folded once stays folded once after the cap rates it`, async () => {
    const { ratedRecords } = await import("@parcha/agentrun-kernel");
    const records = ratedTurn(row);
    const rateOf = (provider) => (provider === "fal" ? row.rate : 1);
    near9(sessionSpendOf(records).chargedUsd, row.lowered, "the provider's dollars");
    near9(sessionSpendOf(ratedRecords(records, rateOf)).chargedUsd, row.lowered * row.rate, "the cap's: lowered once, then rated");
    const folded = reportedTurns(records);
    assert.deepEqual(reportedTurns(folded), folded, "folding again changes nothing");
    // A usage read still matches the folded turn to the runner's ledger by its receipt's key.
    const turn = folded.find((r) => r.kind === "runner.turn").data;
    assert.deepEqual([turn.usd, Object.keys(turn.awaitingCharge).sort()], [row.lowered, ["key"]], "the key stays, the ceiling goes");
  });
}

test("every reader's fold is idempotent: folded 1 to 5 times, before and after rating, at rates 3 and 0.5 with near-equal amounts", async () => {
  const { ratedRecords } = await import("@parcha/agentrun-kernel");
  const charge = 2.292;
  for (const rate of [3, 0.5]) {
    const rateOf = (provider) => (provider === "fal" ? rate : 1);
    for (const lowered of [charge / rate, charge / rate - 1e-9, charge / rate + 1e-9, charge - 1e-9, charge / 2]) {
      if (!(lowered > 0 && lowered < charge)) continue;
      const records = ratedTurn({ charge }, lowered);
      const once = reportedTurns(records);
      const capOnce = sessionSpendOf(ratedRecords(records, rateOf)).chargedUsd;
      near9(capOnce, lowered * rate, `rate ${rate}, lowered ${lowered}: the cap`);
      let folded = once;
      for (let times = 2; times <= 5; times++) {
        folded = reportedTurns(folded);
        assert.deepEqual(folded, once, `rate ${rate}, lowered ${lowered}: folded ${times} times`);
        // A session read folds (sessions.ts, journal-reader.ts), ratedRecords folds again, then sessionSpendOf again.
        near9(sessionSpendOf(ratedRecords(folded, rateOf)).chargedUsd, capOnce, `rate ${rate}, lowered ${lowered}: rated after ${times} folds`);
        near9(sessionSpendOf(reportedTurns(ratedRecords(folded, rateOf))).chargedUsd, capOnce, `rate ${rate}, lowered ${lowered}: folded after rating`);
        near9(sessionSpendOf(folded).chargedUsd, lowered, `rate ${rate}, lowered ${lowered}: the provider's dollars`);
      }
    }
  }
});

for (const row of RATED) {
  test(`at rate ${row.rate}, a lowered charge is counted once by this claim's cap and the next claim's`, async () => {
    const sessions = memorySessionStore();
    const open = async () => runCap({ sessions, capUsd: () => 10, modelOf: () => undefined, rateOf: (who) => who === "fal" ? row.rate : 1 }).tools(await sessions.open(TOOL_SESSION));
    const paid = await open();
    await paid.admit({ id: "job", name: "fal fal-ai/flux/schnell", holdUsd: row.charge, basis: "quote", chargedBy: "fal" });
    await paid.settle("job", row.charge, { awaitingCharge: { key: "receipt", unitUsd: row.charge / 4, ceilingUsd: row.charge } });
    near9(paid.capSpentUsd(), row.charge * row.rate, "at the charge");
    assert.equal(await paid.amend("receipt", () => row.lowered), row.lowered);
    near9(paid.capSpentUsd(), row.lowered * row.rate, "this claim");
    const next = await open();
    near9(next.spentUsd(), row.lowered, "the next claim: the provider's dollars");
    near9(next.capSpentUsd(), row.lowered * row.rate, "the next claim's cap: lowered once, then rated, never folded again");
    assert.equal(await next.amend("receipt", () => row.lowered / 2), undefined);
    near9((await open()).capSpentUsd(), row.lowered * row.rate, "a third claim");
  });
}

for (const carrier of ["mcp", "web"]) {
  for (const outcome of ["unknown", "unsent", "reported"]) {
    test("a keyed pending cut separates cap exposure and cost: " + carrier + " " + outcome, async () => {
      const sessions = memorySessionStore();
      const claim = async () => runCap({ sessions, capUsd: () => 0.03, modelOf: () => undefined })
        .tools(await sessions.open(TOOL_SESSION));
      const key = "decision:0";
      const first = await claim();
      await first.admit({ id: "original", name: carrier, basis: "catalog", pending: true, holdUsd: 0.02, pendingReceiptKey: key });
      const next = await claim();
      assert.equal(next.spentUsd(), 0.02);
      const step = { id: "retry", name: carrier, holdUsd: 0.02, basis: "catalog" };
      await assert.rejects(next.admit(step), /spend_cap_reached/);
      const read = async () => sessionSpendOf(await sessions.read(TOOL_SESSION));
      assert.equal((await read()).cost.usd, null);
      const amount = outcome === "unsent" ? 0 : outcome === "reported" ? 0.007 : undefined;
      assert.equal(await next.amend(key, () => amount), amount);
      assert.equal((await claim()).spentUsd(), amount ?? 0.02);
      assert.equal((await read()).cost.usd, amount ?? null);
    });
  }
}

test("a reopened paid request restores the paid meter for a charge amendment", async () => {
  const sessions = memorySessionStore();
  const open = async () => runCap({ sessions, capUsd: () => 1, modelOf: () => undefined,
    rateOf: (provider, meter) => provider === "a" && meter === "tools" ? 2 : 1,
  }).tools(await sessions.open(TOOL_SESSION));
  const first = await open();
  await first.admit({ id: "lookup", name: "lookup", holdUsd: 0.1, basis: "estimate", chargedBy: "a" });
  await first.settle("lookup", 0.1, { awaitingCharge: { key: "charge", ceilingUsd: 0.1 } });
  const resumed = await open();
  assert.equal(resumed.capSpentUsd(), 0.2);
  assert.equal(await resumed.amend("charge", () => 0.04), 0.04);
  assert.equal(resumed.spentUsd(), 0.04);
  assert.equal(Math.round(resumed.capSpentUsd() * 1e6), 80_000);
  assert.equal((await open()).capSpentUsd(), 0.08);
});
