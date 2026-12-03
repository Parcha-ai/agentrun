// A compile draft and its example come from a run, and the runner checking them holds other runs: the check must never
// hold the runner's thread or heap. A draft whose schema pattern backtracks exponentially is refused by validation before
// its example is tested against it (the DSL's pattern screen). The dry run itself runs in a worker thread of its own
// (learn/dry-run-apart.ts), terminated past its deadline or heap, so a draft that slips every static bound (a polynomial
// pattern, a map that fits the DSL's limits but not the heap) fails its dry run, saying why, while the runner's thread
// keeps answering. A draft that fits passes as it did.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DRY_RUN_FAILED } from "../dist/learn/workflow-draft.js";
import { DRY_RUN_WORKER, draftDryRunApart } from "../dist/learn/dry-run-apart.js";
import { seedOf } from "../dist/learning.js";
import { openSqliteStore } from "../dist/store/index.js";
import { checkDraftOf } from "../dist/runner/learning-end.js";

const AGENT = "agent-1";
const schemas = (pattern) => ({
  Question: { type: "object", properties: { question: { type: "string", ...(pattern ? { pattern } : {}) }, xs: { type: "array", items: { type: "string" } } }, required: ["question"] },
  Answer: { type: "object", properties: { answer: { type: "number" } }, required: ["answer"] },
  Many: { type: "array" },
});
const draft = (name, pattern) => ({ v: 2, name, schemas: schemas(pattern), input: { schemaId: "Question" }, output: { schemaId: "Answer", path: "answer" }, root: { node: "chain", steps: [{ node: "extract", label: "answer", instructions: "Answer the question.", out: "Answer", as: "answer" }] } });
/** A draft that maps over its input's `xs`, each item's result its whole state (a chain body). */
const mapping = (name) => ({
  v: 2, name, schemas: schemas(), input: { schemaId: "Question" }, output: { schemaId: "Many", path: "ys" },
  root: { node: "chain", steps: [{ node: "map", label: "each", itemsPath: "xs", as: "ys", body: { node: "chain", steps: [{ node: "extract", label: "one", instructions: "Read {{item}}.", out: "Answer", as: "y" }] } }] },
});
const block = (flow, example) => `---\ndescription: Answers a question as a number; use when asked for the answer\n${example === undefined ? "" : `example: ${example}\n`}---\n${JSON.stringify(flow)}\n`;

async function checked(t, flow, example) {
  const data = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "learn-draft-budget-"));
  const store = await openSqliteStore({ dataDir: data, role: "server" });
  t.after(async () => {
    await store.close();
    rmSync(data, { recursive: true, force: true });
  });
  const { sha } = await seedOf(data, store, AGENT);
  const deps = { store: { runs: { get: async () => undefined }, mcp: {}, learning: store.learning, settings: store.settings }, data };
  return checkDraftOf(deps, { runId: "run-1", agentId: AGENT, seed: sha, draft: { name: flow.name, text: block(flow, example) }, refuse: [] });
}

/** `fn`'s result, and the longest the thread went without a timer tick while it ran (ms). */
async function heldFor(fn) {
  let last = performance.now();
  let longest = 0;
  const tick = setInterval(() => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
  }, 5);
  try {
    const value = await fn();
    longest = Math.max(longest, performance.now() - last);
    return { value, longest };
  } finally {
    clearInterval(tick);
  }
}

test("a draft whose input pattern backtracks exponentially is refused before its example is tested, the thread free", async (t) => {
  // 28 a's and a "!": `^(a+)+$` takes seconds to refuse it, doubling with each a.
  const { value, longest } = await heldFor(() => checked(t, draft("hostile", "^(a+)+$"), JSON.stringify({ question: `${"a".repeat(28)}!` })));
  assert.ok(longest < 1_000, `the runner's thread was held ${Math.round(longest)} ms`);
  assert.equal(value.kept, undefined);
  assert.equal(value.errors.length, 1, JSON.stringify(value));
  assert.match(value.errors[0], /^workflows\/hostile\/workflow\.json: .*pattern .* is refused: .*exponential time/);
});

