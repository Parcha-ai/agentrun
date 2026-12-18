import assert from "node:assert/strict";
import { test } from "node:test";
import { agentWithRevision, storeOn, T0 } from "./store-helpers.mjs";
import { raw, sqliteOnly } from "./store-target.mjs";

const scope = { source: "example", kind: "session", id: "cafe\u0301:02", version: "001" };
const runId = "run-1";
const iso = (ms) => new Date(ms).toISOString();

async function started(t, extra = {}) {
  const fixture = await storeOn(t);
  const { store } = fixture;
  await agentWithRevision(store);
  const run = { id: runId, agentId: "agent-1", revisionId: "rev-1" };
  await store.runs.create({ ...run, id: "ordinary" }, { body: {} });
  await store.runs.create(run, { body: { input: {}, title: "Example", place: { mode: "runner" },
    ...extra, host_scope: scope, features: { live_usage_v1: true, turn_budget_v1: true } } });
  const launch = await store.runs.launch(runId);
  assert.ok(launch.body.turn_id);
  return { ...fixture, usage: store.usageSnapshots, turnId: launch.body.turn_id };
}

function time(turnId, revision, claimEpoch = 0) {
  return { runId, turnId, revision, claimEpoch, source: "compute_time", observedThrough: iso(T0), complete: true,
    lines: [{ sourceLineId: "cpu", provider: "example", unit: "vcpu_second", quantity: "2.0", providerMicros: 10,
      turnId, attempt: 1, billable: true, resource: "vcpu", basis: "estimate" }] };
}

test("launch and snapshots keep scope across restart, stale publishers and competing revisions", async (t) => {
  const { store, file, usage, turnId } = await started(t);
  assert.equal(await usage.head("ordinary"), undefined);
  const head = await usage.head(runId);
  assert.deepEqual(head, { runId, turnId, initialTurnId: turnId, turnBudgetV1: true, sequence: 0, baselineSequence: 0 });
  const other = (await storeOn(t, { file, role: "runner" })).store.usageSnapshots;
  const sample = time(turnId, 1);
  const answers = await Promise.all([usage.recordTimeSample(sample), other.recordTimeSample(sample)]);
  assert.deepEqual(answers.sort(), ["duplicate", "stored"]);
  await assert.rejects(other.recordTimeSample({ ...sample, lines: [] }), /conflict/);
  const before = await other.cut(runId, 1);
  assert.deepEqual(before.hostScope, scope);
  assert.equal(before.complete, false);
  assert.equal(before.lines[0].providerMicros, 10);
  assert.equal(await other.recordTimeSample({ ...sample, revision: 2, complete: false, lines: [] }), "stored");
  assert.deepEqual((await usage.cut(runId, 2)).lines, before.lines);
  assert.equal(await usage.recordTimeSample({ ...sample, revision: 3 }), "stored");
  assert.equal((await other.head(runId)).sequence, 3);
  assert.equal(await usage.recordTimeSample({ ...sample, revision: 5 }), "stale");
  await assert.rejects(usage.cut(runId, 5), { name: "UsageCutUnavailable" });
  const claim = await store.claim(runId, "example", { leaseMs: 20000 });
  assert.equal(await usage.recordTimeSample(time(turnId, 4)), "stale");
  const correction = time(turnId, 4, claim.epoch);
  correction.lines[0].providerMicros = 7;
  assert.equal(await other.recordTimeSample(correction), "stored");
  assert.deepEqual((await usage.cut(runId, 4)).lines.map(x => x.providerMicros), [7]);
  assert.deepEqual(await other.cut(runId, 1), before);
});

test("a negotiated run with no cut cannot fall back to an ordinary launch", async t => {
  const { file, usage } = await started(t);
  const tx = await raw(file);
  t.after(() => tx.close());
  await tx.run("DELETE FROM usage_cuts WHERE run_id = ?", runId);
  await assert.rejects(usage.head(runId), { name: "UsageCutUnavailable" });
});

test("a control cannot advance an incomplete cut", async t => {
  const { advanceUsageControl } = await import("../dist/store/usage-snapshots.js");
  const { file, usage, turnId } = await started(t);
  await usage.recordTimeSample(time(turnId, 1));
  const tx = await raw(file);
  t.after(() => tx.close());
  await assert.rejects(advanceUsageControl(tx, runId, turnId), { name: "UsageCutUnavailable" });
  assert.equal((await usage.head(runId)).sequence, 1);
});

