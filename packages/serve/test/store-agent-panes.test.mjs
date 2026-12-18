// EXPERIMENTAL (runner/pane-loop.ts): an agent's panes by name (Runs.create `pane`, schema.ts AGENT_NAMED_PANES and
// AGENT_PANES). By default (`max` 1) an agent has at most one pane that has not ended; with a higher `max` it has as many,
// one per name. Runs on SQLite and, under `npm run test:pg`, on Postgres, where starts at once from two stores of one
// schema race in separate transactions.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PaneJoinOnly, PaneLimit, PaneLive, PaneStopping } from "../dist/store/index.js";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";
import { raw } from "./store-target.mjs";
import { servedTimelineRows } from "../dist/run-timeline-served.js";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";

const pane = (store, id, agentId = "agent-1", revisionId = "rev-1", paneStart = true) => store.runs.create({ id, agentId, revisionId, pane: paneStart }, { body: { input: { content: "" }, pane: "codex" } });
/** A pane named `name` (none: the store names it) of agent-1, of at most `max` live at once. */
const named = (store, id, name, max) => pane(store, id, "agent-1", "rev-1", { ...(name === undefined ? {} : { name }), ...(max === undefined ? {} : { max }) });
const listed = async (store, agentId = "agent-1") => (await store.runs.livePanes(agentId)).map((one) => [one.name, one.runId]);
const end = async (store, runId) => {
  const claim = await store.claim(runId, "runner-a");
  assert.ok(claim, `${runId} claimed`);
  await store.runs.update(claim, { state: "stopped", outcome: "cancelled", summary: "stopped by a person" });
};

test("by default (max 1) an agent's second pane is refused while its first has not ended (PaneLive names it, nothing written); a run that is no pane, and another agent's pane, are not; an ended pane makes room", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await agentWithRevision(store, "agent-2", "rev-2");
  await pane(store, "pane-1");
  await assert.rejects(pane(store, "pane-2"), (error) => error instanceof PaneLive && error.runId === "pane-1" && error.agentId === "agent-1");
  assert.equal(await store.runs.get("pane-2"), undefined, "the refused pane wrote no run");
  await store.runs.create({ id: "plain-1", agentId: "agent-1", revisionId: "rev-1" });
  assert.ok(await store.runs.get("plain-1"), "a run that is no pane starts beside the live pane");
  await pane(store, "other-1", "agent-2", "rev-2");
  assert.ok(await store.runs.get("other-1"), "another agent's pane is its own");
  await end(store, "pane-1");
  await pane(store, "pane-3");
  await assert.rejects(pane(store, "pane-4"), (error) => error instanceof PaneLive && error.runId === "pane-3", "the new pane is the live one");
});

test("a pane asked to stop (or cancel) is no live pane: queued and never claimed, a start of its name ends it (stopped, cancelled, its stop taken) and takes its place; claimed (running) a start is refused (PaneStopping names it, nothing written) and it stays listed; livePane names neither", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  // Queued, never claimed, then asked to stop: it holds nothing, so the next start ends it and takes its place.
  await pane(store, "pane-1");
  assert.equal(await store.runs.livePane("agent-1"), "pane-1");
  await store.command("pane-1", { kind: "stop", body: {} });
  assert.equal(await store.runs.livePane("agent-1"), undefined, "a pane asked to stop is none to join");
  await pane(store, "pane-2");
  assert.equal(await store.runs.livePane("agent-1"), "pane-2", "the new pane is the agent's");
  const old = await store.runs.get("pane-1");
  assert.deepEqual([old.state, old.outcome, old.summary], ["stopped", "cancelled", "stopped by a person"], "ended as a pane's stop ends it");
  assert.ok((await store.commands("pane-1", 0)).every((row) => row.kind !== "stop" || (row.taken_at ?? row.takenAt) != null), "its stop taken");
  assert.deepEqual(await listed(store), [["main", "pane-2"]], "an ended pane is not listed");
  // Claimed (it runs: its claim holds the agent's workspace), then asked to cancel: no second beside it, still listed.
  const claim = await store.claim("pane-2", "runner-a");
  assert.ok(claim, "pane-2 claimed");
  await store.command("pane-2", { kind: "cancel", body: {} });
  assert.equal(await store.runs.livePane("agent-1"), undefined);
  await assert.rejects(pane(store, "pane-3"), (error) => error instanceof PaneStopping && error.runId === "pane-2" && error.agentId === "agent-1");
  assert.equal(await store.runs.get("pane-3"), undefined, "the refused pane wrote no run");
  assert.equal((await store.runs.get("pane-2")).state, "running", "a claimed pane is its runner's to end");
  assert.deepEqual(await listed(store), [["main", "pane-2"]], "the stopping pane is still listed");
  // Ended, it makes room.
  await store.runs.update(claim, { state: "stopped", outcome: "cancelled", summary: "cancelled by a person" });
  await pane(store, "pane-4");
  assert.equal(await store.runs.livePane("agent-1"), "pane-4");
});

