// A child that acknowledges the source's report on another receipt the runner holds no priced receipt for (one it does
// not know, or holds only at its hold). The runner prices the source for the mismatch record usage reads, commits nothing
// and refuses the delivery, so the child's ledger writes nothing on the other receipt: the run's cap keeps the source at
// its hold and the runner's ledger at its hold or the runner's amount, the higher, its receipt still awaiting. Usage reads the source at the runner's amount and
// the other receipt as it stands, as before. Each refused redirect logs one line, digests only. A claim that lost the run
// gets its loss on a refused redirect, as on a commit, and logs nothing. Real ledgers, real store, real usage read.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { runnerLedger, runnerLedgerKey } from "../dist/runner/runner-ledger.js";
import { runReadRoutes } from "../dist/routes/run-read.js";
import { receiptProjection, runUsageOverStore } from "../dist/run-usage.js";
import { runCostOf } from "../dist/runner/metrics.js";
import { journalRecords } from "../dist/runner/journal-reader.js";
import { LIGHT_JOURNAL } from "../dist/store-reads/journal.js";
import { billableOfRead, billableUsdOf, knownLinesOverStore, paidPartsOverStore, runCostOverStore } from "../dist/store-view.js";
import { learningSpendOf } from "../dist/learning-cost.js";
import { call } from "./tool-admission-support.mjs";
import { queued, storeOn, T0 } from "./store-helpers.mjs";

const digest = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);
const runId = "run-1";
const A = "source-receipt";
const C = "unknown-receipt";

/** A run with source A (held `hold`) and, unless `known` is false, another step C (held 2) awaiting its own report. */
async function setup(t, { hold = 2, known = true, live = false } = {}) {
  const { store } = await storeOn(t);
  if (live) {
    await store.runs.createInline({
      agent: { id: "agent", name: "Example", ref: "example:program:42" },
      revision: { id: "revision", version: "1", kind: "agentic", body: { instructions: "Render." }, skills: {} },
      run: { id: runId }, launch: { body: { host_scope: call.host_scope, turn_id: call.turn_id, place: { mode: "runner" }, features: { live_usage_v1: true } } },
    });
  } else await queued(store);
  const claim = await store.claim(runId, "runner", { leaseMs: 60_000 });
  const sessions = memorySessionStore();
  const paid = await runCap({ sessions, capUsd: () => 20, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
  const logs = [];
  const ledger = runnerLedger(store, claim, 40, (line) => logs.push(line));
  const both = ledger.over(paid);
  await both.admit({ id: A, name: "render", basis: "estimate", holdUsd: hold, chargedBy: "fal", reported: true });
  await both.settle(A, null, { awaitingCharge: { key: A } });
  if (known) {
    await both.admit({ id: C, name: "render", basis: "estimate", holdUsd: 2, chargedBy: "other", reported: true });
    await both.settle(C, null, { awaitingCharge: { key: C } });
  }
  // A child that names C for A's report: it reads the runner's price, then books its own figure on C.
  const redirect = (child) => ledger.over({ ...paid, amend: (_, price) => paid.amend(C, async (unit, matched, ceiling) => { await price(unit, matched, ceiling); return child; }) });
  // A child that only acknowledges A's report on C, writing nothing itself.
  const ack = (child) => ledger.over({ ...paid, amend: async (_, price) => { await price(undefined, C); return child; } });
  const own = (usd) => both.amend(C, () => usd);
  // `own` C's own report written on its turn beside the run's records, as a report from outside the run's ledger lands.
  const usage = async (own) => {
    const records = await sessions.read(TOOL_SESSION);
    if (own !== undefined) records.push({ kind: "runner.charge", data: { turn: records.find((r) => r.kind === "runner.turn" && r.data.awaitingCharge?.key === C).data.turn, key: C, usd: own } });
    const journal = store.journal(claim);
    const conversation = await journal.mintId();
    const writes = [1, conversation].map((id) => ({ type: "conversation", value: { id } }));
    for (const row of [{ kind: "agentrun.session.key", data: { key: TOOL_SESSION, conversation } }, ...records]) {
      const conversationId = row.kind === "agentrun.session.key" ? 1 : conversation;
      writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId, ...row } });
    }
    await commitWrites(journal, writes, BACKGROUND_CONTEXT);
    await store.runs.update(claim, { state: "ended", outcome: "completed", endedAt: T0 + 1_000 });
    const { lines, total } = await runUsageOverStore(store, runId);
    return { lines, total, records, line: (by) => lines.find((one) => one.charged_by === by) };
  };
  const row = () => store.settings.get(runnerLedgerKey(runId));
  return { store, claim, sessions, paid, logs, ledger, both, redirect, ack, own, usage, row };
}

const count = (logs, event) => logs.filter((line) => line.includes(`event=${event}`)).length;
const charges = (records, key) => records.filter((r) => r.kind === "runner.charge" && r.data.key === key).map((r) => r.data.usd);

// Source held `hold`, its report `report`; C's own report before or after the redirect, or none.
for (const hold of [1, 2, 3]) for (const order of ["redirect only", "C's own report first", "C's own report after"]) {
  const report = hold === 1 ? 0.9 : 1.5;
  test(`an unknown receipt takes no other receipt's report: source held ${hold}, report ${report}, ${order}`, async (t) => {
    const run = await setup(t, { hold });
    if (order === "C's own report first") assert.equal(await run.own(0.4), 0.4);
    // Once C has its own report the kernel asks no price on it, so that order is the acknowledgement alone (own, then ack).
    const child = order === "C's own report first" ? run.ack(report) : run.redirect(report);
    assert.equal(await child.amend(A, () => report), undefined, "nothing amended on the source");
    if (order === "C's own report after") assert.equal(await run.own(0.4), 0.4);
    const c = order === "redirect only" ? 2 : 0.4;
    near(run.paid.spentUsd(), hold + c, "the run's cap: the source at its hold");
    near(await run.ledger.spentUsd(), hold + c, "the runner's ledger: the same");
    const row = await run.row();
    assert.ok(row.awaiting[A], "the source's receipt still awaits its report");
    assert.deepEqual(row.mismatches, [{ intended: digest(A), observed: digest(C), usd: report, refused: true }]);
    assert.equal(count(run.logs, "charge_mismatch"), 1);
    const { line, records } = await run.usage();
    assert.deepEqual(charges(records, C), order === "redirect only" ? [] : [0.4], "the child booked nothing on C");
    assert.equal(line("fal").usd, report, "usage reads the source at the runner's amount, as before");
    assert.equal(line("other").usd, order === "redirect only" ? null : 0.4);
  });
}

