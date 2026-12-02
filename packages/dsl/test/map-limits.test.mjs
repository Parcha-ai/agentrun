// Each map item runs on its own copy of the workflow's state, the list it maps over included, so a map's copies cost its
// items times its state: ten thousand small items held a 2 GB heap and ran out. A map takes at most MAP_LIMITS.items
// items and copies at most MAP_LIMITS.copiedChars characters of state for them; past either it fails before any item
// runs, saying which limit and how to raise it (WorkflowDeps.mapLimits). A map under both runs as it did.
import test from "node:test";
import assert from "node:assert/strict";
import { dryRunWorkflow, MAP_LIMITS, runWorkflow, WorkflowStateError } from "../dist/index.js";

const flow = {
  v: 2,
  name: "fan-out",
  schemas: {
    In: { type: "object", properties: { xs: { type: "array", items: { type: "string" } }, notes: { type: "string" } }, required: ["xs"] },
    One: { type: "object", properties: { y: { type: "string" } }, required: ["y"] },
    Out: { type: "array" },
  },
  input: { schemaId: "In" },
  output: { schemaId: "Out", path: "ys" },
  // A chain body: each item's result is its whole final state, a copy of the workflow's.
  root: { node: "chain", steps: [{ node: "map", label: "each", itemsPath: "xs", as: "ys", body: { node: "chain", steps: [{ node: "extract", label: "one", instructions: "Read {{item}}.", out: "One", as: "y" }] } }] },
};
const items = (n) => Array.from({ length: n }, (_, i) => `item-${i}`);
let asked = 0;
const runNode = async () => { asked++; return { y: "z" }; };

test("the limits are named and exported", () => {
  assert.deepEqual(MAP_LIMITS, { items: 10_000, copiedChars: 256 * 2 ** 20 });
});

test("a map over more items than it takes fails before any item runs, saying so", async () => {
  asked = 0;
  const start = performance.now();
  await assert.rejects(runWorkflow(flow, { xs: items(200_000) }, { runNode }), (error) => {
    assert.ok(error instanceof WorkflowStateError, String(error));
    assert.equal(error.reason, "map_too_large");
    assert.match(error.message, /map node "each": xs holds 200000 items, more than the 10000 a map takes/);
    return true;
  });
  assert.equal(asked, 0);
  assert.ok(performance.now() - start < 2_000);
});

test("a map whose copies of a large state would pass the copy limit fails before any item runs", async () => {
  asked = 0;
  // 2,000 items (under the item limit) over a state holding a 1 MB string: 2 GB of copies.
  await assert.rejects(runWorkflow(flow, { xs: items(2_000), notes: "n".repeat(2 ** 20) }, { runNode }), (error) => {
    assert.equal(error.reason, "map_too_large");
    assert.match(error.message, /each of its 2000 items runs on a copy of the state, more than the 268435456 characters a map may copy/);
    return true;
  });
  assert.equal(asked, 0);
});

test("a map under both limits runs as before, and a host may raise or lower them", async () => {
  asked = 0;
  const done = await runWorkflow(flow, { xs: items(50) }, { runNode });
  assert.equal(done.status, "complete");
  assert.equal(done.output.length, 50);
  assert.equal(asked, 50);
  await assert.rejects(runWorkflow(flow, { xs: items(6) }, { runNode, mapLimits: { items: 5 } }), /more than the 5 a map takes/);
  await assert.rejects(runWorkflow(flow, { xs: items(6), notes: "n".repeat(1_000) }, { runNode, mapLimits: { copiedChars: 5_000 } }), /more than the 5000 characters a map may copy/);
  assert.equal((await runWorkflow(flow, { xs: items(12) }, { runNode, mapLimits: { items: 12 } })).status, "complete");
});

test("a dry run over a huge example list fails at the map, never past the host's memory", async () => {
  const result = await dryRunWorkflow(flow, { input: { xs: items(200_000) } });
  assert.equal(result.status, "failed");
  assert.match(result.problems.join("\n"), /more than the 10000 a map takes/);
});
