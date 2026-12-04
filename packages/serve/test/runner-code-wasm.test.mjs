// A workflow's `code` nodes run in a WebAssembly engine of their own (runner/code-wasm.ts), on every server alike, and
// never in the runner's process.
//
// Through the real loop (startRunner over createWorkflowLoop and workflowSpecOf) on a real store. Each code node counts
// its calls on the Math of the process it runs in: unset here means it never ran in the runner. Each node's run is on
// the run's node log as a `code` effect with what it cost, and one that stops short of an outcome ends the run as
// code_node_failed, in words that name it. Nothing is rented, and no key is read.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { anthropicPolicy } from "@parcha/agentrun-harness-claude";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";

for (const name of Object.keys(process.env)) if (/^(AGENTRUN_ARCHIL_|AGENTRUN_SERVE_CODE_NODES|AGENTRUN_CODE_NODES_SANDBOX|AGENTRUN_COMPUTE_)/.test(name)) delete process.env[name];

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createWorkflowLoop } = await import("../dist/runner/workflow-loop.js");
const { workflowSpecOf } = await import("../dist/runner/workflow-spec.js");
const { runEntries } = await import("../dist/store-reads/journal.js");
const { KINDS } = await import("../dist/runner/journal-kinds.js");
const { viewOverStore } = await import("../dist/store-view.js");
const { CODE_NODE_MAX_BYTES } = await import("../dist/runner/code-wasm.js");

const RUN = "run-1";
const PRICED = Object.freeze({ id: "faux-priced", api: "anthropic-messages", price: { input: 0, output: 100, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 16_384 });
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };
/** A Mode 2 (hosted) server: run folders on Archil. */
const MODE_2 = { AGENTRUN_ARCHIL_REGION: "aws-us-east-1" };

/** Where a code node counts its calls in the process it runs in: unset here means it never ran in the runner. */
const CALLS = "__agentrunCodeNodeCalls";
const counted = (ret) => `(s) => { Math.${CALLS} = (Math.${CALLS} || 0) + 1; return ${ret}; }`;
const OUT = { type: "object", required: ["n"], properties: { n: { type: "integer" } } };
const flowOf = (root, out = OUT) => ({ v: 2, name: "tally", schemas: { In: { type: "object", additionalProperties: true }, Out: out }, input: { schemaId: "In" }, output: { schemaId: "Out", path: "result" }, root });

const FLOWS = {
  // Its sum is the code's own work on the state, so the run's output is what the engine computed.
  plain: { flow: flowOf({ node: "code", label: "sum", code: counted("{ result: { n: s.values.reduce((a, b) => a + b, 0) } }") }), input: { values: [1, 2, 3] }, output: { n: 6 }, runs: 1 },
  // A nested workflow runs on the deps the DSL scopes to the child: its code node gets the same engine.
  "nested workflow": {
    flow: flowOf({ node: "workflow", label: "sub", input: {}, out: "Out", as: "result", workflow: { v: 2, name: "inner", schemas: { In: { type: "object", additionalProperties: true }, Out: OUT }, input: { schemaId: "In" }, output: { schemaId: "Out", path: "r" }, root: { node: "code", label: "inner-count", code: counted("{ r: { n: 7 } }") } } }),
    output: { n: 7 },
    runs: 1,
  },
  "map body": {
    flow: flowOf({ node: "chain", steps: [
      { node: "map", label: "each", itemsPath: "items", as: "doubled", resultPath: "v", body: { node: "code", label: "double", as: "v", code: counted("s.item * 2") } },
      { node: "code", label: "total", code: counted("{ result: { n: s.doubled.reduce((a, b) => a + b, 0) } }") },
    ] }),
    input: { items: [1, 2] },
    output: { n: 6 },
    runs: 3,
  },
};