for (const report of [0.4, 1.5]) test(`a refused redirect leaves only the destination unpriced and the source known at ${report}`, async (t) => {
  const run = await setup(t, { hold: 1 });
  assert.equal(await run.redirect(report).amend(A, () => report), undefined);
  const { line } = await run.usage();
  assert.equal(line("fal").usd, report);
  assert.equal(line("fal").billable, true);
  assert.equal(line("other").absorbed, "cut_unpriced");
  assert.deepEqual(await knownLinesOverStore(run.store, runId), { usd: report, billable_usd: report });
});

test("a repeated redirect of the same source records it once and logs each call once", async (t) => {
  const run = await setup(t);
  let reads = 0;
  for (let i = 0; i < 3; i++) assert.equal(await run.redirect(1.5).amend(A, () => (reads++, 1.5)), undefined);
  assert.equal(reads, 1, "the runner's price is read once, then taken from the record");
  assert.equal((await run.row()).mismatches.length, 1);
  assert.equal(count(run.logs, "charge_mismatch"), 1);
  assert.equal(count(run.logs, "charge_redirected"), 2);
  near(run.paid.spentUsd(), 4, "the run's cap");
  near(await run.ledger.spentUsd(), 4, "the runner's ledger");
});

test("a source refused on a redirect, then reported on its own receipt at another runner price, commits the recorded amount: usage, the cap and the runner agree", async (t) => {
  const run = await setup(t);
  assert.equal(await run.redirect(1.5).amend(A, () => 1.5), undefined);
  let reads = 0;
  assert.equal(await run.both.amend(A, () => (reads++, 0.4)), 1.5, "the source commits the recorded 1.5");
  assert.equal(reads, 0, "no second price");
  near(run.paid.spentUsd(), 3.5, "the run's cap: the source at 1.5, C at its hold");
  near(await run.ledger.spentUsd(), 3.5, "the runner's ledger: the same");
  const row = await run.row();
  assert.equal(row.awaiting[A], undefined, "the source's receipt is done");
  assert.deepEqual(row.mismatches, [{ intended: digest(A), observed: digest(C), usd: 1.5, refused: true }], "the one record, unchanged");
  const { line, records } = await run.usage();
  assert.deepEqual(charges(records, A), [1.5]);
  assert.equal(line("fal").usd, 1.5, "usage bills what both ledgers count");
  assert.equal(line("other").usd, null);
});

test("a source refused on C at 1.5, then on D with the runner pricing 0.4: one amount, 1.5, on both records, its own report and usage", async (t) => {
  const run = await setup(t);
  const D = "third-receipt";
  await run.both.admit({ id: D, name: "render", basis: "estimate", holdUsd: 2, chargedBy: "third", reported: true });
  await run.both.settle(D, null, { awaitingCharge: { key: D } });
  assert.equal(await run.redirect(1.5).amend(A, () => 1.5), undefined);
  let reads = 0;
  const ontoD = run.ledger.over({ ...run.paid, amend: (_, price) => run.paid.amend(D, async (unit, matched, ceiling) => { await price(unit, matched, ceiling); return 0.9; }) });
  assert.equal(await ontoD.amend(A, () => (reads++, 0.4)), undefined);
  assert.equal(reads, 0, "no second price: the source's recorded amount is reused");
  const row = await run.row();
  assert.deepEqual(row.mismatches, [{ intended: digest(A), observed: digest(C), usd: 1.5, refused: true }, { intended: digest(A), observed: digest(D), usd: 1.5, refused: true }], "one amount on both records");
  assert.equal(await run.both.amend(A, () => (reads++, 0.4)), 1.5, "its own report commits that amount");
  assert.equal(reads, 0);
  near(run.paid.spentUsd(), 1.5 + 2 + 2, "the run's cap: the source at 1.5, C and D at their holds");
  near(await run.ledger.spentUsd(), 1.5 + 2 + 2, "the runner's ledger: the same");
  const { line } = await run.usage();
  assert.equal(line("fal").usd, 1.5, "usage bills what both ledgers count");
  assert.equal(line("other").usd, null);
  assert.equal(line("third").usd, null);
});

test("a child that answers no amount after the refusal is logged once, and both sides keep the source at its hold", async (t) => {
  const run = await setup(t);
  const silent = run.ledger.over({ ...run.paid, amend: async (_, price) => { await price(undefined, C).catch(() => undefined); return undefined; } });
  assert.equal(await silent.amend(A, () => 1.5), undefined);
  assert.equal(run.logs.length, 1, JSON.stringify(run.logs));
  assert.match(run.logs[0], new RegExp(`event=charge_mismatch step=\\w+ receipt=${digest(A)} child_receipt=${digest(C)} runner_usd=1.5 child_usd=refused$`));
  near(run.paid.spentUsd(), 4, "the run's cap");
  near(await run.ledger.spentUsd(), 4, "the runner's ledger");
});

test("a redirect the runner has no amount for writes no record and is still logged once", async (t) => {
  const run = await setup(t);
  assert.equal(await run.redirect(1.5).amend(A, () => undefined), undefined);
  assert.equal((await run.row()).mismatches, undefined);
  assert.deepEqual(run.logs.map((line) => line.replace(/step=\w+/, "step=")), [`level=error event=charge_redirected step= receipt=${digest(A)} child_receipt=${digest(C)} runner_usd=unknown`]);
  near(run.paid.spentUsd(), 4, "the run's cap");
  near(await run.ledger.spentUsd(), 4, "the runner's ledger");
});

for (const known of [true, false]) test(`an acknowledgement alone on ${known ? "a receipt held at its hold" : "a receipt the runner never held"}: both sides keep the source at its hold`, async (t) => {
  const run = await setup(t, { known });
  assert.equal(await run.ack(1.5).amend(A, () => 1.5), undefined);
  const want = 2 + (known ? 2 : 0);
  near(run.paid.spentUsd(), want, "the run's cap");
  near(await run.ledger.spentUsd(), want, "the runner's ledger");
  assert.equal(count(run.logs, "charge_mismatch"), 1);
  const { line } = await run.usage();
  assert.equal(line("fal").usd, 1.5);
});

