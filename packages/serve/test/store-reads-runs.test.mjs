// The run-row reads the server makes, over the one store (serve/src/store-reads/runs.ts): the same answers the old per-run
// store gave — list the runs, read a run, a run by its origin key — mapped from A's runs, agents, revisions and origins.
// A's state and outcome become the v2 run state exactly as before (an ended run that escalated reads 'escalated', a plain
// completion 'completed', a queued/running/parked run 'running'); times are ISO in UTC; a run's archive is its own or its
// agent's; an imported run names where it came from; a run not ended shows the spend booked so far from its journal.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { runnerLedgerKey } from "../dist/runner/runner-ledger.js";
import { viewOverStore } from "../dist/store-view.js";
import { usageRoute } from "../dist/routes/usage.js";
import { storeOn, T0 } from "./store-helpers.mjs";

const { listRuns, readRun, runOfOrigin } = await import("../dist/store-reads/runs.js");

const context = BACKGROUND_CONTEXT;
const iso = (ms) => new Date(ms).toISOString();

/** An agentic agent and a workflow agent, each with one revision. */
async function agents(store) {
  await store.agents.create({ id: "agent-1", name: "First agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  await store.agents.create({ id: "agent-2", name: "Second agent" }, { id: "rev-2", kind: "workflow", body: { workflow: {} } });
}

async function endWith(store, runId, patch) {
  const claim = await store.claim(runId, "runner-a", { leaseMs: 60_000 });
  await store.runs.update(claim, patch);
}

test("listRuns gives each run the old row shape, newest first, with state from A's state and outcome", async (t) => {
  const { store, clock } = await storeOn(t);
  await agents(store);
  // Oldest first in time; listRuns returns newest first.
  clock.now = T0;
  await store.runs.create({ id: "run-done", agentId: "agent-1", revisionId: "rev-1" });
  clock.now = T0 + 1_000;
  await store.runs.create({ id: "run-esc", agentId: "agent-2", revisionId: "rev-2" });
  clock.now = T0 + 2_000;
  await store.runs.create({ id: "run-live", agentId: "agent-1", revisionId: "rev-1" });

  await endWith(store, "run-done", { state: "ended", outcome: "completed", costUsd: 0.25, summary: "all done", endedAt: T0 });
  await endWith(store, "run-esc", { state: "ended", outcome: "escalated" });
  // run-live stays queued (never claimed to a terminal state): old state 'running'.

  const rows = await listRuns(store, {}, context);
  assert.deepEqual(rows.map((r) => [r.id, r.state, r.kind]), [
    ["run-live", "running", "agentic"],
    ["run-esc", "escalated", "workflow"],
    ["run-done", "completed", "agentic"],
  ]);
  const done = rows.find((r) => r.id === "run-done");
  assert.deepEqual(done, { id: "run-done", agent: "agent-1", revision: "rev-1", kind: "agentic", state: "completed", startedAt: iso(T0), endedAt: iso(T0), costUsd: 0.25, costBasis: "estimate", summary: "all done" });
  // A queued run that booked nothing yet shows cost 0 (its booked spend), and no end, summary or import.
  assert.deepEqual(rows.find((r) => r.id === "run-live"), { id: "run-live", agent: "agent-1", revision: "rev-1", kind: "agentic", state: "running", startedAt: iso(T0 + 2_000), costUsd: 0, costBasis: "unpriced" });
});

test("listRuns filters by agent and by revision", async (t) => {
  const { store } = await storeOn(t);
  await agents(store);
  await store.runs.create({ id: "a1", agentId: "agent-1", revisionId: "rev-1" });
  await store.runs.create({ id: "a2", agentId: "agent-2", revisionId: "rev-2" });
  assert.deepEqual((await listRuns(store, { agent: "agent-2" }, context)).map((r) => r.id), ["a2"]);
  assert.deepEqual((await listRuns(store, { revision: "rev-1" }, context)).map((r) => r.id), ["a1"]);
});

test("a run's archive is its own, else its agent's", async (t) => {
  const { store, clock } = await storeOn(t);
  await agents(store);
  await store.runs.create({ id: "live", agentId: "agent-1", revisionId: "rev-1" });
  await store.runs.create({ id: "own", agentId: "agent-1", revisionId: "rev-1" });
  await store.runs.create({ id: "byagent", agentId: "agent-2", revisionId: "rev-2" });
  await store.runs.create({ id: "both", agentId: "agent-2", revisionId: "rev-2" });
  clock.now = T0 + 5_000;
  await store.runs.archive("own", true);
  await store.runs.archive("both", true);
  clock.now = T0 + 6_000;
  await store.agents.archive("agent-2", true);
  const listed = Object.fromEntries((await listRuns(store, {}, context)).map((r) => [r.id, r]));
  assert.equal(listed.live.archivedAt, undefined);
  assert.equal(listed.live.archivedWith, undefined);
  assert.equal(listed.own.archivedAt, iso(T0 + 5_000), "its own archive time");
  assert.equal(listed.own.archivedWith, "run");
  assert.equal(listed.byagent.archivedAt, iso(T0 + 6_000), "its agent's");
  assert.equal(listed.byagent.archivedWith, "agent");
  assert.equal(listed.both.archivedAt, iso(T0 + 5_000), "its own archive time when both archived");
  assert.equal(listed.both.archivedWith, "both");
  assert.equal((await readRun(store, "both", context)).archivedWith, "both");
});

test("readRun reads one run with its agent's name, or undefined for an unknown run", async (t) => {
  const { store } = await storeOn(t);
  await agents(store);
  await store.runs.create({ id: "r", agentId: "agent-1", revisionId: "rev-1" });
  await endWith(store, "r", { state: "failed", summary: "it broke" });
  const run = await readRun(store, "r", context);
  assert.deepEqual(run, { id: "r", agent: "agent-1", revision: "rev-1", kind: "agentic", state: "failed", startedAt: iso(T0), endedAt: iso(T0), summary: "it broke", costBasis: "unpriced", agentName: "First agent" });
  assert.equal(await readRun(store, "nope", context), undefined);
});

const answer = (id, total) => ({ type: "entry", value: { id, conversationId: 1, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "stop", content: [], usage: { cost: { total } }, timestamp: 0 }] } });