test("a named pane asked to stop: queued and never claimed, a start of its name ends it (cancelled) and takes its place; parked or running, the start is refused (PaneStopping), its row is not replaced and it stays listed until it has ended, then the name starts again", async (t) => {
  const { store, file } = await storeOn(t);
  await agentWithRevision(store);
  const rows = async () => {
    const db = await raw(file, { readOnly: true });
    try {
      return await db.all("SELECT name, run_id FROM agent_named_panes WHERE agent_id = ? ORDER BY name", "agent-1");
    } finally {
      await db.close();
    }
  };
  // Queued, never claimed, cancelled: the same name's start ends it and takes the name.
  await named(store, "q-1", "feat-x", 3);
  await store.command("q-1", { kind: "cancel", body: {} });
  await named(store, "q-2", "feat-x", 3);
  const old = await store.runs.get("q-1");
  assert.deepEqual([old.state, old.outcome, old.summary], ["stopped", "cancelled", "cancelled"]);
  assert.deepEqual(await listed(store), [["feat-x", "q-2"]]);
  // Parked: claimed once, then handed back to wait.
  await named(store, "p-1", "feat-y", 3);
  const parkedClaim = await store.claim("p-1", "runner-a");
  assert.ok(parkedClaim, "p-1 claimed");
  await store.runs.update(parkedClaim, { state: "parked" });
  await store.release(parkedClaim);
  assert.equal((await store.runs.get("p-1")).state, "parked");
  await store.command("p-1", { kind: "cancel", body: {} });
  await assert.rejects(named(store, "p-2", "feat-y", 3), (error) => error instanceof PaneStopping && error.runId === "p-1");
  assert.equal(await store.runs.get("p-2"), undefined, "the refused start wrote no run");
  assert.equal((await store.runs.get("p-1")).state, "parked", "a parked pane is its runner's to end");
  // Running: claimed.
  await named(store, "r-1", "feat-z", 3);
  const runningClaim = await store.claim("r-1", "runner-a");
  assert.ok(runningClaim, "r-1 claimed");
  await store.command("r-1", { kind: "stop", body: {} });
  await assert.rejects(named(store, "r-2", "feat-z", 3), (error) => error instanceof PaneStopping && error.runId === "r-1");
  assert.deepEqual(await rows(), [{ name: "feat-x", run_id: "q-2" }, { name: "feat-y", run_id: "p-1" }, { name: "feat-z", run_id: "r-1" }], "no stopping pane's row was replaced");
  assert.deepEqual((await store.runs.livePanes("agent-1")).map((one) => [one.name, one.stopping]).sort(), [["feat-x", false], ["feat-y", true], ["feat-z", true]], "every pane not ended is listed");
  // Each one ended, its name starts again.
  await end(store, "p-1");
  await named(store, "p-3", "feat-y", 3);
  await store.runs.update(runningClaim, { state: "stopped", outcome: "cancelled", summary: "stopped by a person" });
  await named(store, "r-3", "feat-z", 3);
  assert.deepEqual(await rows(), [{ name: "feat-x", run_id: "q-2" }, { name: "feat-y", run_id: "p-3" }, { name: "feat-z", run_id: "r-3" }]);
});

/** Run `runId`'s stored cost and its ledger row's cost, as the store keeps them. */
async function bookedCost(store, file, runId) {
  const run = await store.runs.get(runId);
  const db = await raw(file, { readOnly: true });
  try {
    const row = await db.get("SELECT job_usd, look_back_usd, cost FROM learning_ledger WHERE run_id = ?", runId);
    return { costUsd: run.costUsd, ledger: row === undefined ? undefined : { job_usd: row.job_usd === null ? null : Number(row.job_usd), look_back_usd: Number(row.look_back_usd), cost: row.cost } };
  } finally {
    await db.close();
  }
}

