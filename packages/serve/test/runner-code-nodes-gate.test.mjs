// A workflow's `code` node runs in the run's process (the DSL's compileTransform), so a server runs one only with
// --allow-code-nodes (AGENTRUN_SERVE_CODE_NODES=1). The run-start check (runnable.ts) refuses a run with one on a server
// without it; this holds the runner to the same rule at the step itself, read from the runner's own environment: with it
// off, a code node fails at its step and its code is never compiled or called, not even by the interpreter's validation
// probes. With it on, the node runs as before.
//
// Through the real loop (startRunner over createWorkflowLoop and workflowSpecOf) on a real store.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { anthropicPolicy } from "@parcha/agentrun-harness-claude";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createWorkflowLoop } = await import("../dist/runner/workflow-loop.js");
const { workflowSpecOf } = await import("../dist/runner/workflow-spec.js");
const { viewOverStore } = await import("../dist/store-view.js");

const PRICED = Object.freeze({ id: "faux-priced", api: "anthropic-messages", price: { input: 0, output: 100, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 16_384 });
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };
/** Where the code node counts its own calls: a global the transform reaches, so a call from anywhere in this process
 *  (the step, or a validation probe) is seen. */
const CALLS = "__agentrunCodeNodeCalls";

const OUT = { type: "object", required: ["n"], properties: { n: { type: "integer" } } };
/** A code node's source that counts each call, returning `ret`. */
const counted = (ret) => `(s) => { Math.${CALLS} = (Math.${CALLS} || 0) + 1; return ${ret}; }`;
const flowOf = (root) => ({ v: 2, name: "tally", schemas: { In: { type: "object", additionalProperties: true }, Out: OUT }, input: { schemaId: "In" }, output: { schemaId: "Out", path: "result" }, root });
/** The shapes a code node reaches the runner in: alone; in a nested workflow, which runs on the deps the DSL scopes to
 *  the child; and in a map's body, whose items run on the deps the DSL hands each. */
const SHAPES = {
  plain: { flow: flowOf({ node: "code", label: "count", code: counted("{ result: { n: 1 } }") }), step: "count" },
  "nested workflow": {
    flow: flowOf({ node: "workflow", label: "sub", input: {}, out: "Out", as: "result", workflow: { v: 2, name: "inner", schemas: { In: { type: "object", additionalProperties: true }, Out: OUT }, input: { schemaId: "In" }, output: { schemaId: "Out", path: "r" }, root: { node: "code", label: "inner-count", code: counted("{ r: { n: 1 } }") } } }),
    step: "sub/inner-count",
  },
  "map body": {
    flow: flowOf({ node: "chain", steps: [
      { node: "map", label: "each", itemsPath: "items", as: "counted", body: { node: "code", label: "per-item", as: "v", code: counted("1") } },
      { node: "code", label: "total", code: counted("{ result: { n: 1 } }") },
    ] }),
    input: { items: [1, 2] },
    step: "per-item",
  },
};

async function endedRun(t, env, shape = SHAPES.plain) {
  delete Math[CALLS];
  t.after(() => { delete Math[CALLS]; });
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-code-nodes-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  let runner;
  t.after(async () => {
    await runner?.close();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Flow" }, { id: "rev-1", kind: "workflow", body: { workflow: shape.flow } });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: shape.input ?? {}, title: "t", place: { mode: "runner" }, max_cost_usd: 1 } });
  // The runner resolves its default tier at the claim; the workflow sends it nothing.
  const fetch = async () => { throw new Error("a workflow with no model node sends no model request"); };
  const providerOf = () => ({
    modelId: "faux-priced", api: "anthropic-messages", origin: "https://faux.invalid", credential: () => `not-a-secret-${"o"}`,
    policy: anthropicPolicy({ model: "faux-priced", tools: [] }), price: () => 0, capModel: PRICED, fetch,
  });
  runner = startRunner({ store, createLoop: createWorkflowLoop(workflowSpecOf({ store, providerOf, env })), name: "runner-a", ...TIMING });
  const from = Date.now();
  for (;;) {
    const row = await server.runs.get("run-1");
    if (["ended", "failed", "stopped"].includes(row.state) && row.runner === null) break;
    if (Date.now() - from > 30_000) assert.fail(`the run never ended: ${JSON.stringify({ state: row.state, summary: row.summary })}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return viewOverStore(server, "run-1", { origin: "http://127.0.0.1:1", serverSecrets: () => [] });
}

for (const [name, shape] of Object.entries(SHAPES)) {
  test(`a runner without AGENTRUN_SERVE_CODE_NODES fails a code node (${name}) at its step, never compiles or calls its code, and says why`, async (t) => {
    const view = await endedRun(t, {}, shape);
    assert.equal(Math[CALLS], undefined, `the code node's code ran ${Math[CALLS]} time(s) in the run's process`);
    assert.equal(view.status, "failed", JSON.stringify({ status: view.status, error: view.error, result: view.result }));
    // The run's own error says which step did not run and how to turn code nodes on, not only that it failed.
    assert.deepEqual(view.error, { code: "code_nodes_off", message: `This runner runs no code nodes, so the step "${shape.step}" did not run: start the server and its runner with --allow-code-nodes (or AGENTRUN_SERVE_CODE_NODES=1) to run them.`, retryable: false });
  });

  test(`a runner with AGENTRUN_SERVE_CODE_NODES=1 runs the code node (${name}) as before`, async (t) => {
    const view = await endedRun(t, { AGENTRUN_SERVE_CODE_NODES: "1" }, shape);
    assert.equal(view.status, "completed", JSON.stringify({ status: view.status, error: view.error }));
    assert.deepEqual(view.result?.output, { n: 1 });
    assert.ok(Math[CALLS] >= 1, "the code node ran");
  });
}
