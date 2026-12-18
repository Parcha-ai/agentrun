// The stored state, the end of a turn and the state exposed to a reader answer different questions.
// Use the store's clock for claim boundaries. No part of decoding should sample the wall clock.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { readRun, readRunReads, runKindAndState, runReadState } from "../dist/store-reads/runs.js";
import { stoppedByPerson } from "../dist/store/store.js";
import { liveOf } from "../dist/store-view.js";
import { queued, storeOn, T0 } from "./store-helpers.mjs";

const imported = Object.freeze({ source: "claude-code", session: "prior" });

// Stored state, outcome, kind, origin, tag, physical finality, read state, person's stop.
const turns = [
  ["stopped", "stopped", "agentic", null, "idle", true, "running", true],
  ["stopped", "stopped", "workflow", null, "cancelled", true, "stopped", false],
  ["stopped", "stopped", "agentic", imported, "cancelled", true, "stopped", false],
  ["stopped", "cancelled", "agentic", null, "cancelled", true, "stopped", false],
  ["ended", "escalated", "agentic", null, "ended", true, "escalated", false],
  ["ended", "escalated", "workflow", imported, "ended", true, "escalated", false],
  ["ended", "completed", "agentic", null, "ended", true, "completed", false],
  ["ended", null, "workflow", null, "ended", true, "completed", false],
  ["ended", "stopped", "agentic", null, "ended", true, "completed", false],
  ["failed", "escalated", "agentic", null, "failed", true, "failed", false],
  ["failed", null, "workflow", imported, "failed", true, "failed", false],
  ["stopped", null, "agentic", null, "cancelled", true, "stopped", false],
  ["stopped", "escalated", "agentic", null, "cancelled", true, "stopped", false],
  ["stopped", "stopped", "unknown", null, "cancelled", true, "stopped", false],
  ["legacy", "escalated", "workflow", null, "running", false, "running", false],
  ["queued", null, "agentic", null, "queued", false, "running", false],
  ["running", null, "agentic", null, "running", false, "running", false],
  ["parked", "stopped", "workflow", null, "parked", false, "running", false],
  ["parked", "cancelled", "agentic", imported, "parked", false, "running", false],
];

test("run life distinguishes a stopped turn from cancellation and retains escalation evidence", async () => {
  const { decodeRunLife } = await import("../dist/store/run-life.js");
  for (const [state, outcome, kind, importedFrom, tag, storedFinal, read, person] of turns) {
    const row = Object.freeze({ state, outcome, importedFrom });
    const label = [state, outcome, kind, importedFrom?.source ?? "local"].join("/");
    const life = decodeRunLife(row, kind);
    assert.equal(life.tag, tag, label);
    assert.equal(life.storedFinal, storedFinal, label);
    assert.equal(life.row, row, label);
    assert.equal(life.kind, kind, label);
    assert.equal(runReadState(row, kind), read, label);
    assert.equal(stoppedByPerson(row, kind), person, label);
  }
});

test("the store holds a lease through equality and releases a backoff at equality", async (t) => {
  const { store, clock } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 1_000 });
  const held = await store.runs.get("run-1");
  assert.equal(held.claimedUntil, clock.now + 1_000);
  for (const [offset, live] of [[-1, true], [0, true], [1, false]]) {
    clock.now = held.claimedUntil + offset;
    assert.equal(liveOf(held, clock.now), live, String(offset));
    assert.equal(await store.runs.heldAt("run-1"), live ? claim.epoch : undefined, String(offset));
    assert.deepEqual(await store.runs.claimable(), live ? [] : ["run-1"], String(offset));
  }

  const next = await store.claim("run-1", "runner-b", { leaseMs: 1_000 });
  const backoffUntil = clock.now + 500;
  await store.release(next, { backoffUntil });
  clock.now = backoffUntil - 1;
  assert.deepEqual(await store.runs.claimable(), []);
  clock.now = backoffUntil;
  assert.deepEqual(await store.runs.claimable(), ["run-1"]);
});

// Offsets from the reader's clock. A named runner with no deadline does not satisfy
// the store's expiry check. An absent runner needs no expiry, but still observes backoff.
const leases = [
  // runner, deadline, backoff, tag
  ["runner", 1, null, "running"],
  ["runner", 0, null, "running"],
  ["runner", -1, null, "ready"],
  ["runner", null, null, "running"],
  ["runner", -1, 1, "running"],
  ["runner", -1, 0, "ready"],
  ["runner", -1, -1, "ready"],
  ["runner", 0, 0, "running"],
  [null, null, 1, "running"],
  [null, null, 0, "ready"],
  [null, null, -1, "ready"],
  [null, null, null, "ready"],
  [null, 1, null, "ready"],
];

test("only a clocked running row can refine to ready, without changing its read state", async () => {
  const { decodeRunLife } = await import("../dist/store/run-life.js");
  const at = (offset) => offset === null ? null : T0 + offset;
  for (const [runner, deadline, backoff, expected] of leases) {
    const row = Object.freeze({
      state: "running", outcome: null, importedFrom: null,
      runner, claimedUntil: at(deadline), backoffUntil: at(backoff),
    });
    const label = JSON.stringify(row);
    const life = decodeRunLife(row, "agentic", T0);
    assert.equal(life.tag, expected, label);
    assert.equal(life.storedFinal, false, label);
    assert.equal(life.row, row, label);
    assert.equal(decodeRunLife(row, "agentic").tag, "running", label);
    assert.equal(runReadState(row, "agentic"), "running", label);
  }
});