test("a pane no runner ever claimed, ended by a start of its name, books a known $0 where it provably spent nothing; one with a computer interval keeps its cost unknown", async (t) => {
  const { store, file } = await storeOn(t);
  await agentWithRevision(store);
  // Nothing held: no computer interval, no spend, no call.
  await named(store, "zero-1", "feat-x", 2);
  await store.command("zero-1", { kind: "stop", body: {} });
  await named(store, "zero-2", "feat-x", 2);
  assert.deepEqual(await bookedCost(store, file, "zero-1"), { costUsd: 0, ledger: { job_usd: 0, look_back_usd: 0, cost: "known" } }, "a known $0, on the run and its ledger row");
  // A computer interval written for it before any claim: its cost is not provably 0, so it stays unknown.
  await named(store, "held-1", "feat-y", 2);
  await store.computerIntervals.opened({ runId: "held-1", provider: "docker", providerId: "box-held-1", kind: "sandbox", gpuType: null, gpuCount: null, cpus: 2, memoryMb: 2048, diskGb: null, startedAt: Date.now() });
  await store.command("held-1", { kind: "cancel", body: {} });
  await named(store, "held-2", "feat-y", 2);
  assert.equal((await store.runs.get("held-1")).state, "stopped", "ended all the same");
  assert.deepEqual(await bookedCost(store, file, "held-1"), { costUsd: null, ledger: { job_usd: null, look_back_usd: 0, cost: "unknown" } }, "unknown, not $0");
});

/** Run `runId`'s served timeline: its phase rows' summaries, and the "Run cancelled" row's time. */
async function phasesOf(store, runId) {
  const rows = await servedTimelineRows({ serverSecrets: () => [], keyEnv: () => ({}) }, store, runId, BACKGROUND_CONTEXT);
  const cancelled = rows.filter((row) => row.kind === "phase" && row.summary === "Run cancelled");
  return { phases: rows.filter((row) => row.kind === "phase").map((row) => row.summary), cancelledAt: cancelled.map((row) => row.timestamp) };
}

test("a pane no runner ever claimed, ended by a start of its name, shows \"Run cancelled\" on its timeline once, at its end, as a cancelled pane's does; its journal's one end entry holds the pane's end", async (t) => {
  const { store, file } = await storeOn(t);
  await agentWithRevision(store);
  for (const [kind, summary] of [["stop", "stopped by a person"], ["cancel", "cancelled"]]) {
    const old = `${kind}-1`;
    await named(store, old, `feat-${kind}`, 2);
    assert.deepEqual((await phasesOf(store, old)).cancelledAt, [], "no phase before it ends");
    await store.command(old, { kind, body: {} });
    await named(store, `${kind}-2`, `feat-${kind}`, 2);
    const run = await store.runs.get(old);
    assert.deepEqual([run.state, run.outcome, run.summary], ["stopped", "cancelled", summary]);
    assert.deepEqual((await phasesOf(store, old)).cancelledAt, [new Date(run.endedAt).toISOString()], `${kind}: one "Run cancelled" row, at the run's end`);
    const db = await raw(file, { readOnly: true });
    try {
      const entries = (await db.all("SELECT id, conversation_id, commit_seq, record FROM pi_entries WHERE run_id = ? ORDER BY id", old)).map((row) => ({ id: Number(row.id), conversation: Number(row.conversation_id), seq: Number(row.commit_seq), record: JSON.parse(row.record) }));
      assert.deepEqual(entries, [{ id: 2, conversation: 1, seq: 1, record: { id: 2, conversationId: 1, kind: "agentrun.end", data: { state: "stopped", summary, outcome: "cancelled", cancelPhase: true } } }]);
      const meta = await db.get("SELECT next_id, next_seq FROM pi_metadata WHERE run_id = ?", old);
      assert.deepEqual([String(meta.next_id), Number(meta.next_seq)], ["3", 2], "the journal's next id and seq after them");
    } finally {
      await db.close();
    }
  }
  // Its cost is still the known $0 the transaction books (nothing held).
  assert.equal((await store.runs.get("stop-1")).costUsd, 0);
  // The pane that replaced it, not ended, shows no such phase.
  assert.deepEqual((await phasesOf(store, "stop-2")).cancelledAt, []);
});