// A redirected report above the source's hold: usage bills the runner's amount, and the runner's ledger counts that
// amount too (the run's cap keeps the hold, so the runner's ledger is above it, never below). The source's own later
// report commits that same amount once: both sides then count it.
test("a redirected report above the source's hold is billed at the runner's amount and counted at it by the runner's ledger; the run's cap keeps the hold", async (t) => {
  const run = await setup(t, { hold: 1 });
  assert.equal(await run.redirect(1.5).amend(A, () => 1.5), undefined);
  near(run.paid.spentUsd(), 3, "the run's cap: the source at its hold 1");
  near(await run.ledger.spentUsd(), 3.5, "the runner's ledger: the source at the 1.5 usage bills");
  assert.equal(await run.both.amend(A, () => 0.4), 1.5, "its own report commits the recorded amount");
  near(run.paid.spentUsd(), 3.5, "the run's cap: the source at 1.5 now");
  near(await run.ledger.spentUsd(), 3.5, "the runner's ledger: no second delta");
  const { line } = await run.usage();
  assert.equal(line("fal").usd, 1.5, "billed at 1.5, what the runner's ledger counted");
});

// A source whose own report above its hold was committed (the runner counts it at that amount) but whose acknowledgement
// was lost: a redirect after it is refused and counts nothing more, and the report's delivery later adds nothing either.
test("a source held at 1 whose own 1.5 report was committed but not acknowledged, then redirected: the runner counts 1.5 once", async (t) => {
  const run = await setup(t, { hold: 1 });
  const lost = run.ledger.over({ ...run.paid, amend: async (key, price) => { await price(undefined, key); throw new Error("the acknowledgement was lost"); } });
  await assert.rejects(lost.amend(A, () => 1.5), /the acknowledgement was lost/);
  near(await run.ledger.spentUsd(), 3.5, "the runner's ledger: the source at its committed 1.5, C at its hold");
  assert.equal(await run.redirect(1.5).amend(A, () => 1.5), undefined, "refused");
  near(await run.ledger.spentUsd(), 3.5, "the runner's ledger: nothing more for the redirect");
  assert.equal(await run.both.amend(A, () => 0.4), 1.5, "its own report delivers the committed amount");
  near(await run.ledger.spentUsd(), 3.5, "the runner's ledger: nothing more for the delivery");
  near(run.paid.spentUsd(), 3.5, "the run's cap: the same");
});

// The run read beside /usage once the run ended, for a source whose redirect was refused. Its journal turn has no figure
// (the redirect was refused), so the read would leave it out as a call with none (`cut_unpriced`); /usage bills it at the
// runner's recorded amount, and so does the read: its known lines, `tools_usd` and `billable_usd` never below /usage.
const readOf = async (run) => {
  const parts = await paidPartsOverStore(run.store, runId);
  const lines = await knownLinesOverStore(run.store, runId);
  return { tools_usd: parts.tools_usd, lines, billable: billableOfRead(null, null, parts.absorbed_usd, lines).billable_usd };
};
for (const hold of [1, 2]) {
  test(`the run read, source held ${hold} redirected at 1.5 and refused, C's own report 0.4: the read bills 1.9, as /usage`, async (t) => {
    const run = await setup(t, { hold });
    assert.equal(await run.redirect(1.5).amend(A, () => 1.5), undefined, "refused");
    assert.equal(await run.own(0.4), 0.4);
    const { line, total } = await run.usage();
    assert.deepEqual([line("fal").usd, line("other").usd, total.usd], [1.5, 0.4, 1.9], "/usage");
    assert.equal((await paidPartsOverStore(run.store, runId)).absorbed_usd, null, "the raw journal still lacks the source price");
    assert.deepEqual(await readOf(run), { tools_usd: 1.9, lines: { usd: 1.9, billable_usd: 1.9 }, billable: 1.9 }, "the read, at /usage's figures");
  });
  test(`the run read, source held ${hold} redirected at 1.5 and refused, C never reports: the read bills 1.5, C absorbed, as /usage`, async (t) => {
    const run = await setup(t, { hold });
    assert.equal(await run.redirect(1.5).amend(A, () => 1.5), undefined, "refused");
    const { line } = await run.usage();
    assert.equal(line("fal").usd, 1.5, "/usage: the source at the runner's amount");
    assert.equal(line("other").absorbed, "cut_unpriced", "/usage: C with no figure, absorbed");
    assert.deepEqual(await readOf(run), { tools_usd: 1.5, lines: { usd: 1.5, billable_usd: 1.5 }, billable: 1.5 }, "the read, at /usage's figures");
  });
}

test("the run read's learning room, source redirected at 1.5 and refused, C's own report 0.4: the job is read at 1.9, so a $5 cap leaves learning $3.10 of room", async (t) => {
  const run = await setup(t, { hold: 1 });
  assert.equal(await run.redirect(1.5).amend(A, () => 1.5), undefined, "refused");
  assert.equal(await run.own(0.4), 0.4);
  await run.usage();
  // As the run read reads it (run-read.ts allInViewOf): its cost unknown, its known lines, the job's figure from them.
  const { all, absorbed_usd, known_lines } = await runCostOverStore(run.store, runId, null, undefined, true);
  assert.deepEqual(known_lines, { usd: 1.9, billable_usd: 1.9 });
  const { billable_usd, usd } = billableOfRead(null, all?.usd ?? null, absorbed_usd, known_lines);
  assert.deepEqual({ billable_usd, usd }, { billable_usd: 1.9, usd: 1.9 }, "the job the room is read against");
  const spend = learningSpendOf({ capUsd: 5, usd, billableUsd: billable_usd, lines: { compile: 4, followup: 0, check: 0, shadow: 0 } });
  assert.deepEqual({ room: spend.room_usd, billable: spend.billable_usd, absorbed: spend.absorbed_usd, bill: spend.bill_usd }, { room: 3.1, billable: 3.1, absorbed: 0.9, bill: 5 }, "the room past the job's 1.9, the rest of learning absorbed");
});