test("a run not ended shows the spend booked so far from its journal, not its cost_usd column", async (t) => {
  const { store } = await storeOn(t);
  await agents(store);
  await store.runs.create({ id: "working", agentId: "agent-1", revisionId: "rev-1" });
  const claim = await store.claim("working", "runner-a", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }, answer(await journal.mintId(), 0.4), answer(await journal.mintId(), 0.1)], context);
  // The run is claimed (state running), its cost_usd column still null: its cost is the booked spend of its two requests.
  assert.equal((await readRun(store, "working", context)).costUsd, 0.5);
  assert.equal((await listRuns(store, {}, context)).find((r) => r.id === "working").costUsd, 0.5);
  // A stopped turn with only answer evidence keeps that spend too.
  await store.runs.update(claim, { state: "stopped", outcome: "stopped", costUsd: 0.1 });
  assert.equal((await readRun(store, "working", context)).costUsd, 0.5);
});

async function stoppedBooking(t, { stored, last = 0.125, toolPrice, state = "stopped" }) {
  const { store } = await storeOn(t);
  await agents(store);
  await store.runs.create({ id: "follow", agentId: "agent-1", revisionId: "rev-1" });
  const claim = await store.claim("follow", "runner", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const entry = async (kind, data, conversationId = 1) => ({ type: "entry", value: { id: await journal.mintId(), conversationId, kind, data } });
  // The model booking landed before the failed loop could write its answer.
  const writes = [{ type: "conversation", value: { id: 1 } }];
  for (const [turn, usd] of [[1, 0.25], [2, last]]) {
    writes.push(await entry("runner.request", { turn, model: "example", heldUsd: 0.5 }));
    writes.push(await entry("runner.turn", { turn, usd, bookedUsd: usd, rule: "answered" }));
    if (toolPrice !== undefined && turn === 1) writes.push(answer(await journal.mintId(), usd));
  }
  if (toolPrice !== undefined) {
    const tools = await journal.mintId();
    writes.push({ type: "conversation", value: { id: tools } });
    writes.push(await entry("agentrun.session.key", { key: TOOL_SESSION, conversation: tools }));
    writes.push(await entry("runner.request", { turn: 1, model: "paid:lookup", heldUsd: 0.5 }, tools));
    const receipt = toolPrice === null ? {} : { awaitingCharge: { key: "lookup", ceilingUsd: toolPrice } };
    writes.push(await entry("runner.turn", { turn: 1, usd: toolPrice, bookedUsd: toolPrice, rule: "answered", ...receipt }, tools));
  }
  await commitWrites(journal, writes, context);
  if (state !== "running") await store.runs.update(claim, { state, outcome: state === "stopped" ? "stopped" : null, endedAt: T0, costUsd: stored });
  const list = () => listRuns(store, {}, context);
  const usage = usageRoute({ store, ctx: context, agents: { request: read => read(), store: { listRuns: list } } });
  const report = await usage(new URL("http://localhost/usage?from=2026-11-08&to=2026-11-09"));
  const [listed] = await list();
  const read = await readRun(store, "follow", context);
  if (typeof toolPrice === "number") {
    const get = store.settings.get.bind(store.settings);
    t.mock.method(store.settings, "get", async key => {
      if (key === runnerLedgerKey("follow")) throw new Error("report unavailable");
      return get(key);
    });
  }
  const view = await viewOverStore(store, "follow", { origin: "", serverSecrets: () => [] });
  if (state === "stopped") assert.equal((await store.runs.get("follow")).costUsd, stored);
  return { listed, read, cost: view.cost, total: report.total_usd, unpriced: report.unpriced_runs };
}

for (const stored of [0.25, 0.375, null]) {
  test("a person's stop keeps the booked follow-up in usage with stored cost " + stored, async t => {
    const { listed, read, cost, total, unpriced } = await stoppedBooking(t, { stored });
    for (const row of [listed, read]) {
      assert.equal(row.state, "running");
      assert.equal(row.endedAt, undefined);
    }
    assert.deepEqual([listed.costUsd, read.costUsd, total, unpriced], [0.375, 0.375, 0.375, 0]);
    assert.equal(cost.usd, 0.375);
  });
}

test("an unpriced booking at a person's stop keeps the known subtotal in usage", async t => {
  const { listed, read, cost, total, unpriced } = await stoppedBooking(t, { stored: 0.25, last: null });
  assert.deepEqual([listed.costUsd ?? null, read.costUsd ?? null, total, unpriced], [null, null, 0.25, 1]);
  assert.deepEqual([cost.usd, cost.so_far_usd, cost.unpriced], [null, 0.25, 1]);
});

test("an unpriced tool keeps the stopped turn's model bookings in usage even when its last answer is missing", async t => {
  const { listed, read, cost, total, unpriced } = await stoppedBooking(t, { stored: 0.25, toolPrice: null });
  assert.deepEqual([listed.costUsd ?? null, read.costUsd ?? null], [null, null]);
  assert.deepEqual([cost.usd, cost.so_far_usd, cost.unpriced], [null, 0.375, 1]);
  assert.equal(unpriced, 1);
  assert.equal(total, 0.375);
});

test("a person's stopped turn keeps its priced tool booking when end recovery cannot read reports", async t => {
  const { listed, read, cost, total } = await stoppedBooking(t, { stored: null, toolPrice: 0.5 });
  assert.deepEqual([listed.costUsd, read.costUsd, cost.usd, total], [0.875, 0.875, 0.875, 0.875]);
});

test("a working run reads booked spend and a failed run keeps its end cost", async t => {
  const live = await stoppedBooking(t, { state: "running" });
  assert.deepEqual([live.listed.costUsd, live.read.costUsd, live.cost.usd, live.total], [0.375, 0.375, 0.375, 0.375]);
  const failed = await stoppedBooking(t, { state: "failed", stored: 0.5 });
  assert.deepEqual([failed.listed.costUsd, failed.read.costUsd, failed.total], [0.5, 0.5, 0.5]);
});

test("runOfOrigin names the run a key started, with the fingerprint recorded then", async (t) => {
  const { store } = await storeOn(t);
  await agents(store);
  await store.runs.create({ id: "keyed", agentId: "agent-1", revisionId: "rev-1", origin: { key: "k-1", fingerprint: "fp" } });
  await store.runs.create({ id: "nofp", agentId: "agent-1", revisionId: "rev-1", origin: { key: "k-2" } });
  assert.deepEqual(await runOfOrigin(store, "k-1"), { runId: "keyed", existing: { fingerprint: "fp" } });
  assert.deepEqual(await runOfOrigin(store, "k-2"), { runId: "nofp", existing: {} }, "no fingerprint recorded");
  assert.equal(await runOfOrigin(store, "never"), undefined);
});