test("a stopping pane counts against the maximum until it has ended: with max 1 a start of another name beside a queued or parked stopping pane is refused (PaneStopping), the listing never past max; with room, another name starts beside it", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  // Queued, then asked to stop.
  await named(store, "s-1", "main");
  await store.command("s-1", { kind: "stop", body: {} });
  await assert.rejects(named(store, "s-2", "feat-x"), (error) => error instanceof PaneStopping && error.runId === "s-1");
  assert.equal(await store.runs.get("s-2"), undefined, "the refused start wrote no run");
  assert.deepEqual(await listed(store), [["main", "s-1"]], "one pane listed, the maximum");
  // A live pane beside a stopping one past the maximum is PaneLimit, naming both.
  await named(store, "s-3", "feat-x", 2);
  await assert.rejects(named(store, "s-4", "feat-y", 2), (error) => error instanceof PaneLimit && [...error.runIds].sort().join() === "s-1,s-3");
  await end(store, "s-1");
  await end(store, "s-3");
  // Parked, then asked to cancel.
  await named(store, "s-5", "main");
  const claim = await store.claim("s-5", "runner-a");
  assert.ok(claim, "s-5 claimed");
  await store.runs.update(claim, { state: "parked" });
  await store.release(claim);
  await store.command("s-5", { kind: "cancel", body: {} });
  await assert.rejects(named(store, "s-6", "feat-x"), (error) => error instanceof PaneStopping && error.runId === "s-5");
  assert.equal((await store.runs.livePanes("agent-1")).length, 1);
  // Room under a higher maximum: another name starts beside the stopping pane.
  await named(store, "s-7", "feat-x", 2);
  assert.deepEqual((await listed(store)).map(([name]) => name).sort(), ["feat-x", "main"]);
  // Ended, it frees its place.
  await end(store, "s-5");
  await named(store, "s-8", "feat-y", 2);
  assert.deepEqual((await listed(store)).map(([name]) => name).sort(), ["feat-x", "feat-y"]);
});

test("by default, pane starts at once, from two stores of one store, make one pane: every other is refused naming it", async (t) => {
  const first = await storeOn(t);
  // The second a runner's (one server holds a store; its runners open it beside it).
  const second = await storeOn(t, { file: first.file, role: "runner" });
  await agentWithRevision(first.store);
  const tries = Array.from({ length: 8 }, (_, i) => pane(i % 2 ? second.store : first.store, `race-${i}`));
  const settled = await Promise.allSettled(tries);
  const made = settled.flatMap((one, i) => (one.status === "fulfilled" ? [`race-${i}`] : []));
  assert.equal(made.length, 1, `one pane made: ${JSON.stringify(settled.map((one) => one.status === "fulfilled" ? "made" : String(one.reason?.name ?? one.reason)))}`);
  for (const one of settled.filter((one) => one.status === "rejected")) assert.ok(one.reason instanceof PaneLive && one.reason.runId === made[0], String(one.reason));
  for (let i = 0; i < 8; i++) if (`race-${i}` !== made[0]) assert.equal(await first.store.runs.get(`race-${i}`), undefined, `race-${i} wrote no run`);
});

test("with a maximum of 2, two named panes are live at once; a start of a live name is refused naming it (PaneLive); a third name is refused past the maximum (PaneLimit, nothing written)", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await named(store, "pane-a", "main", 2);
  await named(store, "pane-b", "feat-x", 2);
  assert.deepEqual(await listed(store), [["feat-x", "pane-b"], ["main", "pane-a"]], "both live, newest first");
  await assert.rejects(named(store, "pane-c", "feat-x", 2), (error) => error instanceof PaneLive && error.runId === "pane-b");
  await assert.rejects(named(store, "pane-d", "feat-y", 2), (error) => error instanceof PaneLimit && error.max === 2 && [...error.runIds].sort().join() === "pane-a,pane-b");
  for (const id of ["pane-c", "pane-d"]) assert.equal(await store.runs.get(id), undefined, `${id} wrote no run`);
  // The default maximum is 1: a second name is refused while the first is live.
  await assert.rejects(named(store, "pane-e", "feat-y"), (error) => error instanceof PaneLimit && error.max === 1);
  // No maximum: a third name starts.
  await named(store, "pane-f", "feat-y", Infinity);
  assert.equal((await store.runs.livePanes("agent-1")).length, 3);
  // An ended pane makes room for its name, and frees a place under the maximum.
  await end(store, "pane-b");
  await named(store, "pane-g", "feat-x", 3);
  assert.deepEqual((await listed(store)).map(([name]) => name).sort(), ["feat-x", "feat-y", "main"]);
});