test("the run read, controls: the source's own report committed after the refusal, and no redirect at all, read as before", async (t) => {
  // The source's own report commits the recorded 1.5 (B2): nothing in the journal is left with no figure but C, if unreported.
  const own = await setup(t, { hold: 1 });
  assert.equal(await own.redirect(1.5).amend(A, () => 1.5), undefined);
  assert.equal(await own.both.amend(A, () => 0.4), 1.5);
  assert.equal(await own.own(0.4), 0.4);
  await own.usage();
  assert.deepEqual(await readOf(own), { tools_usd: 1.9, lines: undefined, billable: null }, "every call has a figure: no known lines, the read's usd is the journal's own");
  // No redirect (B4): the source reports on its own receipt, C never does: C alone is absorbed, as before.
  const plain = await setup(t, { hold: 1 });
  assert.equal(await plain.both.amend(A, () => 0.9), 0.9);
  const { line } = await plain.usage();
  assert.equal(line("other").absorbed, "cut_unpriced");
  assert.deepEqual(await readOf(plain), { tools_usd: 0.9, lines: { usd: 0.9, billable_usd: 0.9 }, billable: 0.9 });
});

// Several sources each redirected with a report above its hold: the runner's ledger counts every one at the amount usage
// bills, so the excess over the holds adds up there and the runner admits no further work on the holds alone.
test("two sources held at 1, each redirected with a report of 10: the runner's ledger counts 20, as usage bills; the run's cap their holds", async (t) => {
  const B = "second-source-receipt";
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim(runId, "runner", { leaseMs: 60_000 });
  const sessions = memorySessionStore();
  const paid = await runCap({ sessions, capUsd: () => 40, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
  const ledger = runnerLedger(store, claim, 40, () => {});
  const both = ledger.over(paid);
  for (const id of [A, B]) {
    await both.admit({ id, name: "render", basis: "estimate", holdUsd: 1, chargedBy: "fal", reported: true });
    await both.settle(id, null, { awaitingCharge: { key: id } });
  }
  await both.admit({ id: C, name: "render", basis: "estimate", holdUsd: 2, chargedBy: "other", reported: true });
  await both.settle(C, null, { awaitingCharge: { key: C } });
  for (const id of [A, B]) {
    const onC = ledger.over({ ...paid, amend: (_, price) => paid.amend(C, async (...read) => { await price(...read); return 10; }) });
    assert.equal(await onC.amend(id, () => 10), undefined, "refused");
  }
  near(paid.spentUsd(), 1 + 1 + 2, "the run's cap: each source at its hold, C at its hold");
  near(await ledger.spentUsd(), 10 + 10 + 2, "the runner's ledger: each source at the 10 usage bills, C at its hold");
  const records = await sessions.read(TOOL_SESSION);
  const journal = store.journal(claim);
  const conversation = await journal.mintId();
  const writes = [1, conversation].map((id) => ({ type: "conversation", value: { id } }));
  for (const one of [{ kind: "agentrun.session.key", data: { key: TOOL_SESSION, conversation } }, ...records]) {
    writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: one.kind === "agentrun.session.key" ? 1 : conversation, ...one } });
  }
  await commitWrites(journal, writes, BACKGROUND_CONTEXT);
  await store.runs.update(claim, { state: "ended", outcome: "completed", endedAt: T0 + 1_000 });
  const { lines } = await runUsageOverStore(store, runId);
  near(lines.find((line) => line.charged_by === "fal").usd, 20, "usage bills both sources at 10");
});