for (const reason of ["uncertified end", "reused turn", "early observation", "outstanding hold", "open computer"]) {
  test("a complete cut cannot start a follow-up with " + reason, async t => {
    const { consumeUsageEndCut } = await import("../dist/store/usage-snapshots.js");
    const { store, file, usage, turnId, clock } = await started(t);
    const claim = await store.claim(runId, "runner", { leaseMs: 30000 });
    const journal = epoch => usage.recordSource({ ...time(turnId, 1, epoch), source: "journal", lines: [], unmatched: [] });
    if (reason === "uncertified end") await journal(claim.epoch);
    if (reason === "early observation") clock.now++;
    await store.runs.update(claim, { state: "ended", costUsd: 0 });
    const { epoch, endedAt } = await store.runs.get(runId);
    if (reason !== "uncertified end") await journal(epoch);
    const compute = time(turnId, 2, epoch);
    if (reason === "open computer") compute.lines[0].openComputers = 1;
    await usage.recordTimeSample(compute);
    await usage.recordTimeSample({ ...time(turnId, 3, epoch), source: "browser_time", lines: [] });
    const unmatched = reason === "outstanding hold" ? [{ turnId, callId: "one", meter: "tools", provider: "example",
      charged_by: "example", reservedProviderMicros: 5 }] : [];
    await usage.recordSource({ ...time(turnId, 4, epoch), source: "tools", lines: [], unmatched });
    await usage.recordSource({ ...time(turnId, 5, epoch), source: "gateway", lines: [], unmatched: [] });
    assert.equal((await usage.cut(runId, 5)).complete, true);
    const tx = await raw(file);
    t.after(() => tx.close());
    await tx.exec("BEGIN");
    try {
      await assert.rejects(consumeUsageEndCut(tx, { runId, turnId, completedTurn: epoch + "." + endedAt,
        nextTurnId: reason === "reused turn" ? turnId : "second" }), { name: "UsageCutUnavailable" });
    } finally {
      await tx.exec("ROLLBACK");
    }
    assert.equal((await usage.head(runId)).sequence, 5);
  });
}

test("a control pins spend and expiry, and only a complete end cut can advance the turn", async (t) => {
  const { store, file, usage, turnId } = await started(t);
  const { consumeUsageEndCut, advanceUsageControl } = await import("../dist/store/usage-snapshots.js");
  const claim = await store.claim(runId, "runner", { leaseMs: 30000 });
  await store.runs.update(claim, { state: "ended", summary: "Done.", costUsd: 0 });
  const end = await store.runs.get(runId);
  const request = { runId, turnId, completedTurn: end.epoch + "." + end.endedAt, nextTurnId: "second" };
  const tx = await raw(file);
  t.after(() => tx.close());
  await usage.recordTimeSample(time(turnId, 1, end.epoch));
  await assert.rejects(consumeUsageEndCut(tx, request), { name: "UsageCutUnavailable" });
  for (const source of ["browser_time", "tools", "journal", "gateway"]) {
    const revision = (await usage.head(runId)).sequence + 1;
    const sample = { ...time(turnId, revision, end.epoch), source, lines: [] };
    if (source === "browser_time") await usage.recordTimeSample(sample);
    else await usage.recordSource({ ...sample, unmatched: [], ...(source === "gateway" ? { validUntil: iso(T0 + 5000) } : {}) });
  }
  const previous = await usage.cut(runId, 5);
  assert.equal(previous.complete, true);
  assert.equal(previous.validUntil, iso(T0 + 5000));
  await tx.exec("BEGIN");
  const raised = await advanceUsageControl(tx, runId, turnId);
  const resumed = await advanceUsageControl(tx, runId, turnId);
  assert.deepEqual(raised, { ...previous, sequence: 6 });
  assert.deepEqual(resumed, { ...previous, sequence: 7 });
  await tx.exec("COMMIT");
  await tx.exec("BEGIN");
  const opened = await consumeUsageEndCut(tx, request);
  assert.equal(opened.baselineSequence, 7);
  assert.equal(opened.sequence, 8);
  await tx.exec("ROLLBACK");
  assert.equal((await usage.head(runId)).sequence, 7);
  await tx.exec("BEGIN");
  await consumeUsageEndCut(tx, request);
  await tx.exec("COMMIT");
  assert.deepEqual(await usage.turns(runId), [{ turnId, afterEpoch: 0 }, { turnId: "second", afterEpoch: claim.epoch }]);
  assert.equal((await usage.cut(runId, 8)).lines[0].turnId, turnId);
  await assert.rejects(consumeUsageEndCut(tx, request));
  assert.equal(await usage.recordTimeSample(time(turnId, 9, end.epoch)), "stale");
});