test("a start with no name joins the agent's newest live pane (PaneLive names it, livePane answers it), and with none live makes main", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  assert.deepEqual(await store.runs.livePanes("agent-1"), []);
  await named(store, "pane-1", undefined, 2);
  assert.deepEqual(await listed(store), [["main", "pane-1"]], "a pane started with no name is main");
  await named(store, "pane-2", "feat-x", 2);
  assert.equal(await store.runs.livePane("agent-1"), "pane-2", "the newest live pane is the one joined");
  await assert.rejects(named(store, "pane-3", undefined, 2), (error) => error instanceof PaneLive && error.runId === "pane-2");
  // Its newest asked to stop: the next newest is the one joined; a stopping pane is listed, marked.
  await store.command("pane-2", { kind: "stop", body: {} });
  assert.equal(await store.runs.livePane("agent-1"), "pane-1");
  assert.deepEqual((await store.runs.livePanes("agent-1")).map((one) => [one.name, one.stopping]), [["feat-x", true], ["main", false]]);
  await assert.rejects(named(store, "pane-4", undefined, 2), (error) => error instanceof PaneLive && error.runId === "pane-1");
});

test("a pane an earlier build made (an agent_panes row, no name) is the agent's main: listed, joined by main, and kept as main when another name starts", async (t) => {
  const { store, file } = await storeOn(t);
  await agentWithRevision(store);
  // An earlier build's pane start: its run, and the agent_panes row alone.
  await store.runs.create({ id: "old-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "" }, pane: "codex" } });
  const db = await raw(file);
  try {
    await db.run("INSERT INTO agent_panes (agent_id, run_id) VALUES (?, ?)", "agent-1", "old-1");
  } finally {
    await db.close();
  }
  assert.deepEqual(await listed(store), [["main", "old-1"]]);
  assert.equal(await store.runs.livePane("agent-1"), "old-1");
  await assert.rejects(named(store, "pane-1", "main", 2), (error) => error instanceof PaneLive && error.runId === "old-1");
  await named(store, "pane-2", "feat-x", 2);
  assert.deepEqual(await listed(store), [["feat-x", "pane-2"], ["main", "old-1"]], "main kept its run when agent_panes moved to the new pane");
  const check = await raw(file, { readOnly: true });
  try {
    assert.deepEqual((await check.all("SELECT agent_id, run_id FROM agent_panes")), [{ agent_id: "agent-1", run_id: "pane-2" }], "agent_panes names the newest pane, as an earlier build joins it");
    assert.deepEqual((await check.all("SELECT name, run_id FROM agent_named_panes ORDER BY name")), [{ name: "feat-x", run_id: "pane-2" }, { name: "main", run_id: "old-1" }]);
  } finally {
    await check.close();
  }
});

test("a join-only start (joinOnly) joins its name's live pane (PaneLive) and makes none of the name: with no live pane of it, or one asked to stop (even queued, which it leaves as it is), it is refused (PaneJoinOnly), nothing written", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  const joinOnly = (id) => pane(store, id, "agent-1", "rev-1", { name: "work", max: 4, joinOnly: true });
  await assert.rejects(joinOnly("w-1"), (error) => error instanceof PaneJoinOnly && error.paneName === "work");
  assert.equal(await store.runs.get("w-1"), undefined);
  await named(store, "w-0", "work", 4);
  await assert.rejects(joinOnly("w-2"), (error) => error instanceof PaneLive && error.runId === "w-0");
  await store.command("w-0", { kind: "stop", body: {} });
  await assert.rejects(joinOnly("w-3"), (error) => error instanceof PaneJoinOnly);
  assert.deepEqual([(await store.runs.get("w-0")).state, await store.runs.get("w-3")], ["queued", undefined], "the stopping pane is left as it was");
});

test("a removal's mark (forgetPane) turned back (restorePane) is the ended pane's row again, listed as kept; only a mark is turned back", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await named(store, "x-0", "feat-x", 4);
  await end(store, "x-0");
  const kept = async () => [(await store.runs.keptPanes("agent-1")).map((one) => [one.name, one.runId]), await store.runs.removingPanes("agent-1")];
  assert.equal(await store.runs.forgetPane("agent-1", "feat-x", "x-0"), "taken");
  assert.deepEqual(await kept(), [[], ["feat-x"]]);
  await store.runs.restorePane("agent-1", "feat-x", "x-0");
  assert.deepEqual(await kept(), [[["feat-x", "x-0"]], []]);
  await store.runs.restorePane("agent-1", "feat-x", "x-9");
  assert.deepEqual(await kept(), [[["feat-x", "x-0"]], []], "a row that is no mark stays");
});
