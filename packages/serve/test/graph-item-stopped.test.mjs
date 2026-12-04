// A run graph's map items when the map failed: only the item that failed reads failed. An item the failure cut off
// mid-flight reads stopped, and so does its call, which the node log ends `stopped` (runner/workflow-spec.ts runEffectOf,
// runner/code-wasm.ts). A call that ran past its own deadline still failed, and so did its item.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { DecisionProviderError, inspectWorkflow } from "@parcha/agentrun-dsl";
import { createWorkflowExtension } from "../dist/workflow/task.js";
import { startWorkflowRevision } from "../dist/workflow-run.js";
import { storeOn } from "./store-helpers.mjs";
import { FAUX, flowAgent, follow, scratch, serve } from "./support.mjs";

const { runGraph } = await import("../dist/graph-view.js");
const { runModels, FAUX_ENV } = await import("../dist/model.js");

/** A map over `prompts`, two at a time, each item one llm call on the faux model (fixtures/faux-model.mjs), which answers
 *  each prompt as it says. */
const askEach = (deadline) => ({
  v: 2, name: "ask-each",
  schemas: {
    In: { type: "object", required: ["prompts"], properties: { prompts: { type: "array", items: { type: "string" } } } },
    Llm: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
    Any: {},
  },
  input: { schemaId: "In" },
  output: { schemaId: "Any", path: "answers" },
  root: { node: "map", label: "each", itemsPath: "prompts", as: "answers", maxConcurrency: 2,
    body: { node: "call", label: "ask", via: "tool", tool: "llm", args: { prompt: "{item}" }, out: "Llm", as: "answer", deadline_s: deadline } },
});

/** A served run of askEach over `prompts`, ended, and its graph. */
const askedRun = (t, prompts, deadline = 60) => servedRun(t, askEach(deadline), { prompts });

/** A served run of `workflow` on `input`, ended, and its graph. */
async function servedRun(t, workflow, input) {
  const { api } = await serve(t);
  assert.equal((await api("POST", "/agents", flowAgent(workflow.name, workflow, { tools: ["llm"] }))).status, 201);
  const started = await api("POST", `/agents/${workflow.name}/runs`, { input });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const id = started.body.run_id;
  await follow(api, id, ["completed", "failed", "stopped"], { deadlineMs: 60_000 });
  const run = (await api("GET", `/runs/${id}`)).body;
  // A call the run gave up waiting for logs its end as it unwinds, which can land just after the run's end: the graph
  // is read again until every call has its end, for at most 10 s.
  let graph;
  for (const end = Date.now() + 10_000; ; await new Promise((resolve) => setTimeout(resolve, 100))) {
    graph = (await api("GET", `/runs/${id}/graph`)).body;
    if (graph.effects.every((e) => e.endedAt !== null) || Date.now() > end) break;
  }
  return { run, graph };
}

const callsOf = (graph) => graph.effects.map((e) => ({ item: e.item, status: e.status, ended: e.endedAt !== null })).sort((a, b) => a.item - b.item);

test("a map whose item 0's call failed on its own while item 1's call was in flight: item 0 reads failed, item 1 and its call stopped", async (t) => {
  const dir = await scratch(t);
  const started = join(dir, "started");
  // Item 1's call marks the file as it starts and answers only after a minute; item 0's fails once the file is there, so
  // item 1's call is in flight when item 0 fails the map.
  const { run, graph } = await askedRun(t, [`Fail once ${started} exists.`, `Take your time, and mark ${started} as you start.`]);
  assert.equal(run.status, "failed", JSON.stringify(run));
  assert.equal(graph.nodes["/root"].status, "failed");
  assert.deepEqual(graph.nodes["/root"].items.map((item) => item.status), ["failed", "stopped"], JSON.stringify(graph.nodes["/root"].items));
  assert.deepEqual(callsOf(graph), [{ item: 0, status: "failed", ended: true }, { item: 1, status: "stopped", ended: true }], JSON.stringify(graph.effects));
  assert.match(graph.effects.find((e) => e.item === 0).error, /the provider refused the request/);
});

