// The lister reads, each pass, the folder statuses of every agent with a run held for its owner's OK, and marks that
// agent's held listings behind only when the statuses it reads are not the ones it read last (run-listing.ts). An agent
// whose learning has no save, or a save with no folder to read, reads as no statuses at all: the same every pass, so its
// listings are not marked behind again pass after pass. Marked behind, they are built again, and a pass that built a
// listing is followed at once by the next: a loop of reads and writes on the store, for nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";

const { createLister } = await import("../dist/run-listing.js");
const { statusesOf } = await import("../dist/learning-routes.js");

const FLOW = "workflows/file-ticket/workflow.json";

test("an agent with a held run and no learning save is not relisted again by every pass", { timeout: 120_000 }, async (t) => {
  const { store } = await storeOn(t);
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "File the ticket.", learning: true } });
  // A run whose learning ended merged with a draft held for the owner's OK, the save it merged into no longer among the
  // agent's (the agent's learning has none).
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "File it." }, title: "t", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const kept = { state: "merged", merged: "a".repeat(40), detail: "Waiting for your OK: workflow file-ticket.", workflows: [{ file: FLOW, name: "file-ticket", pending: true }] };
  await store.runs.update(claim, { state: "ended" }, { also: [{ table: "learning_proposals", row: { turn: {}, proposal: kept } }] });
  assert.equal(await store.learning.newestSave("agent-1"), undefined, "the agent's learning has no save");

  const relisted = [];
  // Each pass that marks the agent's listings behind builds them again, and a pass that built one is followed at once by
  // the next: past a few, the pass fails here, so settled() returns and the count is read.
  const relist = (target) => async (args) => {
    if (args?.agentId) relisted.push(args.agentId);
    if (relisted.length > 3) throw new Error("relisted again and again");
    return target.relist(args);
  };
  const runs = new Proxy(store.runs, { get: (target, key) => (key === "relist" ? relist(target) : typeof target[key] === "function" ? target[key].bind(target) : Reflect.get(target, key)) });
  const counted = new Proxy(store, { get: (target, key) => (key === "runs" ? runs : typeof target[key] === "function" ? target[key].bind(target) : Reflect.get(target, key)) });
  const deps = { origin: "http://127.0.0.1:7340", serverSecrets: () => [], sealKey: undefined, keyEnv: () => ({}), statuses: (agentId) => statusesOf(store, agentId) };
  const lister = createLister(counted, () => deps, { idleMs: Infinity });
  t.after(() => lister.stop());
  await lister.settled();
  for (let pass = 0; pass < 3; pass++) await lister.settled();
  await lister.stop();
  assert.deepEqual(relisted, [], "no pass marked the agent's held listings behind: its statuses read the same each pass");
});
