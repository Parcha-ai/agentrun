// agy sends each of a turn's requests with room for at least 32,768 output tokens (its policy's outputShare), so a run
// whose model budget cannot pay for one such request would be refused at its first step. It is refused at its start
// instead, in plain words naming what it needs (cap-short.ts shareShortOf): its model budget is its cap less its time
// budget (limits.time_usd), which no model request spends. A harness with no output share is never refused so.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { scratch } from "./support.mjs";
import { storeOn } from "./store-helpers.mjs";

const [{ shareShortOf }, { startRun }, { DATA_ENV }] = await Promise.all([import("../dist/cap-short.js"), import("../dist/runs-over-store.js"), import("../dist/files.js")]);

const GATEWAY = "https://gateway.invalid";
const AGY = { model: "gemini-4-neon", instructions: "Answer." };
const envOf = async (t) => ({ [DATA_ENV]: join(await scratch(t), "agents"), AGENT_MODEL_BASE_URL: GATEWAY });

test("agy on Gemini 4 Neon: $0.50 for model requests cannot pay for one request at 32,768 output tokens; $1 can", async (t) => {
  const env = await envOf(t);
  const words = await shareShortOf(env, "agy", AGY, 0.5);
  assert.match(words ?? "", /^This run's budget for model requests \(\$0\.50\) cannot pay for one request on gemini-4-neon: each of agy's requests is sent with room for at least 32,768 output tokens, which costs up to \$0\.55 there\. Give the run at least \$0\.55 for model requests\.$/);
  assert.equal(await shareShortOf(env, "agy", AGY, 1), undefined);
});

const revisionOf = () => ({ id: "r1", agentId: "a1", kind: "agentic", body: { instructions: "Answer.", harness: "agy", model: "gemini-4-neon", tools: [], skills: {} }, createdAt: 0 });
const entryOf = () => ({ agent: { id: "a1", name: "Agent one", description: null, currentRevision: "r1", createdAt: 0, archivedAt: null }, revision: revisionOf(), version: 1, revisions: 1, sizes: new Map() });
const startDeps = (env, asked) => ({
  runBodyIssues: () => [],
  pinnedOf: async () => ({ revision: revisionOf(), version: 1 }),
  inputIssuesOf: async () => [],
  explainRun: async (issues) => issues,
  told: (error) => error,
  runnable: async () => {},
  shareShort: async (revision, modelUsd) => (asked.push(modelUsd), shareShortOf(env, revision.body.harness, revision.body, modelUsd)),
  readyFiles: async () => [],
  fallbackPlace: () => ({ mode: "runner" }),
  workflowTitle: (name) => `Workflow of ${name}`,
  serverSecrets: () => [],
  toolSettings: () => ({}),
  planeEnv: () => ({}),
  modelOf: () => ({ provider: "google", modelId: "gemini-4-neon" }),
});

async function storeWithAgy(t) {
  const { store } = await storeOn(t, { clock: { now: Date.now() } });
  await store.agents.create({ id: "a1", name: "Agent one" }, { id: "r1", kind: "agentic", body: revisionOf().body });
  return store;
}

test("a run of agy whose cap cannot pay for one request is refused at its start, at max_cost_usd, and nothing starts", async (t) => {
  const env = await envOf(t);
  const store = await storeWithAgy(t);
  const asked = [];
  await assert.rejects(startRun(store, startDeps(env, asked), entryOf(), { input: { content: "hi" }, max_cost_usd: 0.5 }), (error) => {
    assert.equal(error.code, "input_invalid", error.message);
    assert.ok(JSON.stringify(error.details ?? error).includes("max_cost_usd"), JSON.stringify(error.details));
    assert.ok(JSON.stringify(error.details ?? error).includes("cannot pay for one request on gemini-4-neon"), JSON.stringify(error.details));
    return true;
  });
  assert.deepEqual(asked, [0.5]);
  assert.equal((await store.runs.list({})).length, 0, "no run is made");
});

test("a run whose limits keep most of its cap for computer time is sized and refused on what its model key holds", async (t) => {
  const env = await envOf(t);
  const store = await storeWithAgy(t);
  const asked = [];
  // $2.50 in all, $2 of it for time: its model requests have $0.50, too little for one.
  await assert.rejects(startRun(store, startDeps(env, asked), entryOf(), { input: { content: "hi" }, limits: { time_usd: 2, other_usd: 0.5, allowances: [] } }), (error) => {
    assert.equal(error.code, "input_invalid", error.message);
    assert.ok(JSON.stringify(error.details ?? error).includes("\"limits\""), JSON.stringify(error.details));
    return true;
  });
  assert.deepEqual(asked, [0.5]);
});

test("a run of agy whose cap pays for one request starts", async (t) => {
  const env = await envOf(t);
  const store = await storeWithAgy(t);
  const asked = [];
  const run = await startRun(store, startDeps(env, asked), entryOf(), { input: { content: "hi" }, max_cost_usd: 1 });
  assert.ok(run.id, JSON.stringify(run));
  assert.deepEqual(asked, [1]);
  assert.equal((await store.runs.list({})).length, 1);
});
