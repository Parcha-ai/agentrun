// The store's half of a run's fetch group (Runs.fetchScope), on SQLite and on Postgres (store-target.mjs): the name a
// run's web_fetch reads are counted under with other runs', and what gave it. The run's own workspace, else its agent's,
// wins over the group its start named (a workspace's runs are counted as the workspace's); a run with neither is counted
// alone (null); a run that is not there is undefined. fetch-budget.ts says a grouped run's refusal in its account's words.
import assert from "node:assert/strict";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";

test("a run's fetch scope is its workspace, its own then its agent's, else the group its start named, each said with what gave it; null for neither, undefined for no run", async (t) => {
  const { store } = await storeOn(t);
  await store.agents.create({ id: "shared", name: "shared" }, { id: "rev-shared", kind: "agentic", body: { instructions: "Answer." } });
  await store.agents.create({ id: "scoped", name: "scoped", workspace: "team:agent" }, { id: "rev-scoped", kind: "agentic", body: { instructions: "Answer." } });
  await store.runs.create({ id: "grouped", agentId: "shared", revisionId: "rev-shared", fetchGroup: "team:one" });
  await store.runs.create({ id: "own-workspace", agentId: "shared", revisionId: "rev-shared", workspace: "team:run", fetchGroup: "team:one" });
  await store.runs.create({ id: "agent-workspace", agentId: "scoped", revisionId: "rev-scoped", fetchGroup: "team:one" });
  await store.runs.create({ id: "alone", agentId: "shared", revisionId: "rev-shared" });

  assert.deepEqual(await store.runs.fetchScope("grouped"), { name: "team:one", by: "group" });
  assert.deepEqual(await store.runs.fetchScope("own-workspace"), { name: "team:run", by: "workspace" }, "its own workspace wins over its group");
  assert.deepEqual(await store.runs.fetchScope("agent-workspace"), { name: "team:agent", by: "workspace" }, "its agent's workspace wins over its group");
  assert.equal(await store.runs.fetchScope("alone"), null, "a run of no workspace and no group is counted alone");
  assert.equal(await store.runs.fetchScope("run-missing"), undefined);
});
