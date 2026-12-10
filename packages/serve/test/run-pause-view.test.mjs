// A workflow's run read shows the pause its runner has applied. Its graph shows the newest accepted pause control at once,
// falling back to the applied state before any control. Both answers come from one store snapshot and finish masks both.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { storeOn, T0 } from "./store-helpers.mjs";

const { factsOverStore, viewOverStore } = await import("../dist/store-view.js");
const { runGraphView } = await import("../dist/run-reads-over-store.js");

const ROOT = 1;
const workflow = { v: 2, name: "pause", root: { node: "chain", steps: [] } };
const viewDeps = { origin: "https://runs.example.test", serverSecrets: () => [], now: () => T0 + 1_000 };

test("run and graph pause answers agree across every requested and applied state, including taken, refused and expired controls", async (t) => {
  const { store, clock } = await storeOn(t);
  await store.agents.create({ id: "flow", name: "Flow" }, { id: "flow-r1", kind: "workflow", body: { workflow } });

  const rows = [
    { name: "none-running", requested: "none", applied: "running", status: "queued", paused: false },
    { name: "none-paused", requested: "none", applied: "paused", status: "paused", paused: true },
    { name: "pause-running", requested: "pause", applied: "running", outcome: "taken", status: "queued", paused: true },
    { name: "pause-paused", requested: "pause", applied: "paused", outcome: "refused", status: "paused", paused: true },
    { name: "resume-running", requested: "resume", applied: "running", outcome: "taken", status: "queued", paused: false },
    { name: "resume-paused", requested: "resume", applied: "paused", outcome: "refused", status: "paused", paused: false },
  ];

  for (const row of rows) {
    const runId = `run-${row.name}`;
    await store.runs.create({ id: runId, agentId: "flow", revisionId: "flow-r1" }, { body: { input: {}, title: row.name, place: { mode: "runner" } } });
    let claim;
    if (row.requested !== "none") {
      const olderKind = row.requested === "pause" ? "resume" : "pause";
      // The older key is past the pause route's one-day replay window before the latest request lands. It remains in the
      // command table, as taken or refused rows do, and must not change which accepted control the graph sees.
      const older = await store.command(runId, { kind: olderKind, body: { key: "expired" } });
      clock.now += 86_400_001;
      const latest = await store.command(runId, { kind: row.requested, body: {} });
      claim = await store.claim(runId, "runner-a", { leaseMs: 60_000 });
      await store.take(claim, older.id, row.outcome === "taken" ? "refused" : "taken", "superseded");
      await store.take(claim, latest.id, row.outcome, row.outcome === "refused" ? "finished before application" : undefined);
    }
    if (row.applied === "paused") {
      claim ??= await store.claim(runId, "runner-a", { leaseMs: 60_000 });
      const journal = store.journal(claim);
      await commitWrites(journal, [
        { type: "conversation", value: { id: ROOT } },
        { type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind: "agentrun.pause", data: { takes: [] } } },
      ], BACKGROUND_CONTEXT);
      await store.runs.update(claim, { state: "parked", summary: "Paused." });
    } else if (claim) {
      await store.release(claim);
    }

    const facts = await factsOverStore(store, runId, viewDeps);
    const view = await viewOverStore(store, runId, viewDeps);
    const graph = await runGraphView(store, runId, {
      env: {}, runWorkspace: async () => null, recordings: async () => null,
      runFacts: (snapshot, id) => factsOverStore(snapshot, id, viewDeps),
      withheld: async () => false, cutValues: async () => ({ values: [] }), context: BACKGROUND_CONTEXT,
    });
    assert.deepEqual(facts?.pause, { requested: row.requested, applied: row.applied }, row.name);
    assert.equal(JSON.stringify({ status: view.status }), JSON.stringify({ status: row.status }), `${row.name}: run view JSON`);
    assert.equal(JSON.stringify({ status: graph.run.status, paused: graph.run.paused }), JSON.stringify({ status: row.status, paused: row.paused }), `${row.name}: graph JSON`);
  }

  const runId = "run-finished";
  await store.runs.create({ id: runId, agentId: "flow", revisionId: "flow-r1" }, { body: { input: {}, title: "finished", place: { mode: "runner" } } });
  await store.command(runId, { kind: "pause", body: {} });
  const claim = await store.claim(runId, "runner-a", { leaseMs: 60_000 });
  await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "Done.", endedAt: T0 + 1_000 });
  const facts = await factsOverStore(store, runId, viewDeps);
  const view = await viewOverStore(store, runId, viewDeps);
  const graph = await runGraphView(store, runId, {
    env: {}, runWorkspace: async () => null, recordings: async () => null,
    runFacts: (snapshot, id) => factsOverStore(snapshot, id, viewDeps),
    withheld: async () => false, cutValues: async () => ({ values: [] }), context: BACKGROUND_CONTEXT,
  });
  assert.deepEqual(facts?.pause, { requested: "none", applied: "running" }, "finish masks the accepted pause");
  assert.equal(JSON.stringify({ status: view.status }), JSON.stringify({ status: "completed" }), "finished run view JSON");
  assert.equal(JSON.stringify({ status: graph.run.status, paused: graph.run.paused }), JSON.stringify({ status: "completed", paused: false }), "finished graph JSON");

  const cancellingId = "run-cancelling";
  await store.runs.create({ id: cancellingId, agentId: "flow", revisionId: "flow-r1" }, { body: { input: {}, title: "cancelling", place: { mode: "runner" } } });
  await store.command(cancellingId, { kind: "pause", body: {} });
  await store.command(cancellingId, { kind: "cancel", body: {} });
  const cancellingFacts = await factsOverStore(store, cancellingId, viewDeps);
  const cancellingView = await viewOverStore(store, cancellingId, viewDeps);
  const cancellingGraph = await runGraphView(store, cancellingId, {
    env: {}, runWorkspace: async () => null, recordings: async () => null,
    runFacts: (snapshot, id) => factsOverStore(snapshot, id, viewDeps),
    withheld: async () => false, cutValues: async () => ({ values: [] }), context: BACKGROUND_CONTEXT,
  });
  assert.deepEqual(cancellingFacts?.pause, { requested: "none", applied: "running" }, "a terminal status masks pause before its end row lands");
  assert.equal(JSON.stringify({ status: cancellingView.status }), JSON.stringify({ status: "cancelled" }), "cancelling run view JSON");
  assert.equal(JSON.stringify({ status: cancellingGraph.run.status, paused: cancellingGraph.run.paused }), JSON.stringify({ status: "cancelled", paused: false }), "cancelling graph JSON");

  const ordinaryRead = new Proxy(store, {
    get(target, key, receiver) {
      if (key === "pauseRequest") return async () => { throw new Error("an ordinary run read asked for graph intent"); };
      const value = Reflect.get(target, key, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  assert.equal((await viewOverStore(ordinaryRead, "run-none-running", viewDeps)).status, "queued", "only graph facts pay for the bounded intent query");
});