// A priced source (a fal job at its charge, its ceiling that charge) redirected onto an unknown receipt: refused the same
// way, its record only for a report below the charge, which is all the runner would ever have lowered it to.
for (const [report, recorded] of [[0.5, true], [2, false], [3, false]]) test(`a priced source redirected onto an unknown receipt, report ${report}: both sides keep it at its charge`, async (t) => {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim(runId, "runner", { leaseMs: 60_000 });
  const sessions = memorySessionStore();
  const paid = await runCap({ sessions, capUsd: () => 20, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
  const logs = [];
  const ledger = runnerLedger(store, claim, 40, (line) => logs.push(line));
  const both = ledger.over(paid);
  await both.admit({ id: A, name: "fal fal-ai/flux/schnell", basis: "quote", holdUsd: 2, chargedBy: "fal" });
  await both.settle(A, 2, { awaitingCharge: { key: A, unitUsd: 2 / 764, ceilingUsd: 2 } });
  await both.admit({ id: C, name: "render", basis: "estimate", holdUsd: 2, chargedBy: "other", reported: true });
  await both.settle(C, null, { awaitingCharge: { key: C } });
  const child = ledger.over({ ...paid, amend: (_, price) => paid.amend(C, async (unit, matched, ceiling) => { await price(unit, matched, ceiling); return report; }) });
  assert.equal(await child.amend(A, (_unit, _receipt, ceiling) => (ceiling === undefined ? undefined : report)), undefined);
  near(paid.spentUsd(), 4, "the run's cap: the job at its charge, C at its hold");
  near(await ledger.spentUsd(), 4, "the runner's ledger: the same");
  const row = await store.settings.get(runnerLedgerKey(runId));
  assert.deepEqual(row.mismatches, recorded ? [{ intended: digest(A), observed: digest(C), usd: report, refused: true }] : undefined);
  assert.equal(logs.length, 1);
  assert.match(logs[0], recorded ? /event=charge_mismatch .* runner_usd=0.5 child_usd=refused$/ : /event=charge_redirected .* runner_usd=unknown$/);
});

// A refused redirect wrote nothing on C, so C's own report at exactly the source's refused amount is C's own and is billed,
// once: nothing on C is set aside as a redirected copy, whatever its amount. Through the run's ledger, and written on its
// turn beside the run's records; 0.4 is the control at another amount.
test("C's own report through the run's ledger at exactly the source's refused amount is billed once", async (t) => {
  const run = await setup(t);
  assert.equal(await run.redirect(1.5).amend(A, () => 1.5), undefined);
  assert.equal(await run.own(1.5), 1.5);
  near(run.paid.spentUsd(), 3.5, "the run's cap: the source at its hold 2, C at 1.5");
  near(await run.ledger.spentUsd(), 3.5, "the runner's ledger: the same");
  const { line, total } = await run.usage();
  assert.equal(line("fal").usd, 1.5);
  assert.deepEqual([line("other").usd, line("other").absorbed, line("other").billable], [1.5, undefined, true], "C billed at its own report");
  near(total.usd, 3, "the run's total: the source and C, each once");
});

for (const own of [1.5, 0.4]) test(`C's own report on its turn at ${own}, after a refused redirect at 1.5, is billed once`, async (t) => {
  const run = await setup(t);
  assert.equal(await run.redirect(1.5).amend(A, () => 1.5), undefined);
  const { line, total } = await run.usage(own);
  assert.equal(line("fal").usd, 1.5);
  assert.deepEqual([line("other").usd, line("other").absorbed, line("other").billable], [own, undefined, true], "C billed at its own report");
  near(total.usd, 1.5 + own, "the run's total: the source and C, each once");
});

const outcome = async (pending) => {
  try {
    return { value: await pending };
  } catch (error) {
    return { thrown: String(error?.message ?? error) };
  }
};

// A claim that lost the run, its ledger's row still in memory: a refused redirect gets the loss, as a commit would.
for (const [what, price] of [["priced by the runner", () => 1.5], ["the runner has no amount for", () => undefined]]) test(`a superseded claim that redirects a report ${what} onto an unknown receipt gets the claim's loss and logs nothing`, async (t) => {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim(runId, "runner", { leaseMs: 60_000 });
  const sessions = memorySessionStore();
  const paid = await runCap({ sessions, capUsd: () => 20, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
  const logs = [];
  const stale = runnerLedger(store, claim, 40, (line) => logs.push(line));
  const both = stale.over(paid);
  await both.admit({ id: A, name: "render", basis: "estimate", holdUsd: 2, chargedBy: "fal", reported: true });
  await both.settle(A, null, { awaitingCharge: { key: A } });
  await both.admit({ id: C, name: "render", basis: "estimate", holdUsd: 2, chargedBy: "other", reported: true });
  await both.settle(C, 2);
  // A settle's write lands after it returns: wait for it, so the claim's release follows it.
  await stale.spentUsd();
  await store.release(claim, { cut: "drain" });
  const next = await store.claim(runId, "successor", { leaseMs: 60_000 });
  const holder = runnerLedger(store, next, 40);
  near(await holder.spentUsd(), 4, "the next claim holds the ledger");
  const before = await store.settings.get(runnerLedgerKey(runId));
  const got = await outcome(stale.over({ ...paid, amend: async (_, ask) => { await ask(undefined, C); return 1.5; } }).amend(A, price));
  assert.match(got.thrown ?? "", /is no longer the run's, so nothing was written|written by another claim/, JSON.stringify(got));
  assert.deepEqual(logs, [], "no mismatch or redirect line");
  assert.deepEqual(await store.settings.get(runnerLedgerKey(runId)), before, "nothing written");
});

test("a charge in another conversation cannot withhold an independent paid price on a failed check", () => {
  const entries = [
    { conversationId: 1, kind: "agentrun.session.key", data: { key: TOOL_SESSION, conversation: 2 } },
    { conversationId: 2, kind: "runner.turn", data: { turn: 1, usd: 2.6, awaitingCharge: { key: A, ceilingUsd: 2.6 } } },
    { conversationId: 2, kind: "runner.turn", data: { turn: 2, usd: 0.9, awaitingCharge: { key: C } } },
    { conversationId: 3, kind: "runner.charge", data: { turn: 2, key: C, usd: 0.9 } },
  ];
  const cost = runCostOf(receiptProjection(entries)(null));
  assert.deepEqual([cost.usd, cost.known, cost.unpriced], [null, 0.9, 1]);
});

// An estimated job's source (its receipt names a unit bound) is the exception to the refusal: its report is its stated
// cost, only lowering its estimate within its limits, so the runner commits it as its own report wherever the child
// acknowledges it, as before redirects were refused. The child's report on the other receipt is undone in usage. A
// source with no unit bound redirected the same way is still refused, both sides keeping it at its hold. The child's
// report on the other receipt at the runner's own amount is recorded too, so usage still undoes it there.
for (const [estimated, child] of [[true, 0.9], [true, 0.4], [false, 0.9]]) test(`a fal job cut at its estimate${estimated ? "" : ", its receipt naming no unit bound,"} whose own report lands on another receipt (the child's report there ${child}): ${estimated ? "committed at its report, as its own" : "refused, kept at its hold"}`, async (t) => {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim(runId, "runner", { leaseMs: 60_000 });
  const sessions = memorySessionStore();
  const open = async () => runCap({ sessions, capUsd: () => 20, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
  const logs = [];
  const first = runnerLedger(store, claim, 40, (line) => logs.push(line)).over(await open());
  await first.admit({ id: C, name: "render", basis: "estimate", holdUsd: 2, chargedBy: "other", reported: true });
  await first.settle(C, null, { awaitingCharge: { key: C } });
  await first.admit({ id: A, name: "fal lightricks/ltx-2.5/text-to-video/fast", basis: "estimate", holdUsd: 2.6, chargedBy: "fal", pending: true });
  await first.rememberCharge(A, { key: A, ceilingUsd: 2.6, limitUsd: 2.6, ...(estimated ? { unitLimit: 260 } : {}) });
  // The claim is lost: the next one's cap cuts the pending job at its hold, with its receipt.
  const paid = await open();
  const ledger = runnerLedger(store, claim, 40, (line) => logs.push(line));
  await ledger.over({ ...paid, amend: (_, price) => paid.amend(C, async (...read) => { await price(...read); return child; }) }).amend(A, () => 0.4);
  const records = await sessions.read(TOOL_SESSION);
  const row = await store.settings.get(runnerLedgerKey(runId));
  assert.deepEqual(row.mismatches.map(({ intended, observed, usd }) => ({ intended, observed, usd })), [{ intended: digest(A), observed: digest(C), usd: 0.4 }]);
  assert.equal(row.mismatches[0].report !== undefined, estimated && child !== 0.4, "the child's report on the other receipt, at another amount, is recorded to undo");
  assert.equal(row.mismatches[0].refused, estimated ? undefined : true, "only a refused redirect's record names no copy on the other receipt");
  near(await ledger.spentUsd(), estimated ? 2 + 0.4 : 2 + 2.6, "the runner's ledger");
  near(paid.spentUsd(), estimated ? 2.6 + child : 2 + 2.6, "the run's cap: what the kernel was told");
  assert.equal(logs.filter((line) => line.includes("event=charge_redirected")).length, 0);
  const journal = store.journal(claim);
  const conversation = await journal.mintId();
  const writes = [1, conversation].map((id) => ({ type: "conversation", value: { id } }));
  for (const one of [{ kind: "agentrun.session.key", data: { key: TOOL_SESSION, conversation } }, ...records]) {
    const conversationId = one.kind === "agentrun.session.key" ? 1 : conversation;
    writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId, ...one } });
  }
  await commitWrites(journal, writes, BACKGROUND_CONTEXT);
  await store.runs.update(claim, { state: "ended", outcome: "completed", endedAt: T0 + 1_000 });
  if (estimated) {
    // The child already folded the report on C. Until the redirect is readable,
    // neither that figure nor the source ceiling is a checked subtotal.
    const unavailable = source => new Proxy(source, {
      get(target, key) {
        if (key === "snapshot") return read => target.snapshot(inner => read(unavailable(inner)));
        if (key === "settings") return { ...target.settings, async get(name) {
          if (name === runnerLedgerKey(runId)) throw new Error("report unavailable");
          return target.settings.get(name);
        } };
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const from = unavailable(store);
    const { runRead } = runReadRoutes({
      ctx: BACKGROUND_CONTEXT, readSources: { store: from }, runReadDepsFor: () => ({ origin: "", serverSecrets: () => [] }),
      learning: "off", learningShown: async () => ({ name: x => x }),
    });
    const { cost } = await runRead(runId, "");
    assert.deepEqual([cost.usd, cost.so_far_usd, cost.unpriced, cost.billable_usd], [null, 0, 2, null]);
    assert.deepEqual((await runUsageOverStore(from, runId)).total, { usd: null, so_far_usd: 0, unpriced: 2 });
  }
  const { lines } = await runUsageOverStore(store, runId);
  near(lines.find((line) => line.charged_by === "fal").usd, 0.4, "the usage line: the job at the runner's report");
  assert.equal(lines.find((line) => line.charged_by === "other").usd, null, "the other receipt stays unknown");
  const cost = runCostOf((await journalRecords(store.readJournal(runId, LIGHT_JOURNAL), BACKGROUND_CONTEXT)).entries);
  const usd = cost.atMost > 0 ? null : cost.usd;
  const { absorbed_usd } = await paidPartsOverStore(store, runId);
  if (estimated) {
    near(usd, 2.6 + child, "cost.usd: the journal's booking, settled");
    near(billableUsdOf(usd, absorbed_usd), 2.6 + child, "cost.billable_usd: settled, never null");
  } else {
    assert.equal(usd, null, "cost.usd: the source still held, its charge unknown");
  }
});

// A runner ledger with a turn budget mints a ledgerId per step and keeps each step's charge (`charges[ledgerId]`) and the
// turn's `settled`. A refused redirect writes neither; the source's own report commits its amount once; an estimated
// job's report committed across a redirect (the exception) goes through the same commit, once.
const onto = (ledger, paid, dest, child) => ledger.over({ ...paid, amend: (_, price) => paid.amend(dest, async (unit, matched, ceiling) => { await price(unit, matched, ceiling); return child; }) });
const budget = (turnId = "turn-1") => async () => ({ turnId, baselineSequence: 0, guardUsd: 40, spentUsd: 0, earlierUsd: 0, heldUsd: 0, earlierHeldUsd: 0 });
async function turned(t) {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim(runId, "runner", { leaseMs: 60_000 });
  const sessions = memorySessionStore();
  const open = async () => runCap({ sessions, capUsd: () => 20, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
  const make = (c = claim, limits) => runnerLedger(store, c, 40, () => {}, undefined, budget(), limits);
  return { store, claim, open, make, row: () => store.settings.get(runnerLedgerKey(runId)) };
}
const turnFacts = (row) => ({ turn: row.turn ? { id: row.turn.id, settled: row.turn.settled } : null, charges: Object.values(row.charges ?? {}).map((c) => c.micros).sort((a, b) => a - b), settled: row.settled });

test("an outstanding fal source prevents buying a redirect destination", async t => {
  const r = await turned(t);
  const ledger = r.make();
  const both = ledger.over(await r.open());
  await both.admit({ id: A, name: "render", basis: "estimate", holdUsd: 2, chargedBy: "fal", reported: true });
  await both.settle(A, null, { awaitingCharge: { key: A } });
  await assert.rejects(both.admit({ id: C, name: "render", basis: "estimate", holdUsd: 2, chargedBy: "other", reported: true }), /still unknown/);
  await ledger.spentUsd();
  assert.deepEqual(turnFacts(await r.row()), { turn: { id: "turn-1", settled: 2000000 }, charges: [2000000], settled: 2000000 });
});

test("with a turn budget, a refused redirect writes no turn charge, and the source's own report commits its amount once", async (t) => {
  const r = await turned(t);
  const paid = await r.open();
  const ledger = r.make();
  const both = ledger.over(paid);
  await both.admit({ id: C, name: "render", basis: "estimate", holdUsd: 2, chargedBy: "other", reported: true });
  await both.settle(C, null, { awaitingCharge: { key: C } });
  await both.admit({ id: A, name: "render", basis: "estimate", holdUsd: 2, chargedBy: "fal", reported: true });
  await both.settle(A, null, { awaitingCharge: { key: A } });
  // A settle's write lands after it returns: wait for it before the first read of the row.
  await ledger.spentUsd();
  const before = turnFacts(await r.row());
  const ledgerIdA = (await r.row()).awaiting[A]?.ledgerId;
  assert.ok(ledgerIdA, "a turn budget mints a ledgerId for the step");
  assert.equal(await onto(ledger, paid, C, 1.5).amend(A, () => 1.5), undefined);
  assert.equal(await onto(ledger, paid, C, 1.5).amend(A, () => 1.5), undefined);
  assert.deepEqual(turnFacts(await r.row()), before, "a refused redirect changes no turn charge, no turn settle, no run settle");
  assert.equal(await both.amend(A, () => 0.4), 1.5);
  const committed = turnFacts(await r.row());
  assert.equal(committed.turn.settled - before.turn.settled, 1_500_000 - 2_000_000, "the turn moves by the commit's delta, once");
  assert.equal(committed.settled - before.settled, 1_500_000 - 2_000_000);
  assert.equal((await r.row()).charges[ledgerIdA].micros, 1_500_000, "the step's charge holds the source at 1.5, once");
  await both.amend(A, () => 0.4);
  assert.deepEqual(turnFacts(await r.row()), committed, "a repeat adds nothing");
  near(paid.spentUsd(), 3.5, "the cap");
  near(await ledger.spentUsd(), 3.5, "the runner");
});

test("with a turn budget, a refused redirect above the source's hold raises the step's charge and the turn by the excess once; its own report adds nothing", async (t) => {
  const r = await turned(t);
  const paid = await r.open();
  const ledger = r.make(r.claim, { timeUsd: 0, otherUsd: 0, allowances: [{ provider: "fal", usd: 2 }] });
  const both = ledger.over(paid);
  await both.admit({ id: C, name: "render", basis: "estimate", holdUsd: 2, chargedBy: "other", reported: true });
  await both.settle(C, null, { awaitingCharge: { key: C } });
  await both.admit({ id: A, name: "render", basis: "estimate", holdUsd: 1, chargedBy: "fal", reported: true });
  await both.settle(A, null, { awaitingCharge: { key: A } });
  await ledger.spentUsd();
  const before = turnFacts(await r.row());
  const ledgerIdA = (await r.row()).awaiting[A]?.ledgerId;
  assert.ok(ledgerIdA, "a turn budget mints a ledgerId for the step");
  assert.equal(await onto(ledger, paid, C, 1.5).amend(A, () => 1.5), undefined, "refused");
  const raised = turnFacts(await r.row());
  assert.deepEqual((await r.row()).by, { fal: 1_500_000, other: 2_000_000 });
  assert.equal(raised.turn.settled - before.turn.settled, 500_000, "the turn moves by the excess over the hold");
  assert.equal(raised.settled - before.settled, 500_000, "the run's settled the same");
  assert.equal((await r.row()).charges[ledgerIdA].micros, 1_500_000, "the step's charge holds the source at 1.5");
  assert.equal(await onto(ledger, paid, C, 1.5).amend(A, () => 1.5), undefined);
  assert.equal(await both.amend(A, () => 0.4), 1.5, "its own report commits the recorded amount");
  assert.deepEqual((await r.row()).by, { fal: 1_500_000, other: 2_000_000 });
  assert.deepEqual(turnFacts(await r.row()), raised, "a repeat redirect and the own report add nothing");
  near(paid.spentUsd(), 3.5, "the cap");
  near(await ledger.spentUsd(), 3.5, "the runner");
});

for (const reclaim of [false, true]) test(`with a turn budget, an estimated job's report committed across a redirect counts once in the turn${reclaim ? ", after a reclaim" : ""}`, async (t) => {
  const r = await turned(t);
  const l1 = r.make();
  const first = l1.over(await r.open());
  await first.admit({ id: C, name: "render", basis: "estimate", holdUsd: 2, chargedBy: "other", reported: true });
  await first.settle(C, null, { awaitingCharge: { key: C } });
  await first.admit({ id: A, name: "fal lightricks/ltx-2.5/text-to-video/fast", basis: "estimate", holdUsd: 2.6, chargedBy: "fal", pending: true });
  await first.rememberCharge(A, { key: A, ceilingUsd: 2.6, limitUsd: 2.6, unitLimit: 260 });
  let claim = r.claim;
  if (reclaim) {
    await l1.spentUsd();
    await r.store.release(claim, { cut: "drain" });
    claim = await r.store.claim(runId, "successor", { leaseMs: 60_000 });
  }
  const paid = await r.open();
  const ledger = r.make(claim);
  await ledger.spentUsd();
  const rowBefore = await r.row();
  const before = turnFacts(rowBefore);
  const ledgerIdA = (rowBefore.awaiting?.[A] ?? rowBefore.open?.[A])?.ledgerId;
  assert.ok(before.turn, "the turn budget opened a turn");
  await onto(ledger, paid, C, 0.9).amend(A, () => 0.4);
  const committed = turnFacts(await r.row());
  const runDelta = committed.settled - before.settled;
  assert.notEqual(runDelta, 0, "the report committed");
  assert.equal(committed.turn.settled - before.turn.settled, runDelta, "the turn moves by the run's delta, once, not twice");
  assert.ok(ledgerIdA, "a turn budget mints a ledgerId for the step");
  assert.equal((await r.row()).charges[ledgerIdA]?.micros, 400_000, "the step's charge holds the report, once");
  await onto(ledger, paid, C, 0.9).amend(A, () => 0.4);
  await ledger.over(paid).amend(A, () => 0.4);
  assert.deepEqual(turnFacts(await r.row()), committed, "a repeat redirect and the own report add nothing");
  near(await ledger.spentUsd(), 2 + 0.4, "the runner's ledger");
});

// Hostile children on the redirect path: a wrong receipt, a double callback, a callback kept past its amend, a report
// after the run ended. Each row asserts the runner's figure beside the run's cap and what usage bills.
const late = (run, onto) => {
  let kept;
  const child = run.ledger.over({ ...run.paid, amend: async (key, price) => {
    kept = () => (onto ? run.paid.amend(onto, async (...read) => { await price(...read); return 1.5; }) : run.paid.amend(key, price));
    return undefined;
  } });
  return { child, replay: () => kept() };
};

test("hostile: a child that books the source's report on a wrong receipt is refused; the runner counts both at their holds", async (t) => {
  const run = await setup(t);
  assert.equal(await run.redirect(1.5).amend(A, () => 1.5), undefined);
  near(await run.ledger.spentUsd(), 4, "the runner's ledger");
  near(run.paid.spentUsd(), 4, "the run's cap");
  const row = await run.row();
  assert.deepEqual([row.awaiting[A]?.usd, row.awaiting[C]?.usd], [2_000_000, 2_000_000], "both receipts still awaiting at their holds");
  const { line } = await run.usage();
  assert.equal(line("fal").usd, 1.5);
  assert.equal(line("other").usd, null);
});

test("hostile: a child that calls the price callback twice on the source's own receipt commits it once", async (t) => {
  const run = await setup(t);
  const twice = run.ledger.over({ ...run.paid, amend: (key, price) => run.paid.amend(key, async (...read) => { const usd = await price(...read); await price(...read); return usd; }) });
  assert.equal(await twice.amend(A, () => 1.5), 1.5);
  near(await run.ledger.spentUsd(), 3.5, "the runner's ledger: the source at 1.5, once");
  near(run.paid.spentUsd(), 3.5, "the run's cap: the same");
  assert.equal((await run.row()).mismatches, undefined);
  const { line } = await run.usage();
  assert.equal(line("fal").usd, 1.5);
});

test("hostile: a child that first names another receipt, then the source's own, is refused; the runner keeps the source at its hold", async (t) => {
  const run = await setup(t);
  const flip = run.ledger.over({ ...run.paid, amend: async (key, price) => { await price(undefined, C).catch(() => undefined); return run.paid.amend(key, price); } });
  assert.equal((await outcome(flip.amend(A, () => 1.5))).value, undefined);
  near(await run.ledger.spentUsd(), 4, "the runner's ledger");
  near(run.paid.spentUsd(), 4, "the run's cap");
  const row = await run.row();
  assert.ok(row.awaiting[A], "the source's receipt still awaits its report");
  assert.deepEqual(row.mismatches, [{ intended: digest(A), observed: digest(C), usd: 1.5, refused: true }]);
  const { line } = await run.usage();
  assert.equal(line("fal").usd, 1.5);
});

for (const onto of [undefined, C]) test(`hostile: a child that keeps the price callback and calls it after its amend returned${onto ? ", onto another receipt" : ""}: the runner keeps both at their holds`, async (t) => {
  const run = await setup(t);
  const { child, replay } = late(run, onto);
  assert.equal(await child.amend(A, () => 1.5), undefined);
  const after = await outcome(replay());
  near(await run.ledger.spentUsd(), 4, "the runner's ledger: nothing committed after the amend returned");
  near(run.paid.spentUsd(), onto ? 3.5 : 4, "the run's cap: what the child booked");
  const row = await run.row();
  assert.deepEqual([row.awaiting[A]?.usd, row.awaiting[C]?.usd], [2_000_000, 2_000_000]);
  assert.equal(row.mismatches, undefined);
  const { line } = await run.usage();
  assert.equal(line("fal").usd, null, JSON.stringify(after));
  assert.equal(line("other").usd, onto ? 1.5 : null);
});

for (const redirected of [false, true]) test(`hostile: a ${redirected ? "redirected " : ""}report after the run ended is fenced and writes nothing`, async (t) => {
  const run = await setup(t);
  await run.ledger.spentUsd();
  await run.store.runs.update(run.claim, { state: "ended", outcome: "completed", endedAt: T0 + 1_000 });
  const before = await run.row();
  const got = await outcome((redirected ? run.redirect(1.5) : run.both).amend(A, () => 1.5));
  assert.match(got.thrown ?? "", /is no longer the run's, so nothing was written/, JSON.stringify(got));
  assert.deepEqual(await run.row(), before, "nothing written");
  near(await run.ledger.spentUsd(), 4, "the runner's ledger");
  near(run.paid.spentUsd(), 4, "the run's cap");
});

test("with a turn budget, a source held at 1 whose own 1.5 report was committed but not acknowledged, then redirected: the turn and its charge count 1.5 once", async (t) => {
  const r = await turned(t);
  const paid = await r.open();
  const ledger = r.make();
  const both = ledger.over(paid);
  await both.admit({ id: C, name: "render", basis: "estimate", holdUsd: 2, chargedBy: "other", reported: true });
  await both.settle(C, null, { awaitingCharge: { key: C } });
  await both.admit({ id: A, name: "render", basis: "estimate", holdUsd: 1, chargedBy: "fal", reported: true });
  await both.settle(A, null, { awaitingCharge: { key: A } });
  await ledger.spentUsd();
  const id = (await r.row()).awaiting[A].ledgerId;
  const lost = ledger.over({ ...paid, amend: async (key, price) => { await price(undefined, key); throw new Error("the acknowledgement was lost"); } });
  await assert.rejects(lost.amend(A, () => 1.5), /the acknowledgement was lost/);
  const committed = await r.row();
  assert.deepEqual([committed.settled, committed.turn.settled, committed.charges[id].micros], [3_500_000, 3_500_000, 1_500_000], "the commit counts 1.5 for the source");
  assert.equal(await onto(ledger, paid, C, 1.5).amend(A, () => 1.5), undefined, "refused");
  const after = await r.row();
  assert.deepEqual([after.settled, after.turn.settled, after.charges[id].micros], [3_500_000, 3_500_000, 1_500_000], "the redirect counts nothing more: settled, the turn and the source's charge as the commit left them");
  assert.equal(await both.amend(A, () => 0.4), 1.5, "its delivery is the committed amount");
  near(await ledger.spentUsd(), 3.5, "the runner counts the source at 1.5 once");
  near(paid.spentUsd(), 3.5, "the run's cap counts it once");
});

for (const priced of [true, false]) {
  test("live report after a refused redirect, other receipt priced " + priced, async t => {
    const run = await setup(t, { hold: 1, live: true });
    assert.equal(await run.redirect(1.5).amend(A, () => 1.5), undefined);
    if (priced) assert.equal(await run.own(0.4), 0.4);
    const { line } = await run.usage();
    assert.equal(line("fal").usd, 1.5);
    assert.equal(line("other").usd, priced ? 0.4 : null);
    const expected = priced ? { usd: 1.9, billable_usd: 1.9 } : undefined;
    const read = await readOf(run);
    assert.equal(read.tools_usd, priced ? 1.9 : null);
    assert.deepEqual(read.lines, expected);
    const result = await runCostOverStore(run.store, runId, null, undefined, true);
    assert.deepEqual(result.known_lines, expected);
  });
}