test("a stale lease cannot change a stored stop, queue, park or end into a ready run", async () => {
  const { decodeRunLife } = await import("../dist/store/run-life.js");
  for (const [state, outcome, kind, importedFrom, tag, storedFinal] of turns) {
    if (state === "running") continue;
    const row = { state, outcome, importedFrom, runner: "old", claimedUntil: T0 - 1, wakeAt: T0, backoffUntil: null };
    const life = decodeRunLife(row, kind, T0);
    assert.equal(life.tag, tag);
    assert.equal(life.storedFinal, storedFinal);
  }
});

test("the decoder follows one running row across expiry, release and a parked wake", async (t) => {
  const { decodeRunLife } = await import("../dist/store/run-life.js");
  const { store, clock } = await storeOn(t);
  await queued(store);
  async function check(tag, claimable) {
    const row = await store.runs.get("run-1");
    const decoded = decodeRunLife(row, "agentic", clock.now);
    assert.equal(decoded.tag, tag);
    assert.equal(decoded.storedFinal, false);
    assert.deepEqual(await store.runs.claimable(), claimable, tag);
    assert.equal(runReadState(row, "agentic"), "running", tag);
  }

  await check("queued", ["run-1"]);
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 1_000 });
  clock.now = claim.until;
  await check("running", []);
  clock.now += 1;
  await check("ready", ["run-1"]);

  const next = await store.claim("run-1", "runner-b", { leaseMs: 1_000 });
  await store.release(next, { backoffUntil: clock.now + 500 });
  await check("running", []);
  clock.now += 500;
  await check("ready", ["run-1"]);

  const last = await store.claim("run-1", "runner-c", { leaseMs: 1_000 });
  await store.release(last, { state: "parked", wakeAt: clock.now + 500 });
  await check("parked", []);
  clock.now += 500;
  await check("parked", ["run-1"]);
});

// Observe the store calls of the public read, its read-ahead and the small kind/state read.
// A missing revision falls back to agentic in these readers. The decoder itself gets the supplied kind.
function traced(store, calls, missingRevision = false) {
  return {
    origin: store.origin,
    runs: {
      get(id) {
        calls.push(["run", id]);
        return store.runs.get(id);
      },
    },
    agents: {
      get(id) {
        calls.push(["agent", id]);
        return store.agents.get(id);
      },
      revision(id) {
        calls.push(["revision", id]);
        return missingRevision ? undefined : store.agents.revision(id);
      },
    },
    readJournal(id, options) {
      calls.push(["journal", id]);
      return store.readJournal(id, options);
    },
  };
}

test("a stopped turn reads its journal, a cancelled run and an escalation keep their end fields", async (t) => {
  const { store } = await storeOn(t);
  const context = BACKGROUND_CONTEXT;
  for (const [id, state, outcome, expected] of [
    ["turn", "stopped", "stopped", "running"],
    ["cancel", "stopped", "cancelled", "stopped"],
    ["escalation", "ended", "escalated", "escalated"],
    ["completion", "ended", null, "completed"],
    ["failure", "failed", null, "failed"],
  ]) {
    await queued(store, id);
    const claim = await store.claim(id, "runner", { leaseMs: 1_000 });
    await store.runs.update(claim, { state, outcome, summary: id, endedAt: T0, costUsd: 0.25 });
    const calls = [];
    const reader = traced(store, calls);
    const run = ["run", id];
    const agent = ["agent", "agent-1"];
    const revision = ["revision", "rev-1"];
    // An empty journal also checks the run for a retained purge receipt.
    const spend = id === "turn" ? [["journal", id], run] : [];
    const view = await readRun(reader, id, context);
    assert.deepEqual(calls, [run, agent, agent, revision, ...spend], id);
    assert.equal(view.state, expected, id);
    if (id === "turn") {
      assert.equal(view.costUsd, 0);
      assert.equal(Object.hasOwn(view, "endedAt"), false);
      assert.equal(Object.hasOwn(view, "summary"), false);
    } else {
      assert.equal(view.costUsd, 0.25);
      assert.equal(view.endedAt, new Date(T0).toISOString());
      assert.equal(view.summary, id);
    }

    calls.length = 0;
    assert.deepEqual(await readRunReads(reader, id, context), { agent: "agent-1", revision: "rev-1" });
    assert.deepEqual(calls, [run, agent, revision, ...spend], id);
    calls.length = 0;
    assert.deepEqual(await runKindAndState(reader, id), { kind: "agentic", state: expected });
    assert.deepEqual(calls, [run, revision], id);
  }

  const calls = [];
  const missing = traced(store, calls, true);
  assert.deepEqual(await runKindAndState(missing, "turn"), { kind: "agentic", state: "running" });
  assert.deepEqual(calls, [["run", "turn"], ["revision", "rev-1"]]);
  calls.length = 0;
  assert.equal(await runKindAndState(missing, "absent"), undefined);
  assert.deepEqual(calls, [["run", "absent"]]);
});