test("the trusted live projection retains exact scope and evidence after DELETE", async (t) => {
  const { store, usage, turnId, file } = await started(t);
  const { liveUsageOverStore } = await import("../dist/run-usage.js");
  const claim = await store.claim(runId, "runner", { leaseMs: 30000 });
  await store.runs.update(claim, { state: "ended", costUsd: 0 });
  const epoch = (await store.runs.get(runId)).epoch;
  await usage.recordTimeSample(time(turnId, 1, epoch));
  const kept = { meters: null, spend: { usd: 0 } };
  await assert.rejects(store.runs.purge(runId, kept), { name: "UsageNotFinal" });
  assert.equal((await store.runs.get(runId)).purgedAt, null);
  assert.equal((await usage.head(runId)).sequence, 1);
  for (const [i, source] of ["browser_time", "tools", "gateway", "journal"].entries()) {
    await usage.recordSource({ ...time(turnId, i + 2, epoch), source, lines: [], unmatched: [] });
  }
  const before = await liveUsageOverStore(store, runId);
  assert.deepEqual(before.host_scope, scope);
  assert.equal(before.final, true);
  assert.equal(before.sequence, 5);
  await store.runs.purge(runId, { meters: null, spend: { usd: 0 } });
  await store.close();
  const reopened = await storeOn(t, { file });
  const after = await liveUsageOverStore(reopened.store, runId);
  assert.deepEqual(after, { ...before, purged_at: iso(T0) });
  assert.equal(await reopened.store.usageSnapshots.recordTimeSample(time(turnId, 6, epoch)), "stale");
  const correction = { ...time(turnId, 6, epoch), source: "gateway", lines: [], unmatched: [] };
  const snapshots = reopened.store.usageSnapshots;
  assert.equal(await snapshots.recordSource(correction), "stored");
  assert.equal(await snapshots.recordSource(correction), "duplicate");
  assert.deepEqual((await snapshots.cut(runId, 1)).hostScope, scope);
  assert.equal((await liveUsageOverStore(reopened.store, runId)).sequence, 6);
});

test("a journal observation uses the same snapshot for the turn, attempt and sequence", async (t) => {
  const { store, usage, turnId } = await started(t);
  const { usageJournalSample, liveUsageOverStore } = await import("../dist/run-usage.js");
  assert.equal(await usageJournalSample(store, "ordinary", T0), undefined);
  const sample = await usageJournalSample(store, runId, T0);
  assert.deepEqual(sample, {
    runId, turnId, source: "journal", revision: 1, claimEpoch: 0, observedThrough: iso(T0),
    complete: true, lines: [], unmatched: [],
  });
  assert.equal(await usage.recordSource(sample), "stored");
  const fresh = await liveUsageOverStore(store, runId, T0);
  assert.equal(fresh.complete, false);
  assert.equal(fresh.observed_through, null);
  assert.deepEqual(fresh.missing_sources, ["tools", "gateway", "compute_time", "browser_time"]);
  const expired = await liveUsageOverStore(store, runId, T0 + 15000);
  assert.ok(expired.missing_sources.includes("journal"));
  const hold = { turnId, callId: "call", meter: "tools", charged_by: "example", provider: "example", reservedProviderMicros: 9 };
  await usage.recordSource({ ...sample, source: "tools", revision: 2, unmatched: [hold] });
  assert.deepEqual((await usage.cut(runId, 2)).unmatched, [hold]);
  await assert.rejects(usage.recordSource({ ...sample, source: "gateway", revision: 3, unmatched: [hold] }), /duplicate/);
  assert.equal((await usage.head(runId)).sequence, 2);
  await usage.recordSource({ ...sample, source: "tools", revision: 3, unmatched: [] });
  assert.deepEqual((await usage.cut(runId, 3)).unmatched, []);
  assert.deepEqual((await usage.cut(runId, 2)).unmatched, [hold]);
});

test("a running GPU stays visible in the pinned and trusted time lines", async t => {
  const { store, usage, turnId } = await started(t);
  const { liveUsageOverStore } = await import("../dist/run-usage.js");
  const sample = time(turnId, 1);
  Object.assign(sample.lines[0], { resource: "gpu", unit: "gpu_second", gpuType: "example", openComputers: 1 });
  await usage.recordTimeSample(sample);
  const [line] = (await usage.cut(runId, 1)).lines;
  assert.equal(line.open_computers, 1);
  assert.equal(line.gpu_type, "example");
  const [wire] = (await liveUsageOverStore(store, runId, T0)).lines;
  assert.equal(wire.open_computers, 1);
  assert.equal(wire.gpu_type, "example");
  assert.equal("gpuType" in wire || "openComputers" in wire, false);
});

