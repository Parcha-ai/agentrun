// What the reads say of a learned workflow's check that starts at the end of the run that compiled it (runner/promotion.ts
// checkWritten) and of a served run's audit, over runs ended in the store as a runner ends them:
//   - the compiling run's receipt says its check started (`workflow_compiled` `check: "started"`) when its check's record
//     was there by its end; as before when not;
//   - GET /agents/{id}/learning says how many more runs a check that waits for them needs (`needs_runs`), never a bare
//     `checking`; nothing for a check at work or one that starts on the next run;
//   - a served run's `learning_work.shadow` lists its audit's shadow from its start (id, state, verdict, cost), and its
//     receipt says the audit (`workflow_audited`).
import assert from "node:assert/strict";
import { test } from "node:test";
import { putLearning } from "./learn-support.mjs";
import { putPromotions, readmeOf } from "./learned-workflow-seed-support.mjs";
import { schemaProblems } from "./schema-support.mjs";
import { agent, serve } from "./support.mjs";

const { noteLearningChild } = await import("../dist/learning-work.js");
const { addAuditLines, shadowRunId } = await import("../dist/learn/audit.js");

const DIGEST = "d".repeat(16);
const CALLER = "key:check-reads-test";
const learns = (workflows = []) => ({ input: { content: "What is 1 plus 41?" }, title: "t", place: { mode: "runner" }, caller: CALLER, learning: { seed: "a".repeat(40), section: "", ...(workflows.length ? { workflows } : {}) } });
const dropped = { state: "dropped", reason: "empty", detail: "Nothing new to keep from this run." };
const wrote = { state: "merged", reason: null, merged: "b".repeat(40), detail: "Kept.", workflows: [{ file: "workflows/answer/workflow.json", name: "answer" }], compiled: { workflow: "answer", digest: DIGEST } };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const FLOW = { v: 2, name: "answer", schemas: { In: { type: "object", properties: { content: { type: "string" } }, required: ["content"] }, Answer: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] } }, input: { schemaId: "In" }, output: { schemaId: "Answer", path: "answer" }, root: { node: "extract", label: "answer", instructions: "Answer the question.", out: "Answer", as: "answer" } };

/** A server with no runner and agent `source` of `learning`, each run ended in the store as a runner ends it: its cost,
 *  its metrics, and the learning its end kept (`kept`, a learning_proposals row). */
