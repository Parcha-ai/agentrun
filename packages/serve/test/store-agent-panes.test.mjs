// EXPERIMENTAL (runner/pane-loop.ts): an agent's panes by name (Runs.create `pane`, schema.ts AGENT_NAMED_PANES and
// AGENT_PANES). By default (`max` 1) an agent has at most one pane that has not ended; with a higher `max` it has as many,
// one per name. Runs on SQLite and, under `npm run test:pg`, on Postgres, where starts at once from two stores of one
// schema race in separate transactions.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PaneLimit, PaneLive, PaneStopping } from "../dist/store/index.js";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";
import { raw } from "./store-target.mjs";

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

test("a pane asked to stop (or cancel) is no live pane: holding nothing (queued) a new pane takes its place; still running (claimed) a new one is refused (PaneStopping names it, nothing written); livePane names neither", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  // Queued, never claimed, then asked to stop: it holds nothing, so a new pane takes its place.
  await pane(store, "pane-1");
  assert.equal(await store.runs.livePane("agent-1"), "pane-1");
  await store.command("pane-1", { kind: "stop", body: {} });
  assert.equal(await store.runs.livePane("agent-1"), undefined, "a pane asked to stop is none to join");
  await pane(store, "pane-2");
  assert.equal(await store.runs.livePane("agent-1"), "pane-2", "the new pane is the agent's");
  // Claimed (it runs: its claim holds the agent's workspace), then asked to cancel: no second beside it.
  const claim = await store.claim("pane-2", "runner-a");
  assert.ok(claim, "pane-2 claimed");
  await store.command("pane-2", { kind: "cancel", body: {} });
  assert.equal(await store.runs.livePane("agent-1"), undefined);
  await assert.rejects(pane(store, "pane-3"), (error) => error instanceof PaneStopping && error.runId === "pane-2" && error.agentId === "agent-1");
  assert.equal(await store.runs.get("pane-3"), undefined, "the refused pane wrote no run");
  // Ended, it makes room.
  await store.runs.update(claim, { state: "stopped", outcome: "cancelled", summary: "cancelled by a person" });
  await pane(store, "pane-4");
  assert.equal(await store.runs.livePane("agent-1"), "pane-4");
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