test("a running journal reports the booked model amount once and leaves local flights to the runner", async t => {
  const { store, usage, turnId } = await started(t);
  const { usageJournalSample } = await import("../dist/run-usage.js");
  const { commitWrites } = await import("@earendil-works/pi-durable/testing");
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const claim = await store.claim(runId, "runner", { leaseMs: 60000 });
  const journal = store.journal(claim);
  const conversation = await journal.mintId();
  const entry = async (conversationId, kind, data) => ({ type: "entry", value: { id: await journal.mintId(), conversationId, kind, data } });
  await commitWrites(journal, [
    { type: "conversation", value: { id: 1 } }, { type: "conversation", value: { id: conversation } },
    await entry(1, "agentrun.session.key", { key: "harness", conversation }),
    await entry(conversation, "runner.request", { turn: 1, model: "example/model", heldUsd: 0.04 }),
  ], BACKGROUND_CONTEXT);
  const flight = await usageJournalSample(store, runId, T0);
  assert.deepEqual(flight.unmatched, []);
  assert.ok(flight.lines.every(line => line.providerMicros === null));
  await commitWrites(journal, [
    await entry(conversation, "runner.turn", { turn: 1, usd: 0.02, bookedUsd: 0.02, rule: "answered" }),
  ], BACKGROUND_CONTEXT);
  const sample = await usageJournalSample(store, runId, T0);
  assert.equal(sample.claimEpoch, claim.epoch);
  assert.deepEqual(sample.lines.map(l => [l.turnId, l.providerMicros]), [[turnId, 20000]]);
  await usage.recordSource(sample);
  const next = await usageJournalSample(store, runId, T0);
  assert.deepEqual(next.lines, sample.lines);
  await usage.recordSource(next);
  assert.equal((await usage.cut(runId, 2)).lines.length, 1);

  // Each model makes its own cumulative group. 0.0001245 * 1e6 falls just below 124.5.
  const edges = [0, 0.0000005, 0.0000015, 0.0000025, 1.0000025, 0.0001245, 0.000124499999, -0.01];
  for (const [i, usd] of edges.entries()) {
    const turn = i + 2;
    await commitWrites(journal, [
      await entry(conversation, "runner.request", { turn, model: "example/edge-" + i }),
      await entry(conversation, "runner.turn", { turn, usd, bookedUsd: usd, rule: "answered" }),
    ], BACKGROUND_CONTEXT);
  }
  const measured = await usageJournalSample(store, runId, T0);
  const amounts = new Map(measured.lines.map(l => [l.model, l.providerMicros]));
  assert.deepEqual(edges.map((_, i) => amounts.get("example/edge-" + i)), [0, 1, 2, 3, 1000003, 125, 124, null]);
  assert.equal(measured.complete, false);
});

test("only a settled runner booking contributes overlap in the pinned journal, never on the wire", async t => {
  const { store, usage, turnId } = await started(t);
  const { usageJournalSample, liveUsageOverStore } = await import("../dist/run-usage.js");
  const { commitWrites } = await import("@earendil-works/pi-durable/testing");
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const claim = await store.claim(runId, "runner", { leaseMs: 60000 });
  const journal = store.journal(claim);
  const conversation = await journal.mintId();
  const entry = async (conversationId, kind, data) => ({ type: "entry", value: { id: await journal.mintId(), conversationId, kind, data } });
  const paid = (turn, ledgerId) => entry(conversation, "runner.request", {
    turn, ledgerId, model: "paid:job", heldUsd: 400, paid: true, charged_by: "example",
  });
  await commitWrites(journal, [
    { type: "conversation", value: { id: 1 } }, { type: "conversation", value: { id: conversation } },
    await entry(1, "agentrun.session.key", { key: "paid-tools", conversation }),
    await paid(1, "booked-step"),
    await entry(conversation, "runner.turn", { turn: 1, usd: 400, bookedUsd: 400, rule: "answered" }),
    await paid(2, "returned-step"),
    await entry(conversation, "runner.turn", { turn: 2, usd: 0, bookedUsd: 0, givenBack: true }),
  ], BACKGROUND_CONTEXT);
  const sample = await usageJournalSample(store, runId, T0);
  assert.equal(sample.lines[0].providerMicros, 400_000_000);
  assert.equal(await usage.recordSource(sample), "stored");
  for (const [i, source] of ["gateway", "tools", "browser_time", "compute_time"].entries()) {
    const base = { runId, turnId, claimEpoch: claim.epoch, source, revision: 2 + i,
      observedThrough: iso(T0), complete: true, lines: [] };
    const saved = i < 2 ? await usage.recordSource({ ...base, unmatched: [] }) : await usage.recordTimeSample(base);
    assert.equal(saved, "stored");
  }
  assert.deepEqual((await store.runs.turnBudget(claim)).journalThrough,
    { "paid-tools": { through: 2, rated: 400_000_000 } });
  assert.deepEqual((await store.runs.turnBudget(claim)).ledgerCharges,
    { "booked-step": { turnId, micros: 400_000_000 } });
  const { runnerLedger, runnerLedgerKey } = await import("../dist/runner/runner-ledger.js");
  const settled = 400_000_000;
  await store.settings.putIfAbsent(runnerLedgerKey(runId), {
    epoch: claim.epoch, settled, turn: { id: turnId, settled }, open: {},
    charges: { "booked-step": { turnId, micros: settled } },
  }, undefined, claim);
  const ledger = runnerLedger(store, claim, 1000, undefined, undefined, () => store.runs.turnBudget(claim));
  let nextId;
  const booking = ledger.over({ admit: async request => { nextId = request.ledgerId; }, settle: async () => {} });
  await booking.admit({ id: "next", name: "job", basis: "quote", holdUsd: 600 });
  await booking.settle("next", 100);
  assert.equal(await ledger.spentUsd(), 500);
  const compact = await usageJournalSample(store, runId, T0);
  assert.equal(compact.ledgerCharges, undefined);
  assert.equal(await usage.recordSource(compact), "stored");
  await assert.rejects(booking.admit({ id: "over", name: "job", basis: "quote", holdUsd: 501 }), { name: "CapRefusal" });
  await commitWrites(journal, [
    await paid(3, nextId),
    await entry(conversation, "runner.turn", { turn: 3, usd: 100, bookedUsd: 100, rule: "answered" }),
  ], BACKGROUND_CONTEXT);
  const extended = await usageJournalSample(store, runId, T0);
  assert.deepEqual(extended.ledgerCharges.map(charge => charge.id), [nextId]);
  assert.equal(await usage.recordSource(extended), "stored");
  await assert.rejects(booking.admit({ id: "still-over", name: "job", basis: "quote", holdUsd: 501 }), { name: "CapRefusal" });
  await booking.admit({ id: "fits", name: "job", basis: "quote", holdUsd: 500 });
  assert.doesNotMatch(JSON.stringify(await liveUsageOverStore(store, runId, T0)), /ledgerProof|ledgerCharges|booked-step/);
});

