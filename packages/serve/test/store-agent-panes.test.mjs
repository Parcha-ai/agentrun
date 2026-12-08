// EXPERIMENTAL (runner/pane-loop.ts): an agent has at most one pane that has not ended (Runs.create `pane`, schema.ts
// AGENT_PANES). Runs on SQLite and, under `npm run test:pg`, on Postgres, where starts at once from two stores of one
// schema race in separate transactions.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PaneLive, PaneStopping } from "../dist/store/index.js";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";

const pane = (store, id, agentId = "agent-1", revisionId = "rev-1") => store.runs.create({ id, agentId, revisionId, pane: true }, { body: { input: { content: "" }, pane: "codex" } });
const end = async (store, runId) => {
  const claim = await store.claim(runId, "runner-a");
  assert.ok(claim, `${runId} claimed`);
  await store.runs.update(claim, { state: "stopped", outcome: "cancelled", summary: "stopped by a person" });
};

test("an agent's second pane is refused while its first has not ended (PaneLive names it, nothing written); a run that is no pane, and another agent's pane, are not; an ended pane makes room", async (t) => {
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

test("pane starts at once, from two stores of one store, make one pane: every other is refused naming it", async (t) => {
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
