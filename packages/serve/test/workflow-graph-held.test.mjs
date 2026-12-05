// The graph of a workflow run that stands still without having ended, its claim let go: paused by a person and parked, or
// parked at its spend cap waiting for a raise. It reads what the run did before it stopped (its nodes, items and decisions) and the
// run's own status, and reads the same again while it stands.
import assert from "node:assert/strict";
import { join } from "node:path";
import { readFile, rm, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { CANARY as PARALLEL_CANARY } from "./fixtures/faux-parallel.mjs";
import { flowAgent, follow, scratch, serve, withEnv } from "./support.mjs";

/** A fake's key: a stand-in it never checks, held in a name so no key literal sits beside a key variable. */
const STAND_IN = "faux-test-placeholder";
const FAUX_DECISIONS = new URL("../scripts/dwf-smoke/faux-decisions.mjs", import.meta.url).pathname;
const FAUX_PARALLEL = new URL("./fixtures/faux-parallel.mjs", import.meta.url).pathname;
const KEYS = ["TYPESAFE_API_KEY", "OPENROUTER_API_KEY", "PARALLEL_API_KEY", "AGENTRUN_FAUX_SYSTEM_ONE_CALLS", "AGENTRUN_FAUX_SYSTEM_ONE_DELAY_MS", "AGENTRUN_TEST_FAUX_PARALLEL_CALLS"];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Each item judged one at a time, then a code step. */
const judged = (provider) => ({
  v: 2, name: "judged",
  schemas: {
    In: { type: "object", required: ["items"], properties: { items: { type: "array", items: { type: "string" } } } },
    Verdict: { type: "object", additionalProperties: false, required: ["valid"], properties: { valid: { type: "boolean", description: "Does `text` name a document?" } } },
    Out: { type: "object", required: ["count"], properties: { count: { type: "integer" } } },
  },
  input: { schemaId: "In" },
  output: { schemaId: "Out", path: "result" },
  root: { node: "chain", steps: [
    { node: "map", label: "each", itemsPath: "items", as: "verdicts", resultPath: "verdict", maxConcurrency: 1,
      body: { node: "judge", label: "check", ...(provider ? { provider } : {}), state: { text: "{item}" }, out: "Verdict", as: "verdict" } },
    { node: "code", label: "result", code: "(s) => ({ result: { count: s.verdicts.length } })" },
  ] },
});

/** Once run `id`'s claim is let go (its row names no runner), as a run's is when it parks. */
async function released(store, id) {
  for (const end = Date.now() + 30_000; ; ) {
    const row = await store.runs.get(id);
    if (row?.runner === null) return;
    assert.ok(Date.now() < end, `the run's claim is let go within 30 s: ${JSON.stringify(row)}`);
    await sleep(100);
  }
}

/** What the graph says of a run standing still: the run, each node's status, the map's items, and each decision. */
const pinned = (graph) => ({
  run: { status: graph.run.status, paused: graph.run.paused, ended: graph.run.endedAt !== null },
  nodes: Object.fromEntries(Object.entries(graph.nodes).map(([path, node]) => [path, node.status])),
  items: graph.nodes["/root/steps/0"].items.map((item) => item.status),
  decisions: graph.decisions.map((d) => ({ node: d.node, executionPath: d.executionPath, status: d.status })),
  totals: { decisions: graph.totals.decisions, effects: graph.totals.effects },
});

test("a paused workflow run's graph, parked: paused, the decision answered before the pause and no other, the item it paused in begun and the rest pending", async (t) => {
  const dir = await scratch(t);
  const hold = join(dir, "hold");
  await writeFile(hold, "");
  t.after(() => rm(hold, { force: true }));
  // Each decision answers after the faux's own latency (1.5 s), time for the runner to hand the pause to the run's task
  // before item 0's decision, let go, answers.
  withEnv(t, { TYPESAFE_API_KEY: STAND_IN, AGENTRUN_SMOKE_DECISION_HOLD: hold }, KEYS.filter((key) => key !== "TYPESAFE_API_KEY"));
  const { api, store } = await serve(t, { fauxJev: FAUX_DECISIONS });
  assert.equal((await api("POST", "/agents", flowAgent("judged", judged()))).status, 201);
  const id = (await api("POST", "/agents/judged/runs", { input: { items: ["FAUX_HOLD FAUX_YES doc first", "FAUX_YES doc second", "FAUX_YES doc third"] } })).body.run_id;
  // Item 0's decision in flight, held; the pause waits for it, and the run parks before item 1's is asked.
  for (const end = Date.now() + 60_000; ; ) {
    if ((await api("GET", `/runs/${id}/timeline`)).body.in_flight?.length === 1) break;
    assert.ok(Date.now() < end, "item 0's decision is in flight within a minute");
    await sleep(100);
  }
  assert.equal((await api("POST", `/runs/${id}/pause`)).status, 200);
  await rm(hold);
  await follow(api, id, ["paused"], { deadlineMs: 120_000 });
  await released(store, id);
  const graph = (await api("GET", `/runs/${id}/graph`)).body;
  // The pause is taken at the run's next step, item 1's decision, before it is asked. Item 1 has begun, so it reads
  // working (the DSL's nodeStatus over the pin the runner saved) while nothing of it is in flight; the run reads paused.
  const expected = {
    run: { status: "paused", paused: true, ended: false },
    nodes: { "/root": "working", "/root/steps/0": "working", "/root/steps/0/body": "working", "/root/steps/1": "pending" },
    items: ["done", "working", "pending"],
    decisions: [{ node: "/root/steps/0/body", executionPath: "/root/steps/0/items/0/body", status: "answered" }],
    totals: { decisions: 1, effects: 0 },
  };
  assert.deepEqual(pinned(graph), expected, JSON.stringify(pinned(graph)));
  // Standing still, it reads the same.
  await sleep(1000);
  assert.deepEqual(pinned((await api("GET", `/runs/${id}/graph`)).body), expected);
});

test("a workflow run parked at its spend cap, its graph: waiting for a raise, the decision the cap had room for answered, the next one not asked", async (t) => {
  const calls = join(await scratch(t), "parallel-calls.jsonl");
  withEnv(t, { PARALLEL_API_KEY: PARALLEL_CANARY, AGENTRUN_TEST_FAUX_PARALLEL_CALLS: calls }, KEYS.filter((key) => key !== "PARALLEL_API_KEY" && key !== "AGENTRUN_TEST_FAUX_PARALLEL_CALLS"));
  const { api, store } = await serve(t, { fauxParallel: FAUX_PARALLEL });
  assert.equal((await api("POST", "/agents", flowAgent("capped", judged("parallel")))).status, 201);
  // Parallel's list price for one request is $0.001: a $0.0015 cap has room for the first and not the second.
  const started = await api("POST", "/agents/capped/runs", { input: { items: ["Certificate of Incorporation of Example Widgets, Inc.", "Bylaws of Example Widgets, Inc."] }, max_cost_usd: 0.0015 });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const id = started.body.run_id;
  await follow(api, id, ["input_required", "completed", "failed", "cancelled"], { deadlineMs: 60_000 });
  const run = (await api("GET", `/runs/${id}`)).body;
  assert.deepEqual([run.status, run.pending?.kind, run.pending?.node], ["input_required", "budget", "check"], JSON.stringify(run));
  const sent = (await readFile(calls, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line).path);
  assert.deepEqual(sent, ["/v1/decisions"], "the first decision was sent, the second not");
  await released(store, id);
  const graph = (await api("GET", `/runs/${id}/graph`)).body;
  // Item 1's decision waits for the raise where it stands, unsent. Item 1 has begun, so it reads working (the DSL's
  // nodeStatus over the pin the runner saved) while nothing of it is in flight; the run reads input_required, not paused.
  const expected = {
    run: { status: "input_required", paused: false, ended: false },
    nodes: { "/root": "working", "/root/steps/0": "working", "/root/steps/0/body": "working", "/root/steps/1": "pending" },
    items: ["done", "working"],
    decisions: [{ node: "/root/steps/0/body", executionPath: "/root/steps/0/items/0/body", status: "answered" }],
    totals: { decisions: 1, effects: 0 },
  };
  assert.deepEqual(pinned(graph), expected, JSON.stringify(pinned(graph)));
  await sleep(1000);
  assert.deepEqual(pinned((await api("GET", `/runs/${id}/graph`)).body), expected);
});
