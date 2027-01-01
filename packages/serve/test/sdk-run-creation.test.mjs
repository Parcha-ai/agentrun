import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { learningCommit } from "../dist/learn/commit.js";
import { promotionsOf, sdkDigest } from "../dist/learn/promote.js";
import { learningOf } from "../dist/learn/rows.js";
import { seedAt } from "../dist/learning.js";
import { SdkRuns } from "../dist/sdk/runs.js";
import { Unanswered } from "../dist/store/index.js";
import { sdkWriter, putPromotions } from "./learned-workflow-seed-support.mjs";
import { storeOn } from "./store-helpers.mjs";

const body = { runtime: "claude-agent-sdk", input: "Check release status.", instructions: "Use the backend tools." };
const origin = { key: "sdk-start", fingerprint: "start-request" };
const inboxKey = (id) => `sdk-run:${id}`;

async function fixture(t, learning = false) {
  const { store, dir } = await storeOn(t);
  const agentId = "sdk-agent", revisionId = "sdk-revision";
  const revision = { id: revisionId, kind: "agentic", body: { instructions: body.instructions, sdk: { runtime: body.runtime }, learning } };
  await store.agents.create({ id: agentId, name: agentId }, revision);
  const entry = { agent: await store.agents.get(agentId), revision };
  const sdk = new SdkRuns(store, dir, "fake-test-key");
  const start = (input, requestedOrigin, deps = {}) => sdk.start(
    entry, input, { pinnedOf: async () => ({ revision, version: 1 }), ...deps },
    requestedOrigin, { model: "test-model", check: async () => {} }, "https://console.example",
  );
  return { store, start, agentId, revisionId };
}

test("an SDK start recovers its receipt and inbox when the run commit's reply is lost", async (t) => {
  const { store, start } = await fixture(t);
  const create = store.runs.create;
  let runId;
  t.mock.method(store.runs, "create", async (run, ...args) => {
    runId = run.id;
    await create(run, ...args);
    throw new Unanswered("its commit", 1);
  });

  const receipt = await start(body, origin).catch((error) => error);
  assert.ok(runId);
  assert.equal((await store.runs.get(runId))?.id, runId);
  assert.equal((await store.settings.get(inboxKey(runId)))?.run_id, runId, "the committed SDK run keeps its inbox");
  assert.equal(receipt.run_id, runId, "the start returns the committed run's receipt");
});

test("an SDK start that fails before commit never publishes an inbox or run", async (t) => {
  const { store, start } = await fixture(t);
  const create = store.runs.create;
  const failure = new Error("launch could not be serialized");
  let runId, inboxBeforeCommit;
  t.mock.method(store.runs, "create", async (run, launch, ...args) => {
    runId = run.id;
    inboxBeforeCommit = await store.settings.get(inboxKey(runId));
    // Launch serialization happens after the store inserts the run and origin, but before commit.
    return create(run, { ...launch, body: { ...launch.body, toJSON() { throw failure; } } }, ...args);
  });

  await assert.rejects(start(body, origin), (error) => error === failure);
  assert.ok(runId);
  assert.equal(await store.runs.get(runId), undefined);
  assert.equal(await store.settings.get(inboxKey(runId)), undefined);
  assert.equal(await store.runOfOrigin(origin.key), undefined);
  assert.equal(inboxBeforeCommit, undefined, "the inbox is not visible before the run commits");
});

async function workflowFixture(t) {
  const { store, start, agentId, revisionId } = await fixture(t, true);
  const writer = "workflow-writer";
  await sdkWriter(store, writer);
  await store.runs.create({ id: writer, agentId, revisionId });
  await store.runs.update(await store.claim(writer, "runner", { leaseMs: 60_000 }), { state: "ended" });
  const tool = { name: "mcp:backend/status", description: "Read release status.", input_schema: { type: "object" }, permission: "allow", price_usd: 0 };
  const workflow = JSON.stringify({
    v: 2, name: "status",
    schemas: { Input: { type: "object" }, Answer: { type: "object", properties: { ready: { type: "boolean" } }, required: ["ready"] } },
    input: { schemaId: "Input" }, output: { schemaId: "Answer", path: "answer" },
    root: { node: "call", label: "status", via: "tool", tool: tool.name, args: {}, out: "Answer", as: "answer", deadline_s: 5 },
  });
  const learning = learningOf(store, agentId);
  const saved = await learningCommit(learning, {
    runId: writer, reason: "Learned the status check.", files: [
      { path: "workflows/status/workflow.json", text: workflow },
      { path: "workflows/status/README.md", text: "---\nname: status\ndescription: Read release status.\n---\n" },
    ],
  });
  assert.equal(saved.ok, true);
  const request = { ...body, workflow_tools: [tool] };
  const deps = { learning: "on", seedFor: async () => ({ seed: await seedAt(learning, saved.commit) }) };
  return { store, start, agentId, writer, workflow, saved, request, deps };
}

test("an SDK start refuses a selected workflow whose writer is purged before the run commits", async (t) => {
  const { store, start, agentId, writer, workflow, saved, request, deps } = await workflowFixture(t);
  await putPromotions(store, agentId, [{
    workflow: "status", digest: createHash("sha256").update(workflow).digest("hex").slice(0, 16),
    at: new Date().toISOString(), decided: "promote", agent_digest: sdkDigest(request), reason: "Checked the status workflow.", commit: saved.commit,
  }]);
  const intact = await start(request, undefined, deps);
  assert.deepEqual((await store.settings.get(inboxKey(intact.run_id))).learning_writers, [writer]);

  const create = store.runs.create;
  let runId;
  t.mock.method(store.runs, "create", async (run, ...args) => {
    runId = run.id;
    await store.runs.purge(writer, { meters: null, spend: { usd: null }, learning: null });
    return create(run, ...args);
  });
  const refused = await start(request, origin, deps).catch((error) => error);
  assert.ok(runId);
  assert.equal(await store.runs.get(runId), undefined, "a start that loses the learning-source check never commits a run");
  assert.equal(await store.settings.get(inboxKey(runId)), undefined);
  assert.equal(refused.code, "unavailable");
  assert.equal(refused.extra.retry_after_ms, 1_000);
});

test("an unanswered SDK commit retains its check reservation while the run is not yet visible", async (t) => {
  const { store, start, agentId, request, deps } = await workflowFixture(t);
  const create = store.runs.create;
  let commit, runId;
  t.mock.method(store.runs, "create", async (run, ...args) => {
    runId = run.id;
    commit = () => create(run, ...args);
    throw new Unanswered("its commit", 1);
  });

  await assert.rejects(start(request, origin, deps), Unanswered);
  assert.ok(runId);
  assert.equal(await store.runs.get(runId), undefined);
  assert.equal(await store.settings.get(inboxKey(runId)), undefined);
  const reservation = (await promotionsOf(store.learning, agentId)).at(-1);
  assert.deepEqual(reservation?.runs, [runId], "the native turn remains reserved while the commit can still land");

  await commit();
  assert.equal((await store.settings.get(inboxKey(runId)))?.learning_check?.id, reservation.replay_id);
});