test("purge reads usage after acquiring the run lock", sqliteOnly("inject a racing write via the SQLite lock seam"), async t => {
  const { SQLITE } = await import("../dist/store/dialect.js");
  const { recordUsageSample } = await import("../dist/store/usage-snapshots.js");
  const { store, usage, turnId } = await started(t);
  const claim = await store.claim(runId, "runner", { leaseMs: 30000 });
  await store.runs.update(claim, { state: "ended", costUsd: 0 });
  const { epoch } = await store.runs.get(runId);
  for (const [i, source] of ["compute_time", "browser_time", "tools", "gateway", "journal"].entries()) {
    await usage.recordSource({ ...time(turnId, i + 1, epoch), source, lines: [], unmatched: [] });
  }
  await usage.checkPurge([runId]);
  // A writer that got the row first becomes visible when the purge's lock returns.
  let written = false;
  t.mock.method(SQLITE, "lockRow", async (tx, table, column, value, mode) => {
    if (table !== "runs" || value !== runId || mode !== "update" || written) return;
    written = true;
    assert.equal(await recordUsageSample(tx, { ...time(turnId, 6, epoch), complete: false }), "stored");
  });
  await assert.rejects(store.runs.purge(runId, { meters: null, spend: { usd: 0 } }),
    { name: "UsageNotFinal", missingSources: ["compute_time"] });
  assert.ok(written);
  assert.ok(await store.runs.launch(runId));
});

test("journal proof stops at a gap and advances only when the missing booking settles", async t => {
  const { store, usage } = await started(t, {
    max_cost_usd: 100, limits: { time_usd: 10, other_usd: 90, rates: { example: 1.25 } },
  });
  const { usageJournalSample, liveUsageOverStore } = await import("../dist/run-usage.js");
  const { commitWrites } = await import("@earendil-works/pi-durable/testing");
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const claim = await store.claim(runId, "runner", { leaseMs: 60000 });
  const journal = store.journal(claim);
  const conversation = await journal.mintId();
  const entry = async (kind, data, conversationId = conversation) =>
    ({ type: "entry", value: { id: await journal.mintId(), conversationId, kind, data } });
  const request = (turn, model = "example") => entry("runner.request", { turn, model, heldUsd: 10 });
  const settle = turn => entry("runner.turn", { turn, usd: turn, bookedUsd: turn, rule: "answered" });
  await commitWrites(journal, [
    { type: "conversation", value: { id: 1 } }, { type: "conversation", value: { id: conversation } },
    await entry("agentrun.session.key", { key: "example-session", conversation }, 1),
    await request(1), await settle(1), await request(2, "other"), await request(3), await settle(3),
  ], BACKGROUND_CONTEXT);
  for (const [through, rated] of [[1, 1_250_000], [3, 7_500_000]]) {
    if (through === 3) await commitWrites(journal, [await settle(2)], BACKGROUND_CONTEXT);
    const sample = await usageJournalSample(store, runId, T0);
    assert.deepEqual(sample.journalThrough["example-session"], { through, rated });
    if (through === 1) continue; // an open request can also leave this sample incomplete
    assert.equal(await usage.recordSource(sample), "stored");
    const pinned = await usage.cut(runId, sample.revision);
    assert.deepEqual(pinned.journalThrough, { "example-session": { through, rated } });
    assert.doesNotMatch(JSON.stringify(await liveUsageOverStore(store, runId, T0)), /journalThrough|example-session/);
  }
  await commitWrites(journal, [await request(3, "duplicate")], BACKGROUND_CONTEXT);
  assert.equal((await usageJournalSample(store, runId, T0)).journalThrough, undefined);
});

