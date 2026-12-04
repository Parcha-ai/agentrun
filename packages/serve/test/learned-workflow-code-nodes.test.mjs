// A learned workflow never runs a `code` node: its draft check (draftProblems, executable_node) refuses one before any
// node runs, and the interpreter is handed a runCode that refuses each code node it reaches, so a code node that got past
// the draft check would still fail at its step, its code never compiled or called (with runCode present, the DSL's own
// validation runs with executeCode false). Each shape is one a code node can sit in: alone, in a nested workflow, a map's
// body, a parallel branch, a loop's body.
import assert from "node:assert/strict";
import { test } from "node:test";

const { runLearned } = await import("../dist/learned-workflow.js");

/** Where a code node counts its own calls: a global its source reaches, so a call from anywhere in this process (the
 *  step, or a validation probe) is seen. */
const CALLS = "__agentrunLearnedCodeCalls";
const counted = (ret) => `(s) => { Math.${CALLS} = (Math.${CALLS} || 0) + 1; return ${ret}; }`;
/** One that counts when its factory is evaluated (compileTransform), before the function it gives is called. */
const atFactory = (ret) => `(Math.${CALLS} = (Math.${CALLS} || 0) + 1, (s) => (${ret}))`;
const OUT = { type: "object", required: ["n"], properties: { n: { type: "integer" } } };
const flowOf = (root) => ({ v: 2, name: "tally", schemas: { In: { type: "object", additionalProperties: true }, Out: OUT }, input: { schemaId: "In" }, output: { schemaId: "Out", path: "result" }, root });

const SHAPES = {
  plain: flowOf({ node: "code", label: "count", code: atFactory("{ result: { n: 1 } }") }),
  "nested workflow": flowOf({ node: "workflow", label: "sub", input: {}, out: "Out", as: "result", workflow: { ...flowOf({ node: "code", label: "inner", code: counted("{ result: { n: 1 } }") }), name: "inner" } }),
  "map body": flowOf({ node: "chain", steps: [
    { node: "map", label: "each", itemsPath: "items", as: "counted", body: { node: "code", label: "per-item", as: "v", code: counted("1") } },
    { node: "code", label: "total", code: counted("{ result: { n: 1 } }") },
  ] }),
  "parallel branch": flowOf({ node: "chain", steps: [{ node: "parallel", label: "both", branches: [{ node: "code", label: "a", as: "a", code: counted("1") }, { node: "code", label: "b", as: "result", code: counted("{ n: 1 }") }] }] }),
  "loop body": flowOf({ node: "loop", label: "spin", maxIters: 2, until: { predicate: "field_equals", path: "result.n", value: 1 }, body: { node: "code", label: "l", code: counted("{ result: { n: 1 } }") } }),
};

const run = (flow) => ({ workflows: [flow], granted: [], env: {}, work: "/nonexistent", models: { getModel: () => undefined, getModels: () => [] }, modelOf: () => undefined, policy: () => "allow", denyFrom: () => "default" });

for (const [name, workflow] of Object.entries(SHAPES)) {
  test(`a learned workflow with a code node (${name}) never runs its code`, async (t) => {
    delete Math[CALLS];
    t.after(() => { delete Math[CALLS]; });
    const flow = { name: "tally", description: "Counts", workflow: JSON.stringify(workflow) };
    const out = await runLearned(run(flow), flow, { items: [1, 2] });
    assert.equal(Math[CALLS], undefined, `the code node's code ran ${Math[CALLS]} time(s): ${out.text}`);
    assert.equal(out.isError, true, out.text);
    assert.notEqual(out.ended, "complete", out.text);
    assert.match(out.text, /code node/, out.text);
  });
}