test("a dry run that runs past its deadline is terminated in its worker: it fails, the runner's thread free", async () => {
  // Seven \s* in a row pass the pattern screen (polynomial, not exponential), and on 200 spaces and a "!" take hours.
  const flow = draft("slow", "^\\s*\\s*\\s*\\s*\\s*\\s*\\s*x$");
  const start = performance.now();
  const { value, longest } = await heldFor(() => draftDryRunApart(JSON.stringify(flow), JSON.stringify({ question: `${" ".repeat(200)}!` }), undefined, { timeMs: 1_500, heapMb: 256 }));
  assert.ok(longest < 1_000, `the thread was held ${Math.round(longest)} ms`);
  assert.ok(performance.now() - start < 10_000);
  assert.deepEqual(value, { status: "failed", detail: `${DRY_RUN_FAILED}: it did not finish within 1500 ms` });
});

test("a dry run that grows past its heap fails in its worker, saying so", async () => {
  // 3,000 items fit the DSL's map limits; their copies take a few hundred MB, past this worker's 64.
  const example = JSON.stringify({ question: "q", xs: Array.from({ length: 3_000 }, (_, i) => `item-${i}`) });
  const { value, longest } = await heldFor(() => draftDryRunApart(JSON.stringify(mapping("wide")), example, undefined, { timeMs: 60_000, heapMb: 64 }));
  assert.ok(longest < 1_000, `the thread was held ${Math.round(longest)} ms`);
  assert.deepEqual(value, { status: "failed", detail: `${DRY_RUN_FAILED}: it went past the 64 MiB of heap it may use` });
});

test("a draft mapping over a huge example list fails its dry run at the map's limit", async (t) => {
  const example = JSON.stringify({ question: "q", xs: Array.from({ length: 50_000 }, (_, i) => `item-${i}`) });
  const { value, longest } = await heldFor(() => checked(t, mapping("huge"), example));
  assert.ok(longest < 1_000, `the thread was held ${Math.round(longest)} ms`);
  assert.equal(value.errors.length, 1, JSON.stringify(value));
  assert.match(value.errors[0], new RegExp(`^workflows/huge/workflow\\.json: ${DRY_RUN_FAILED}.*more than the 10000 a map takes`));
});

test("a draft that fits passes its dry run in the worker and is kept, as it was on the thread", async (t) => {
  assert.deepEqual(DRY_RUN_WORKER, { timeMs: 30_000, heapMb: 512 });
  const result = await checked(t, draft("fine", "^[A-Za-z ?]+$"), JSON.stringify({ question: "What is six times seven?" }));
  assert.deepEqual(result.errors, [], JSON.stringify(result));
  assert.deepEqual(result.kept.files.map(({ path }) => path), ["workflows/fine/workflow.json", "workflows/fine/README.md"]);
  const mapped = await checked(t, mapping("each"), JSON.stringify({ question: "q", xs: ["a", "b", "c"] }));
  assert.deepEqual(mapped.errors, [], JSON.stringify(mapped));
  assert.ok(mapped.kept);
});

test("the worker answers what draftDryRun answers on the thread", async () => {
  const dsl = await import("@parcha/agentrun-dsl");
  const { draftDryRun } = await import("../dist/learn/workflow-draft.js");
  for (const [json, example] of [[JSON.stringify(draft("x")), JSON.stringify({ question: "q" })], ["{not json", undefined], [JSON.stringify(draft("x")), "[1]"], [JSON.stringify(draft("x", "^[0-9]+$")), JSON.stringify({ question: "q" })]]) {
    assert.deepEqual(await draftDryRunApart(json, example), await draftDryRun(dsl, json, example), json);
  }
});
