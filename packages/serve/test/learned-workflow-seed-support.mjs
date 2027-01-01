// Shared by the runner's learned-workflow tests: an agent's learned workflows saved on its learning rows through the one
// write a run's compile merge lands a draft with (learningCommit), then a person's retire (changeWorkflow), and the
// learning start a launch carries over the save they landed at. The runner reads them from there at the claim
// (runner/learning-seed.ts), never from a pin in the run's directory. `target` is the store (or a test server, or its
// data directory: learn-support.mjs overStore).
import assert from "node:assert/strict";
import { overStore } from "./learn-support.mjs";

const { learningCommit } = await import("../dist/learn/commit.js");
const { learningOf, readView } = await import("../dist/learn/rows.js");
const { changeWorkflow, etagOf } = await import("../dist/learning-routes.js");
const { agentDigest, sdkDigest, recordPromotion } = await import("../dist/learn/promote.js");
const { workflowDigest } = await import("../dist/runner/workflow-first.js");

/** The promotion records of `flows` (each `{ name, workflow }`) as their one check promoted them (runner/promotion.ts
 *  decideCheck): a landed workflow serves first only once its check promoted it, and with no run of the agent's to check
 *  it on it is never promoted (it stops). What a test of serving starts from. */
export const checkedOf = (flows) => flows.map(({ name, workflow }) => ({
  workflow: name, digest: workflowDigest({ workflow: JSON.stringify(workflow) }), at: new Date(0).toISOString(), decided: "promote", source: "check",
  reason: "checked on 1 of the agent's inputs: promoted", check: { compile_after: 20, agree_min: 0.8, alone_min: 0.7, attempt: 1, n: 1, agreed: 1, alone: 1, agent_agreed: 1, joint: true, of: [] },
}));

/** The definition under which the fixture checked a workflow. */
export async function currentDigest(store, agentId, start) {
  if (start?.workflow_tools) return sdkDigest(start);
  const agent = await store.agents.get(agentId);
  return agentDigest(await store.agents.revision(agent.currentRevision), start);
}

/** Records `flows` promoted by their checks (checkedOf) as agent `agentId`'s promotion records. */
export async function promoteChecked(target, agentId, flows, start) {
  await overStore(target, async (store) => {
    const agent_digest = await currentDigest(store, agentId, start);
    for (const record of checkedOf(flows)) assert.equal((await recordPromotion(store.learning, agentId, { ...record, agent_digest }, () => true)).won, true);
  });
}

/** Agent `agentId`'s promotion records replaced by `items` (each a PromotionRecord), as a test lays them down whole: each
 *  written with its digest exempt from the store's check that a version holds it (`anyDigest`, as a failed draft's
 *  record is), since a fixture names made-up digests. */
export const putPromotions = (target, agentId, items) => overStore(target, async (store) => {
  await store.learning.changeRecords(agentId, "promotion", () => ({ records: [], result: undefined }));
  for (const record of items) {
    await store.learning.changeRecords(agentId, "promotion", (saved) => ({
      records: [...saved.map(({ seq, runId, workflow, digest, data }) => ({ seq, runId, workflow, digest, data })), { runId: null, workflow: record.workflow, digest: record.digest, data: record }], result: undefined,
    }), { anyDigest: record.digest });
  }
});

/** The given records checked under the agent's current definition. */
export async function putChecked(store, id, items, start) {
  const agent_digest = await currentDigest(store, id, start);
  return putPromotions(store, id, items.map(item => ({ ...item, agent_digest })));
}

/** A learned workflow's README.md, as a merge keeps it: its name and the line its tool's description says it with. */
export const readmeOf = (name, description, extra = "") => `---\nname: ${name}\ndescription: ${description}\n${extra}---\n`;

/** Lands `flows` on agent `agentId`'s learning, each `{ name, description, workflow, status }`: merged by a run as its
 *  compile merge lands a draft (`pending`: held for its owner's OK), then `retired` ones retired by a person (the retire
 *  route's write, changeWorkflow). Answers the newest save's version id after: what a run's learning start pins. */
export async function landWorkflows(target, agentId, flows) {
  return overStore(target, async (store) => {
    const learning = learningOf(store, agentId);
    // The first save made as a first run's seed makes it.
    await store.learning.seed(agentId);
    let at = 0;
    for (const { name, description, workflow, status } of flows) {
      const readme = `workflows/${name}/README.md`;
      const merged = await learningCommit(learning, {
        runId: `run-learned-${++at}`, reason: `learned ${name}`,
        files: [{ path: `workflows/${name}/workflow.json`, text: JSON.stringify(workflow) }, { path: readme, text: readmeOf(name, description) }],
        ...(status === "pending" ? { held: [readme] } : {}),
      });
      assert.equal(merged.ok, true, JSON.stringify(merged));
    }
    for (const { name } of flows.filter(({ status }) => status === "retired")) {
      const item = (await readView(learning)).workflows.find((one) => one.name === name);
      const retired = await changeWorkflow(store, agentId, item.file, { action: "retire", ifMatch: etagOf(item.oid), refuse: [] });
      assert.equal(retired.status, 200, JSON.stringify(retired));
    }
    const view = await readView(learning);
    const statuses = Object.fromEntries(view.workflows.map((one) => [one.name, one.status]));
    assert.deepEqual(statuses, Object.fromEntries(flows.map(({ name, status = "active" }) => [name, status])), "each workflow lands with its status");
    return view.main;
  });
}

/** The run's learning start, as a launch carries it: the seed its learning pinned, no corrections section. */
export const startAt = (seed) => ({ seed, section: "" });

/** The completed native turn behind a connected draft landed by a test. */
export async function sdkWriter(store, run = "run-learned-1", name = "web_search", status = "completed") {
  await store.settings.put(`sdk-run:${run}`, {
    run_id: run, compile_sources: [run], compile_traces: 0, created_at: 1, expires_at: 2, completion: { status: "completed", answer: "Ready" },
    batches: [{ sequence: 1, events: [
      { type: "tool", id: "search", name, status: "started", input: {} },
      { type: "tool", id: "search", name, status, output: "Ready" },
    ] }],
  });
}