/** run-1 of `shape` through a runner on the workflow loop, until it rests: its view, its row and its node log's code effects. */
async function ranOn(t, env, shape) {
  delete Math[CALLS];
  t.after(() => { delete Math[CALLS]; });
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-code-wasm-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  let runner;
  t.after(async () => {
    await runner?.close().catch(() => {});
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Flow" }, { id: "rev-1", kind: "workflow", body: { workflow: shape.flow } });
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: shape.input ?? {}, title: "t", place: { mode: "runner" }, max_cost_usd: 20 } });
  const fetch = async () => { throw new Error("a workflow with no model node sends no model request"); };
  const providerOf = () => ({
    modelId: "faux-priced", api: "anthropic-messages", origin: "https://faux.invalid", credential: () => `not-a-secret-${"o"}`,
    policy: anthropicPolicy({ model: "faux-priced", tools: [] }), price: () => 0, capModel: PRICED, fetch,
  });
  runner = startRunner({ store, createLoop: createWorkflowLoop(workflowSpecOf({ store, providerOf, env })), name: "runner-a", ...TIMING });
  const from = Date.now();
  let row;
  for (;;) {
    row = await server.runs.get(RUN);
    if (["ended", "failed", "stopped", "parked"].includes(row.state) && row.runner === null) break;
    if (Date.now() - from > 60_000) assert.fail(`the run never ended: ${JSON.stringify({ state: row.state, summary: row.summary })}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const view = await viewOverStore(server, RUN, { origin: "http://127.0.0.1:1", serverSecrets: () => [] });
  const effects = (await runEntries(server, RUN, ctx)).filter((entry) => entry.kind === KINDS.nodeEffect && entry.data?.tool === "code").map((entry) => entry.data);
  return { view, row, effects };
}

for (const [name, shape] of Object.entries(FLOWS)) {
  for (const [mode, env] of [["self-hosted (Mode 1)", {}], ["hosted (Mode 2)", MODE_2]]) {
    test(`a code node (${name}) on a ${mode} runner runs in its engine, never in the runner's process, with its receipt on the node log`, { timeout: 120_000 }, async (t) => {
      const { view, effects } = await ranOn(t, env, shape);
      assert.equal(view.status, "completed", JSON.stringify({ status: view.status, error: view.error }));
      assert.deepEqual(view.result?.output, shape.output, "the run's output is what the engine computed");
      assert.equal(Math[CALLS], undefined, `the code node's code ran ${Math[CALLS]} time(s) in the runner's process`);
      const ends = effects.filter((line) => line.t === "effect.end");
      assert.equal(effects.filter((line) => line.t === "effect.start").length, shape.runs, "one start for each code node reached");
      assert.equal(ends.length, shape.runs, "one end for each");
      for (const end of ends) {
        assert.equal(end.status, "done");
        assert.equal(end.output.engine, "quickjs-wasm");
        for (const key of ["vm_ms", "run_ms", "in_bytes", "out_bytes"]) assert.ok(typeof end.output[key] === "number" && end.output[key] >= 0, `${key}: ${JSON.stringify(end.output)}`);
      }
    });
  }
}

test("the escape hatch is gone: AGENTRUN_SERVE_CODE_NODES=1 runs nothing in the runner's process", { timeout: 120_000 }, async (t) => {
  const { view } = await ranOn(t, { AGENTRUN_SERVE_CODE_NODES: "1" }, FLOWS.plain);
  assert.equal(view.status, "completed", JSON.stringify({ status: view.status, error: view.error }));
  assert.equal(Math[CALLS], undefined);
});

test("a code node over its bytes fails the run as code_node_failed, in words that name it", { timeout: 120_000 }, async (t) => {
  const shape = { flow: flowOf({ node: "code", label: "sum", code: "() => ({ result: { n: 1, pad: \"x\".repeat(9 * 1024 * 1024) } })" }), input: {} };
  const { view, effects } = await ranOn(t, {}, shape);
  assert.equal(view.status, "failed");
  assert.equal(view.error?.code, "code_node_failed", JSON.stringify(view.error));
  assert.match(view.error?.message ?? "", new RegExp(`code node "sum" returned \\d+ bytes, over the ${CODE_NODE_MAX_BYTES}`));
  assert.equal(effects.at(-1)?.status, "failed");
});

test("a code node out of memory fails the run as code_node_failed, and the runner goes on", { timeout: 120_000 }, async (t) => {
  const shape = { flow: flowOf({ node: "code", label: "grow", code: "() => { const a = []; for (;;) a.push(new Array(1e6).fill(1)); }" }), input: {} };
  const { view } = await ranOn(t, {}, shape);
  assert.equal(view.status, "failed");
  assert.equal(view.error?.code, "code_node_failed", JSON.stringify(view.error));
  assert.match(view.error?.message ?? "", /code node "grow" ran out of memory/);
  const again = await ranOn(t, {}, FLOWS.plain);
  assert.equal(again.view.status, "completed");
});

test("a code node whose code throws fails its run in the code's words, and never ran in the runner", { timeout: 120_000 }, async (t) => {
  const shape = { flow: flowOf({ node: "code", label: "sum", code: counted("{ result: { n: s.missing.length } }") }), input: {} };
  const { view, effects } = await ranOn(t, {}, shape);
  assert.equal(view.status, "failed");
  assert.notEqual(view.error?.code, "code_node_failed", "the code's own failure is no limit's");
  assert.equal(Math[CALLS], undefined);
  assert.equal(effects.filter((line) => line.t === "effect.end").length, 1, "it ran in its engine");
});

test("a workflow whose code node is never reached starts no engine", { timeout: 120_000 }, async (t) => {
  const shape = { flow: flowOf({ node: "map", label: "each", itemsPath: "items", as: "result", body: { node: "code", label: "double", code: counted("s.item * 2") } }, { type: "array" }), input: { items: [] } };
  const { view, effects } = await ranOn(t, {}, shape);
  assert.equal(view.status, "completed", JSON.stringify({ status: view.status, error: view.error }));
  assert.equal(effects.length, 0);
});
