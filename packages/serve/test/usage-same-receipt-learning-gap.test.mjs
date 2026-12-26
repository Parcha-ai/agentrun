// A job turn's same-receipt amount disagreement (booked 0.25, the runner's report 0.125) beside a paid call with no price.
// /usage prices the disagreement as the run read's tools figure does: the runner's amount only when the job has a call
// with no other price, or the whole run has one and its cost is stored as an upper bound.
import assert from "node:assert/strict";
import { test } from "node:test";

let id = 0;
const e = (conversationId, kind, data) => ({ id: String(++id), conversationId, kind, data });
const keys = () => [
  e(1, "agentrun.session.key", { key: "harness", conversation: 7 }),
  e(1, "agentrun.session.key", { key: "decisions", conversation: 8 }),
  e(1, "agentrun.session.key", { key: "paid-tools", conversation: 9 }),
];
const usage = (input, output) => ({ input, output, cacheRead: 0, cacheWrite: 0 });
const reported = (conv, turn, model, usd, use) => [e(conv, "runner.request", { turn, model }), e(conv, "runner.turn", { turn, usd, bookedUsd: usd, tableUsd: usd, usage: use, rule: "answered" })];
const paid = (turn, name, by, usd) => [e(9, "runner.request", { turn, model: `paid:${name}`, paid: true, charged_by: by }), e(9, "runner.turn", { turn, usd, bookedUsd: usd, rule: "answered" })];

// late: "none" (a learning turn's call settled with no figure and no hold), "hold" (cut at a hold), "priced" (no call
// without a price), "job" (the call without a price is the job's own).
async function read(t, late, { lateReport = true } = {}) {
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const { commitWrites } = await import("@earendil-works/pi-durable/testing");
  const { queued } = await import("./store-helpers.mjs");
  const { serve } = await import("./support.mjs");
  const { receiptDigest, runnerLedgerKey } = await import("../dist/runner/runner-ledger.js");
  const { runCostOf } = await import("../dist/runner/metrics.js");
  const { paidPartsOverStore } = await import("../dist/store-view.js");
  const served = await serve(t, { runner: false });
  const { store } = served;
  const runId = `late-${late}-${lateReport}`;
  await queued(store, runId);
  const claim = await store.claim(runId, "first", { leaseMs: 60_000 });
  const lookup = paid(1, "lookup", "tools", 0.25);
  lookup[1].data.awaitingCharge = { key: "lookup" };
  const lateCall = late === "priced" ? paid(2, "late", "tools", 0.25) : paid(2, "late", "tools", null);
  lateCall[1].data.awaitingCharge = { key: "late" };
  if (late === "hold") Object.assign(lateCall[1].data, { bookedUsd: 1, cut: true, atMost: true, rule: "cut" });
  const reflectStart = e(7, "agentrun.end-of-run.turn", { role: "person", requestId: "learn-reflect-1" });
  const job = [...keys(), ...reported(7, 1, "m", 0.5, usage(2, 1)), ...lookup, ...(late === "job" ? lateCall : [])];
  const learning = [reflectStart, ...(late === "job" ? [] : lateCall), ...reported(7, 3, "m", 0.5, usage(4, 1))];
  const all = [...job, ...learning, e(1, "agentrun.end", { status: "completed" })];
  const mismatches = [{ intended: receiptDigest("lookup"), observed: receiptDigest("lookup"), usd: 0.125 }];
  if (lateReport) mismatches.push({ intended: receiptDigest("late"), observed: receiptDigest("late"), usd: 0.125 });
  await store.settings.putIfAbsent(runnerLedgerKey(runId), { mismatches }, undefined, claim);
  const journal = store.journal(claim);
  const first = [1, 7, 8, 9].map(c => ({ type: "conversation", value: { id: c } }));
  for (const record of all.slice(0, 3)) first.push({ type: "entry", value: { ...record, id: await journal.mintId() } });
  await commitWrites(journal, first, BACKGROUND_CONTEXT);
  const rest = [];
  for (const record of all.slice(3)) rest.push({ type: "entry", value: { ...record, id: await journal.mintId() } });
  await commitWrites(journal, rest, BACKGROUND_CONTEXT);
  // The stored cost as an end writes it: runCostOf over every conversation, a bound when a hold is in it.
  const end = runCostOf(all);
  await store.runs.update(claim, { state: "ended", outcome: "completed", costUsd: end.usd, costUpperBound: end.atMost > 0 });
  const read = (await served.api("GET", `/runs/${runId}`)).body;
  const use = (await served.api("GET", `/runs/${runId}/usage`)).body;
  const parts = await store.snapshot(s => paidPartsOverStore(s, runId));
  const tools = (use.lines ?? []).filter(l => l.meter === "tools");
  return {
    run_cost: { usd: read.cost?.usd, upper_bound: read.cost?.upper_bound, so_far_usd: read.cost?.so_far_usd, unpriced: read.cost?.unpriced, tools_usd: read.cost?.tools_usd, billable_usd: read.cost?.billable_usd, learning_usd: read.cost?.learning_usd, bill_usd: read.cost?.learning_spend?.bill_usd },
    parts_no_bound: parts,
    usage_total: use.total,
    usage_tools: tools.map(l => ({ charged_by: l.charged_by, usd: l.usd, so_far_usd: l.so_far_usd, billable: l.billable })),
  };
}

for (const late of ["none", "hold", "priced", "job"]) for (const lateReport of [true, false]) {
  test(`a same-receipt disagreement beside a call with no price (${late}, runner report ${lateReport}): /usage tools equal the run's`, async t => {
    const o = await read(t, late, { lateReport });
    const usageTools = o.usage_tools.filter(l => l.billable !== false).reduce((s, l) => s + l.usd, 0);
    // Only the job's own call without a price, with no report for it, lets the runner's amount price the job's lookup.
    const want = late === "job" && !lateReport ? 0.125 : 0.25;
    assert.equal(o.run_cost.tools_usd, want);
    assert.equal(Math.round(usageTools * 1e9) / 1e9, want, "the /usage tools line equals the run read's tools_usd");
  });
}
