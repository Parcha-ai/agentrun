// A step that fails before anything under it is written (a read of a state path no node wrote, which a save only warns of
// past a map) is where its run failed: the run's error names it, and its graph draws it failed. The journal holds the
// step's beginning once the run has failed, though no effect or decision of it was ever written.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { inspectWorkflow } from "@parcha/agentrun-dsl";
import { createWorkflowExtension } from "../dist/workflow/task.js";
import { readWorkflowRun, startWorkflowRevision, workflowCarry } from "../dist/workflow-run.js";
import { storeOn } from "./store-helpers.mjs";
import { FAUX } from "./support.mjs";

const { runModels, FAUX_ENV } = await import("../dist/model.js");

const MISSING = 'interpolation path "fuond" is not present in the state';

/** A map `each` asks a tool of each prompt; then `sum` reads `{fuond}`, a typo of the map's `answers`. */
const pastMap = (sum) => ({
  v: 2, name: "past-map",
  schemas: {
    In: { type: "object", required: ["prompts"], properties: { prompts: { type: "array", items: { type: "string" } } } },
    Any: {},
    Answer: { type: "object", required: ["yes"], properties: { yes: { type: "boolean", description: "Is the sum yes?" } } },
  },
  input: { schemaId: "In" },
  output: { schemaId: "Any" },
  root: { node: "chain", steps: [
    { node: "map", label: "each", itemsPath: "prompts", as: "answers", body: { node: "call", label: "ask", via: "tool", tool: "ask_tool", args: { prompt: "{item}" }, out: "Any", as: "answer", deadline_s: 60 } },
    sum,
  ] },
});

/** Runs `workflow` over two prompts on a claimed run's journal; returns the view and the carry. */
async function failedRun(t, workflow) {
  const { store } = await storeOn(t);
  await store.agents.create({ id: "agent-1", name: "agent-1" }, { id: "rev-1", kind: "workflow", body: { workflow } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const started = [];
  const workflows = createWorkflowExtension({
    run: () => ({ adapters: {
      runEffect: async ({ node }) => { started.push(node.label); return { yes: true }; },
      runJudge: async () => { started.push("judge"); throw new Error("sum never asks"); },
    }, durableNodes: true }),
  });
  const registry = createRegistry();
  registry.install(workflows.extension);
  const { models } = await runModels({ [FAUX_ENV]: FAUX }, undefined, ["default"]);
  const harness = await Harness.open(store.journal(claim), { models, registry, onReport: () => {} }, BACKGROUND_CONTEXT);
  t.after(() => harness.close(BACKGROUND_CONTEXT));
  const run = { runId: "run-1", agentId: "agent-1", revision: { id: "rev-1", kind: "workflow", body: { workflow } } };
  const outcome = await startWorkflowRevision({ harness, workflows, context: BACKGROUND_CONTEXT, run, input: { prompts: ["one", "two"] }, tools: inspectWorkflow(workflow).requires.tools });
  assert.equal(outcome.status, "refused", JSON.stringify(outcome));
  assert.deepEqual(started, ["ask", "ask"], "sum fails before anything of it starts");
  const read = { ...run, storage: store.readJournal("run-1") };
  return { view: await readWorkflowRun(read, { context: BACKGROUND_CONTEXT }), carry: await workflowCarry(read, outcome, { context: BACKGROUND_CONTEXT }) };
}

for (const [kind, sum] of [
  ["decision", { node: "judge", label: "sum", state: { answers: "{fuond}" }, out: "Answer", as: "total" }],
  ["call", { node: "call", label: "sum", via: "tool", tool: "sum_tool", args: { answers: "{fuond}" }, out: "Any", as: "total", deadline_s: 60 }],
]) {
  test(`a ${kind} step past a map that reads a path no node wrote: the run's error names it, and its graph draws it failed`, async (t) => {
    const { view, carry } = await failedRun(t, pastMap(sum));
    assert.deepEqual(carry, { state: "failed", summary: `each, ask; failed at sum: ${MISSING}` }, "never 'each, ask: ...', the map that worked");
    assert.deepEqual([view.status["/root/steps/1"], view.status["/root"], view.status["/root/steps/0"]], ["failed", "failed", "done"], JSON.stringify(view.status));
  });
}