/** A run's model session in `journal` as its runner writes it: requests 1 and 2 settled, a compile round (the end-of-run
 *  turn) whose request takes number 3, then request 4, settled when `fourth` is, else still open. Each request costs its
 *  number in dollars. */
async function compileBetween(t, { fourth = true } = {}) {
  const { store } = await started(t, { max_cost_usd: 100 });
  const { commitWrites } = await import("@earendil-works/pi-durable/testing");
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const claim = await store.claim(runId, "runner", { leaseMs: 60000 });
  const journal = store.journal(claim);
  const conversation = await journal.mintId();
  const entry = async (kind, data, conversationId = conversation) => ({ type: "entry", value: { id: await journal.mintId(), conversationId, kind, data } });
  const request = (turn, model = "example") => entry("runner.request", { turn, model, heldUsd: 10 });
  const settle = turn => entry("runner.turn", { turn, usd: turn, bookedUsd: turn, rule: "answered" });
  await commitWrites(journal, [
    { type: "conversation", value: { id: 1 } }, { type: "conversation", value: { id: conversation } },
    await entry("agentrun.session.key", { key: "example-session", conversation }, 1),
    await request(1), await settle(1), await request(2), await settle(2),
    await entry("agentrun.end-of-run.turn", { role: "person", requestId: "learn-reflect-1" }, 1), await request(3), await settle(3),
    await entry("agentrun.end", { status: "completed" }, 1),
    // Open, request 4 is on a model of its own, as the gap row above opens its hole: an open request leaves its own
    // model's line unbilled, which proves nothing of that line at all.
    ...(fourth ? [await request(4), await settle(4)] : [await request(4, "other")]),
  ], BACKGROUND_CONTEXT);
  return store;
}

test("a compile round's request takes its number in the journal proof at $0: the ordinary requests on either side stay proven", async t => {
  const { usageJournalSample } = await import("../dist/run-usage.js");
  const warned = t.mock.method(console, "warn", () => {});
  const settled = await usageJournalSample(await compileBetween(t), runId, T0);
  assert.deepEqual({ ...settled.journalThrough }, { "example-session": { through: 4, rated: (1 + 2 + 4) * 1e6, free: [3] } });
  assert.equal(warned.mock.calls.filter(call => /Invalid journal request numbers/.test(String(call.arguments[0]))).length, 0, "no gap");
  // Request 4 not settled yet: the prefix ends at the compile round's slot, which proves nothing of its own.
  const open = await usageJournalSample(await compileBetween(t, { fourth: false }), runId, T0);
  assert.deepEqual({ ...open.journalThrough }, { "example-session": { through: 3, rated: (1 + 2) * 1e6, free: [3] } });
});

test("on that proof, the next turn's admission charges the compile request's spend and none of the session's ordinary history", async t => {
  const { usageJournalSample } = await import("../dist/run-usage.js");
  const { runCap, TOOL_SESSION, CapRefused } = await import("@parcha/agentrun-kernel/kernel/cap");
  const { memorySessionStore } = await import("@parcha/agentrun-kernel/testing");
  const proof = (await usageJournalSample(await compileBetween(t), runId, T0)).journalThrough;
  const model = { id: "m", api: "openai", price: { input: 1, output: 0 }, outputCeiling: 100, chargedBy: "provider" };
  const step = (name, holdUsd) => ({ id: name, name, tool: name, holdUsd, basis: "quoted" });
  /** The same session as the runner's sessions hold it ($10 over requests 1-4), under a fresh turn that spent $990. */
  const toolsOn = async (journalThrough) => {
    const sessions = memorySessionStore();
    await (await sessions.open("example-session")).append([1, 2, 3, 4].flatMap(turn => [
      { kind: "runner.request", data: { turn, model: "m", heldUsd: 10 } },
      { kind: "runner.turn", data: { turn, usd: turn, bookedUsd: turn } },
    ]));
    const turn = { guardUsd: 1000, spentUsd: 990, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0, ...(journalThrough ? { journalThrough } : {}) };
    const cap = runCap({ sessions, capUsd: () => undefined, modelOf: () => model, turnBudget: async () => turn });
    return cap.tools(await sessions.open(TOOL_SESSION));
  };
  // $990 + the compile request's $3 leaves $7: requests 1, 2 and 4 ($7) are the cut's, never charged again.
  const proven = await toolsOn(proof);
  await assert.rejects(proven.admit(step("over", 7.01)), CapRefused);
  await proven.admit(step("fits", 7));
  // With no proof the whole session's $10 is charged again, and the same $7 step is refused.
  t.mock.method(console, "warn", () => {});
  await assert.rejects((await toolsOn(undefined)).admit(step("fits", 7)), CapRefused);
});