async function world(t, learning) {
  const server = await serve(t, { learning: "on", runner: false });
  const { api, store, baseUrl } = server;
  const made = await api("POST", "/agents", agent("source", { learning }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const revisionId = (await store.agents.get("source")).currentRevision;
  const doc = await (await fetch(`${baseUrl}/openapi.json`)).json();
  const create = (id, body = learns()) => store.runs.create({ id, agentId: "source", revisionId }, { body });
  const end = async (id, { body = learns(), costUsd = 0.04, metrics = { path: "agent" }, kept = dropped, created = false, state = "ended" } = {}) => {
    if (!created) await create(id, body);
    const claim = await store.claim(id, "runner-a", { leaseMs: 60_000 });
    await store.runs.update(claim, { state, costUsd, metrics }, kept ? { also: [{ table: "learning_proposals", row: { round: 1, turn: {}, proposal: kept } }] } : undefined);
    await sleep(3);
  };
  const run = async (id) => {
    const { status, body } = await api("GET", `/runs/${id}`);
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(schemaProblems(doc, doc.paths["/runs/{run_id}"].get.responses["200"].content["application/json"].schema, body), [], JSON.stringify(body));
    return body;
  };
  const learningRead = async () => {
    const { status, body } = await api("GET", "/agents/source/learning");
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(schemaProblems(doc, doc.paths["/agents/{agent_id}/learning"].get.responses["200"].content["application/json"].schema, body), [], JSON.stringify(body));
    return body;
  };
  return { ...server, create, end, run, learningRead };
}

test("the compiling run's receipt: a check its own learning started (its replays the run's learning work) says so, written after its row ended as a run's learning is; another run's check of it does not", async (t) => {
  const { end, run, store } = await world(t, { compile_after: 3 });
  await end("compiled-1", { kept: wrote });
  // Its end's learning, after its row ended: the check's replays named as its learning work, then its record.
  const replays = ["replay-a", "replay-b", "replay-c"];
  for (const [at, id] of replays.entries()) await noteLearningChild(store.settings, "compiled-1", { run: id, kind: "replay", at: Date.now() + at });
  await putPromotions(store, "source", [{ workflow: "answer", digest: DIGEST, at: new Date(Date.now() + 1_000).toISOString(), decided: "replaying", reason: "checking it on 3 inputs", runs: replays, inputs: ["compiled-1", "p-1", "p-2"] }]);
  assert.deepEqual((await run("compiled-1")).learning_receipt, {
    text: "Wrote my workflow `answer` and started its check; it serves once the check passes.",
    items: [{ kind: "workflow_compiled", workflow: "answer", kept: true, check: "started" }],
  });
  // The same revision written by a run that started no check of it (a later claim's check, another run's replays): as before.
  await end("compiled-2", { kept: wrote });
  await noteLearningChild(store.settings, "compiled-2", { run: "replay-z", kind: "replay", at: Date.now() });
  assert.deepEqual((await run("compiled-2")).learning_receipt, { text: "Wrote my workflow `answer`; it serves once its check passes.", items: [{ kind: "workflow_compiled", workflow: "answer", kept: true }] });
});

test("GET /agents/{id}/learning: a workflow whose check waits for more runs (draft_after under serve_after) says how many more, counted down as runs end; none once its check has a record, or when its check does not wait", async (t) => {
  {
    const { end, learningRead, store } = await world(t, { draft_after: 2, serve_after: 4 });
    await end("r-1");
    await end("r-2", { kept: wrote });
    await putLearning(store, "source", { "workflows/answer/workflow.json": JSON.stringify(FLOW), "workflows/answer/README.md": readmeOf("answer", "Answers a question") }, { runId: "r-2" });
    const [first] = (await learningRead()).workflows;
    assert.deepEqual([first.name, first.status, first.needs_runs], ["answer", "checking", 2], JSON.stringify(first));
    await end("r-3");
    assert.equal((await learningRead()).workflows[0].needs_runs, 1, "one more run ended: one fewer needed");
    await end("r-4");
    assert.equal(Object.hasOwn((await learningRead()).workflows[0], "needs_runs"), false, "enough runs: the next claim starts its check");
  }
  {
    // A check at work: its record says so, nothing to wait for.
    const { end, learningRead, store } = await world(t, { draft_after: 2, serve_after: 4 });
    await end("s-1");
    await end("s-2", { kept: wrote });
    await putLearning(store, "source", { "workflows/answer/workflow.json": JSON.stringify(FLOW), "workflows/answer/README.md": readmeOf("answer", "Answers a question") }, { runId: "s-2" });
    const { workflowDigest } = await import("../dist/runner/workflow-first.js");
    await putPromotions(store, "source", [{ workflow: "answer", digest: workflowDigest({ workflow: JSON.stringify(FLOW) }), at: new Date().toISOString(), decided: "replaying", reason: "checking" }]);
    const [first] = (await learningRead()).workflows;
    assert.deepEqual([first.status, Object.hasOwn(first, "needs_runs")], ["checking", false], JSON.stringify(first));
  }
  {
    // A regular draft also waits for a complete window.
    const { end, learningRead, store } = await world(t, { compile_after: 4 });
    await end("u-1", { kept: wrote });
    await putLearning(store, "source", { "workflows/answer/workflow.json": JSON.stringify(FLOW), "workflows/answer/README.md": readmeOf("answer", "Answers a question") }, { runId: "u-1" });
    const [first] = (await learningRead()).workflows;
    assert.deepEqual([first.status, first.needs_runs], ["checking", 3], JSON.stringify(first));
  }
});

test("a served run lists its audit's shadow in learning_work from its start: running, then ended with its verdict and cost; its receipt says the audit", async (t) => {
  const { create, end, run, store } = await world(t, { audit_every: 1 });
  // The served workflow on main: an audit's row is written only for a digest a version of its workflow holds.
  await putLearning(store, "source", { "workflows/answer/workflow.json": JSON.stringify(FLOW), "workflows/answer/README.md": readmeOf("answer", "Answers a question") }, { runId: "r-0" });
  const { workflowDigest } = await import("../dist/runner/workflow-first.js");
  const DIGEST = workflowDigest({ workflow: JSON.stringify(FLOW) });
  const served = { input: { content: "What is 1 plus 41?" }, title: "t", place: { mode: "runner" }, caller: CALLER, learning: { seed: "a".repeat(40), section: "", workflows: ["answer"] } };
  await end("served-1", { body: served, metrics: { path: "workflow", workflow: "answer", workflow_digest: DIGEST, workflow_calls: [{ workflow: "answer", digest: DIGEST, caller: "platform", outcome: "answered", usd: 0.04 }], first_choice: "served" }, kept: null });
  const shadow = shadowRunId("served-1");
  // Named as the run's learning work, then made, as the audit's start does (runner/audit.ts startAudit).
  await noteLearningChild(store.settings, "served-1", { run: shadow, kind: "shadow", at: Date.now() });
  await create(shadow, { input: served.input, title: "t", place: { mode: "runner" }, audit: { of: "served-1", workflow: "answer", digest: DIGEST } });
  const running = await run("served-1");
  assert.deepEqual(running.learning_work.shadow, { run_id: shadow, state: "running", agreed: null, cost_usd: null }, JSON.stringify(running.learning_work));
  assert.equal(running.learning_work.state, "running");
  assert.deepEqual(running.learning_work.runs, [shadow]);
  assert.deepEqual(running.learning_receipt.items.find((item) => item.kind === "workflow_audited"), { kind: "workflow_audited", workflow: "answer", ended: false, agreed: null }, JSON.stringify(running.learning_receipt));
  assert.match(running.learning_receipt.text, /An audit is checking this job's answer\./);
  // The shadow ended, its row not written yet: the audit is not over.
  await end(shadow, { created: true, costUsd: 0.12, metrics: { path: "audit", audit: { of: "served-1", workflow: "answer", digest: DIGEST } }, kept: null });
  assert.deepEqual((await run("served-1")).learning_receipt.items.find((item) => item.kind === "workflow_audited"), { kind: "workflow_audited", workflow: "answer", ended: false, agreed: null });
  // Its row written: listed still, with its verdict and its cost.
  await addAuditLines(store.learning, "source", [{ run: "served-1", shadow_run: shadow, workflow: "answer", digest: DIGEST, promoted_at: null, source: "shadow", agreed: true, served_cost: 0.04, shadow_cost: 0.12, at: new Date().toISOString() }]);
  const settled = await run("served-1");
  assert.deepEqual(settled.learning_work.shadow, { run_id: shadow, state: "completed", agreed: true, cost_usd: 0.12 }, JSON.stringify(settled.learning_work));
  assert.equal(settled.learning_work.state, "ended");
  assert.deepEqual(settled.learning_work.runs, []);
  assert.deepEqual(settled.learning_receipt.items.find((item) => item.kind === "workflow_audited"), { kind: "workflow_audited", workflow: "answer", ended: true, agreed: true });
  assert.match(settled.learning_receipt.text, /An audit reran this job and agreed with the answer\./);

  // A shadow that failed with no row: the audit is over, with no verdict, never "checking" forever.
  await end("served-2", { body: served, metrics: { path: "workflow", workflow: "answer", workflow_digest: DIGEST, workflow_calls: [{ workflow: "answer", digest: DIGEST, caller: "platform", outcome: "answered", usd: 0.04 }], first_choice: "served" }, kept: null });
  const failed = shadowRunId("served-2");
  await noteLearningChild(store.settings, "served-2", { run: failed, kind: "shadow", at: Date.now() });
  await end(failed, { body: { input: served.input, title: "t", place: { mode: "runner" }, audit: { of: "served-2", workflow: "answer", digest: DIGEST } }, state: "failed", kept: null });
  const over = await run("served-2");
  assert.deepEqual([over.learning_work.shadow?.state, over.learning_receipt.items.find((item) => item.kind === "workflow_audited")], ["failed", { kind: "workflow_audited", workflow: "answer", ended: true, agreed: null }], JSON.stringify(over));
  assert.match(over.learning_receipt.text, /An audit reran this job and reached no verdict\./);
});

for (const operator_system of [undefined, "Use metric units."]) test(operator_system ? "the learning view counts runs with operator instructions" : "the learning view counts only completed runs under the current instructions", async t => {
  const { end, learningRead, store } = await world(t, { draft_after: 1, serve_after: 2 });
  await end("old");
  await end("writer", { kept: wrote });
  await putLearning(store, "source", { "workflows/answer/workflow.json": JSON.stringify(FLOW), "workflows/answer/README.md": readmeOf("answer", "Answers a question") }, { runId: "writer" });
  await store.agents.addRevision({ agentId: "source", id: "current", kind: "agentic", body: { instructions: "Explain.", learning: { serve_after: 2 } } });
  for (const left of [2, 1, 0]) {
    assert.equal((await learningRead()).workflows[0].needs_runs, left || undefined);
    if (!left) break;
    await store.runs.create({ id: `new-${left}`, agentId: "source", revisionId: "current" }, { body: { ...learns(), operator_system } });
    await end(`new-${left}`, { created: true });
  }
});

const servedPage = "a page of workflow answers precedes the agent answers";
for (const scenario of ["serving", "existing computer", servedPage]) test(`operator instructions in both learning reads when ${scenario}`, async t => {
  const { end, learningRead, api, store } = await world(t, { serve_after: 1 });
  const body = { ...learns(), operator_system: "Use metric units." };
  await end("writer", { body, kept: wrote });
  const commit = await putLearning(store, "source", { "workflows/answer/workflow.json": JSON.stringify(FLOW), "workflows/answer/README.md": readmeOf("answer", "Answers a question") }, { runId: "writer" });
  const { agentDigest } = await import("../dist/learn/promote.js");
  const digest = (await import("../dist/runner/workflow-first.js")).workflowDigest({ workflow: JSON.stringify(FLOW) });
  const revision = await store.agents.revision((await store.agents.get("source")).currentRevision);
  const agent_digest = agentDigest(revision, { operatorSystem: body.operator_system, place: body.place });
  await putPromotions(store, "source", [{ workflow: "answer", digest, agent_digest, commit, at: new Date().toISOString(), decided: "promote", reason: "Checked." }]);
  if (scenario === "existing computer") await end("later", { body: { ...learns(), existing_computer: { provider: "box", id: "desk", region: "east", folder: "/work" } } });
  if (scenario === servedPage) {
    await end("own", { body });
    const call = { workflow: "answer", digest, caller: "platform", outcome: "answered", usd: 0.01 };
    const metrics = { path: "workflow", workflow: "answer", workflow_digest: digest, first_choice: "served", workflow_calls: [call] };
    for (let i = 0; i < 200; i++) await end(`served-${i}`, { body, metrics, costUsd: call.usd, kept: null });
  }
  const line = (await api("GET", "/agents/source/learning/promotions")).body.serving[0];
  assert.deepEqual([(await learningRead()).workflows[0].status, line.state, line.digest, line.champion?.digest], ["serving", "serving", digest, digest]);
});