test("a call that ran past its own deadline failed: it and its item read failed, never stopped", async (t) => {
  const { run, graph } = await askedRun(t, ["Take your time."], 1);
  assert.equal(run.status, "failed", JSON.stringify(run));
  assert.deepEqual(graph.nodes["/root"].items.map((item) => item.status), ["failed"], JSON.stringify({ items: graph.nodes["/root"].items, effects: graph.effects.map((e) => [e.status, e.endedAt, e.error]) }));
  assert.deepEqual(callsOf(graph), [{ item: 0, status: "failed", ended: true }], JSON.stringify(graph.effects));
});

/** A map over `docs`, two at a time, each item a nested map that collects its failures (one llm call per prompt in
 *  `inner`), then one llm call on `then`. */
const innerThenAsk = {
  v: 2, name: "inner-then-ask",
  schemas: {
    In: { type: "object", required: ["docs"], properties: { docs: { type: "array", items: { type: "object", required: ["inner", "then"], properties: { inner: { type: "array", items: { type: "string" } }, then: { type: "string" } } } } } },
    Llm: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
    Any: {},
  },
  input: { schemaId: "In" },
  output: { schemaId: "Any", path: "results" },
  root: { node: "map", label: "each", itemsPath: "docs", as: "results", maxConcurrency: 2,
    body: { node: "chain", steps: [
      { node: "map", label: "inner", itemsPath: "item.inner", as: "inner_answers", onItemFailure: "collect", failedAs: "inner_failed",
        body: { node: "call", label: "ask inner", via: "tool", tool: "llm", args: { prompt: "{item}" }, out: "Llm", as: "answer", deadline_s: 60 } },
      { node: "call", label: "ask then", via: "tool", tool: "llm", args: { prompt: "{item.then}" }, out: "Llm", as: "answer", deadline_s: 60 },
    ] } },
};

test("an item whose nested map collected a failed call, then cut by a sibling's failure: it reads stopped, the sibling failed", async (t) => {
  const dir = await scratch(t);
  const now = join(dir, "now");
  const started = join(dir, "started");
  await writeFile(now, "");
  // Item 0's nested call fails at once and its map collects it; its next call marks `started` and waits. Item 1's call
  // fails once `started` is there, which fails the map and cuts item 0's call.
  const { run, graph } = await servedRun(t, innerThenAsk, { docs: [
    { inner: [`Fail once ${now} exists.`], then: `Take your time, and mark ${started} as you start.` },
    { inner: [], then: `Fail once ${started} exists.` },
  ] });
  assert.equal(run.status, "failed", JSON.stringify(run));
  const ends = graph.effects.map((e) => [e.executionPath, e.status]);
  assert.deepEqual(graph.nodes["/root"].items.map((item) => item.status), ["stopped", "failed"], JSON.stringify({ items: graph.nodes["/root"].items, ends }));
  assert.deepEqual(ends.map(([, status]) => status).sort(), ["failed", "failed", "stopped"], JSON.stringify(ends));
});

/** A map over `docs`, two at a time: pages (a call), then check (a decision) on what pages read. */
const pagesThenCheck = {
  v: 2, name: "pages-then-check",
  schemas: {
    In: { type: "object", required: ["docs"], properties: { docs: { type: "array", items: { type: "string" } } } },
    Any: {},
    Check: { type: "object", required: ["legit"], properties: { legit: { type: "boolean", description: "Is it a legitimate filing?" } } },
  },
  input: { schemaId: "In" },
  output: { schemaId: "Any", path: "results" },
  root: { node: "map", label: "each", itemsPath: "docs", as: "results", maxConcurrency: 2,
    body: { node: "chain", steps: [
      { node: "call", label: "pages", via: "tool", tool: "pages_tool", args: { doc: "{item}" }, out: "Any", as: "pages", deadline_s: 60 },
      { node: "judge", label: "check", state: { text: "{pages}" }, out: "Check", as: "check" },
    ] } },
};

/**
 * The graph of a failed run of pagesThenCheck over `docs` on a claimed run's journal (the DSL's durable runner, no server;
 * its calls log no node lines, so only the pin marks an item). pages answers at once for `a`, and for any other doc waits
 * until the run cuts it, but for `fails`, which throws once every other item has started pages (or, with `checkWaits`,
 * once a's check is in flight). check is refused with a 401 once every item has started pages, or with `checkWaits`
 * waits until the run cuts it.
 */