test("a proven request amended down after the cut never lets the compile request's spend take its place in the credit", async t => {
  const { usageJournalSample } = await import("../dist/run-usage.js");
  const { runCap, TOOL_SESSION, CapRefused } = await import("@parcha/agentrun-kernel/kernel/cap");
  const { memorySessionStore } = await import("@parcha/agentrun-kernel/testing");
  const journalThrough = (await usageJournalSample(await compileBetween(t), runId, T0)).journalThrough;
  const model = { id: "m", api: "openai", price: { input: 1, output: 0 }, outputCeiling: 100, chargedBy: "provider" };
  const step = (name, holdUsd) => ({ id: name, name, tool: name, holdUsd, basis: "quoted" });
  // Request 1, $1 at the cut, now holds $0.50; the compile request's $3 still sits in the prefix.
  const sessions = memorySessionStore();
  await (await sessions.open("example-session")).append([[1, 0.5], [2, 2], [3, 3], [4, 4]].flatMap(([turn, usd]) => [
    { kind: "runner.request", data: { turn, model: "m", heldUsd: 10 } },
    { kind: "runner.turn", data: { turn, usd, bookedUsd: usd } },
  ]));
  const turn = { guardUsd: 1000, spentUsd: 990, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0, journalThrough };
  const tools = await runCap({ sessions, capUsd: () => undefined, modelOf: () => model, turnBudget: async () => turn }).tools(await sessions.open(TOOL_SESSION));
  // Credited: requests 1, 2 and 4 at what they hold now ($6.50). Charged: $3 compile + $0 left of the rest, $993: $7 left.
  await assert.rejects(tools.admit(step("over", 7.01)), CapRefused);
  await tools.admit(step("fits", 7));
});

test("a paid meter booking stops overlap credit, including for later tool calls", async t => {
  const { store, usage, turnId } = await started(t);
  const { usageJournalSample } = await import("../dist/run-usage.js");
  const { runCap, TOOL_SESSION, CapRefused } = await import("@parcha/agentrun-kernel/kernel/cap");
  const { memorySessionStore } = await import("@parcha/agentrun-kernel/testing");
  const { commitWrites } = await import("@earendil-works/pi-durable/testing");
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const claim = await store.claim(runId, "runner", { leaseMs: 60000 });
  const journal = store.journal(claim);
  const conversation = await journal.mintId();
  const sessions = memorySessionStore();
  const cap = runCap({ sessions, capUsd: () => 100, modelOf: () => undefined,
    turnBudget: () => store.runs.turnBudget(claim) });
  // Five minutes at $8/minute. The same computer time appears in two
  // producers, but the journal has no proof of which stretch was sampled.
  const records = [
    { kind: "runner.request", data: { turn: 1, model: "paid:compute", tool: "compute", paid: true, heldUsd: 40,
      charged_by: "example", tag: "vcpu", ref: "compute:example:one:vcpu@0-300000" } },
    { kind: "runner.turn", data: { turn: 1, usd: 40, bookedUsd: 40, rule: "answered" } },
    { kind: "runner.request", data: { turn: 2, model: "paid:tool", tool: "job", paid: true, heldUsd: 5, charged_by: "example" } },
    { kind: "runner.turn", data: { turn: 2, usd: 5, bookedUsd: 5, rule: "answered" } },
  ];
  const writer = await sessions.open(TOOL_SESSION);
  await writer.append(records);
  const writes = [{ type: "conversation", value: { id: 1 } }, { type: "conversation", value: { id: conversation } },
    { type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind: "agentrun.session.key", data: { key: TOOL_SESSION, conversation } } }];
  for (const record of records) writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: conversation, ...record } });
  await commitWrites(journal, writes, BACKGROUND_CONTEXT);
  const sample = await usageJournalSample(store, runId, T0);
  assert.equal(sample.journalThrough, undefined);
  assert.equal(await usage.recordSource(sample), "stored");
  for (const [i, source] of ["gateway", "tools", "browser_time", "compute_time"].entries()) {
    const lines = source === "compute_time" ? [{ ...time(turnId, 1).lines[0], quantity: "300", providerMicros: 40_000_000 }] : [];
    const observation = { runId, turnId, claimEpoch: claim.epoch, source, revision: 2 + i, observedThrough: iso(T0), complete: true, lines };
    assert.equal(i < 2 ? await usage.recordSource({ ...observation, unmatched: [] }) : await usage.recordTimeSample(observation), "stored");
  }
  assert.equal((await store.runs.turnBudget(claim)).spentUsd, 45);
  const tools = await cap.tools(writer);
  const ask = usd => tools.admit({ id: String(usd), name: "next", tool: "job", holdUsd: usd, basis: "quoted" });
  // The $100 cap has $55 of actual room. Without a stretch match the
  // admission check keeps the extra $45, leaving only $10.
  await assert.rejects(ask(56), CapRefused);
  await assert.rejects(ask(11), CapRefused);
  await ask(10);
});