async function failedGraph(t, { docs, fails, checkWaits = false }) {
  const { store } = await storeOn(t);
  const workflow = pagesThenCheck;
  await store.agents.create({ id: "agent-1", name: "agent-1" }, { id: "rev-1", kind: "workflow", body: { workflow } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  let started = 0, checking = false;
  const until = async (ready) => { while (!ready()) await new Promise((resolve) => setTimeout(resolve, 5)); };
  const cut = (signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  const workflows = createWorkflowExtension({
    run: () => ({ adapters: {
      runEffect: async ({ input, signal }) => {
        started += 1;
        if (input.doc === "a") return { text: "page of a" };
        if (input.doc !== fails) return cut(signal);
        await until(() => (checkWaits ? checking : started === docs.length));
        throw new Error(`pages_tool failed: ${fails} is not a PDF`);
      },
      runJudge: async ({ signal }) => {
        checking = true;
        if (checkWaits) return cut(signal);
        await until(() => started === docs.length);
        throw new DecisionProviderError("auth", "the decision provider refused the key (401)", { status: 401, attempts: 1 });
      },
    }, durableNodes: true }),
  });
  const registry = createRegistry();
  registry.install(workflows.extension);
  const { models } = await runModels({ [FAUX_ENV]: FAUX }, undefined, ["default"]);
  const harness = await Harness.open(store.journal(claim), { models, registry, onReport: () => {} }, BACKGROUND_CONTEXT);
  t.after(() => harness.close(BACKGROUND_CONTEXT));
  const revision = { id: "rev-1", kind: "workflow", body: { workflow } };
  const outcome = await startWorkflowRevision({ harness, workflows, context: BACKGROUND_CONTEXT, run: { runId: "run-1", agentId: "agent-1", revision }, input: { docs }, tools: inspectWorkflow(workflow).requires.tools });
  assert.notEqual(outcome.status, "complete", JSON.stringify(outcome));
  const now = new Date().toISOString();
  const graph = await runGraph({ run: { id: "run-1", agent: "agent-1", revision: "rev-1", status: "failed", paused: false, startedAt: now, endedAt: now },
    ended: true, workflow, root: "", input: { docs }, modelCost: undefined, llmRead: 0, store, context: BACKGROUND_CONTEXT });
  assert.equal(graph.nodes["/root"].status, "failed");
  return graph.nodes["/root"].items.map((item) => item.status);
}

test("a map whose item 0's check got a 401 while item 1's pages was in flight: item 0 reads failed, item 1 stopped", async (t) => {
  assert.deepEqual(await failedGraph(t, { docs: ["a", "b"] }), ["failed", "stopped"]);
});

test("a failure that leaves no mark: the one item left unfinished reads failed; with two, neither does", async (t) => {
  assert.deepEqual(await failedGraph(t, { docs: ["x"], fails: "x" }), ["failed"]);
  assert.deepEqual(await failedGraph(t, { docs: ["x", "b"], fails: "x" }), ["stopped", "stopped"], "the journal can't say which failed");
});

test("a failure that leaves no mark while another item's decision was in flight: the item with the decision the run cut reads stopped, and the other failed", async (t) => {
  assert.deepEqual(await failedGraph(t, { docs: ["a", "x"], fails: "x", checkWaits: true }), ["stopped", "failed"]);
});

test("a code node cut mid-run ends stopped on the node log; one whose code throws ends failed", async () => {
  const { codeRunner } = await import("../dist/runner/code-wasm.js");
  const lines = [];
  const run = codeRunner({ seed: "run-1", log: (line) => lines.push(line) });
  const ctx = { label: "n", executionPath: "/root/items/1/body" };
  const controller = new AbortController();
  const ran = run({ node: "code", label: "n", code: "() => { for (;;) {} }" }, {}, { ...ctx, signal: controller.signal });
  setTimeout(() => controller.abort(new Error("item 0 failed")), 100);
  await assert.rejects(ran, /item 0 failed/);
  await assert.rejects(run({ node: "code", label: "n", code: "() => { throw new Error('no such field') }" }, {}, ctx), /no such field/);
  assert.deepEqual(lines.filter((line) => line.t === "effect.end").map((line) => [line.status, line.error]), [["stopped", "stopped"], ["failed", "no such field"]]);
});