test("a keyed zero amendment cannot credit another booking against an older prefix", async t => {
  const { store, usage, turnId } = await started(t, { max_cost_usd: 1 });
  const { usageJournalSample } = await import("../dist/run-usage.js");
  const { openToolSession } = await import("./tool-admission-support.mjs");
  const { runCap, TOOL_SESSION, CapRefused } = await import("@parcha/agentrun-kernel/kernel/cap");
  const claim = await store.claim(runId, "runner", { leaseMs: 60000 });
  const { sessions, paid, close } = await openToolSession(store, runId, claim.epoch);
  t.after(close);
  const step = (id, holdUsd) => ({ id, name: id, tool: "job", chargedBy: "example", holdUsd, basis: "quoted" });
  const key = "tool-booking:first";
  await paid.admit(step("first", 0.25));
  await paid.settle("first", 0.25, { awaitingCharge: { key, ceilingUsd: 0.25 } });
  const first = await usageJournalSample(store, runId, T0);
  assert.deepEqual(first.journalThrough[TOOL_SESSION], { through: 1, rated: 250000 });
  assert.equal(await usage.recordSource(first), "stored");
  for (const [i, source] of ["gateway", "tools", "browser_time", "compute_time"].entries()) {
    const lines = source === "compute_time" ? [{ ...time(turnId, 1).lines[0], providerMicros: 125000 }] : [];
    const sample = { runId, turnId, source, claimEpoch: claim.epoch, revision: 2 + i, observedThrough: iso(T0), complete: true, lines };
    assert.equal(i < 2 ? await usage.recordSource({ ...sample, unmatched: [] }) : await usage.recordTimeSample(sample), "stored");
  }
  const budget = () => store.runs.turnBudget(claim);
  assert.equal((await budget()).spentUsd, 0.375);
  assert.equal(await paid.amend(key, () => 0), 0);
  await paid.admit(step("second", 0.5));
  await paid.settle("second", 0.5);
  const cap = runCap({ sessions, capUsd: () => 1, modelOf: () => undefined, turnBudget: budget });
  const tools = await cap.tools(await sessions.open(TOOL_SESSION));
  assert.equal(tools.spentUsd(), 0.5);
  // The old cut still counts the first charge. Its proof cannot cancel any of the second.
  await assert.rejects(tools.admit(step("before", 0.125001)), CapRefused);
  const corrected = await usageJournalSample(store, runId, T0);
  assert.deepEqual(corrected.journalThrough[TOOL_SESSION], { through: 2, rated: 500000 });
  assert.equal(await usage.recordSource(corrected), "stored");
  assert.equal((await budget()).spentUsd, 0.625);
  await assert.rejects(tools.admit(step("over", 0.375001)), CapRefused);
  await tools.admit(step("fits", 0.375));
});

test("an open browser and an unknown model cost block finality independently of the journal prefix", async t => {
  const { evidence, publishModelCost } = await import("./turn-evidence.mjs");
  const { store, usage, turnId } = await started(t);
  const claim = await store.claim(runId, "runner", { leaseMs: 60000 });
  await store.runs.update(claim, { state: "ended", summary: "Done." });
  await evidence(store, runId, 5, iso(T0));
  const browser = async openBrowsers => {
    const { sequence } = await usage.head(runId);
    const { epoch } = await store.runs.get(runId);
    assert.equal(await usage.recordTimeSample({ ...time(turnId, sequence + 1, epoch), source: "browser_time",
      lines: [], openBrowsers }), "stored");
  };
  const cost = amount => publishModelCost(store, runId, amount, iso(T0));
  const blocked = () => assert.rejects(usage.checkPurge([runId]), { name: "UsageNotFinal" });
  await browser(1);
  const priced = await cost(100);
  assert.deepEqual(priced.journalThrough, { model: { through: 1, rated: 100 } });
  await blocked();
  const unknown = await cost(null);
  assert.equal(unknown.openBrowsers, 1);
  assert.equal(unknown.falCostUnknown, true);
  assert.deepEqual(unknown.journalThrough, priced.journalThrough);
  await blocked();
  await browser(0);
  await blocked();
  const final = await cost(120);
  assert.equal(final.falCostUnknown, undefined);
  assert.equal(final.journalThrough.model.rated, 120);
  await usage.checkPurge([runId]);
});
