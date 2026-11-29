// Two writers of one store starting runs (runs-over-store.ts startRun and startInline), each on a handle of its own: on
// SQLite two connections to one file, on Postgres (AGENTRUN_TEST_PG_URL, store-target.mjs) two pools on one schema. The
// store's one run per origin key and its primary key on the run id settle every race between them:
//   - the same origin key with the same fingerprint gets the first start's run (a replay), never a second;
//   - the same origin key with another fingerprint (another body under one Idempotency-Key) is 409 idempotency_mismatch,
//     never the first start's run handed to a request that asked for something else;
//   - a run id already taken, under another origin key or none, is 409 run_exists.
// The checks come after the store refused the write, so the loser of a real race answers the same as a later start.
import assert from "node:assert/strict";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";

const { startInline, startRun } = await import("../dist/runs-over-store.js");
const { makeRevision } = await import("../dist/agents-store.js");
const { uuidv7 } = await import("../dist/ids.js");

const revisionOf = () => ({ id: "r1", agentId: "a1", kind: "agentic", body: { instructions: "Answer.", tools: [], skills: {} }, createdAt: 0 });
const entryOf = () => ({ agent: { id: "a1", name: "Agent one", description: null, currentRevision: "r1", createdAt: 0, archivedAt: null }, revision: revisionOf(), version: 1, revisions: 1, sizes: new Map() });

/** StartDeps whose leaf checks all pass; `runId`: the id the start makes its run under (StartDeps.newRunId). */
const startDeps = (runId) => ({
  ...(runId ? { newRunId: () => runId } : {}),
  runBodyIssues: () => [],
  pinnedOf: async () => ({ revision: revisionOf(), version: 1 }),
  inputIssuesOf: async () => [],
  explainRun: async (issues) => issues,
  told: (error) => error,
  runnable: async () => {},
  readyFiles: async () => [],
  fallbackPlace: () => ({ mode: "runner" }),
  workflowTitle: (name) => `Workflow of ${name}`,
  serverSecrets: () => [],
  toolSettings: () => ({}),
  planeEnv: () => ({}),
  modelOf: () => ({ provider: "anthropic", modelId: "claude" }),
});

/** Two handles on one store with agent a1 (revision r1): the server's, and a second writer's. */
async function twoWriters(t) {
  const first = await storeOn(t, { clock: { now: Date.now() } });
  await first.store.agents.create({ id: "a1", name: "Agent one" }, { id: "r1", kind: "agentic", body: { instructions: "Answer." } });
  const second = await storeOn(t, { clock: first.clock, file: first.file, role: "runner" });
  return [first.store, second.store];
}

const BODY = { input: { content: "hi" } };
const code = (expected) => (error) => (assert.equal(error?.code, expected, `${error?.code}: ${error?.message}`), true);

test("a second writer starting under an origin key the first used: the same fingerprint gets the first run, another is idempotency_mismatch", async (t) => {
  const [a, b] = await twoWriters(t);
  const first = await startRun(a, startDeps(), entryOf(), BODY, { origin: { key: "idk_one", fingerprint: "f1" } });
  const replay = await startRun(b, startDeps(), entryOf(), BODY, { origin: { key: "idk_one", fingerprint: "f1" } });
  assert.equal(replay.id, first.id, "the same key and body: the first start's run");
  await assert.rejects(startRun(b, startDeps(), entryOf(), { input: { content: "other" } }, { origin: { key: "idk_one", fingerprint: "f2" } }), code("idempotency_mismatch"));
  assert.deepEqual(await a.runOfOrigin("idk_one"), { runId: first.id, fingerprint: "f1" });
});

test("two writers racing one origin key with different bodies: one run is made, and the loser is idempotency_mismatch", async (t) => {
  const [a, b] = await twoWriters(t);
  const settled = await Promise.allSettled([
    startRun(a, startDeps(), entryOf(), BODY, { origin: { key: "idk_race", fingerprint: "f1" } }),
    startRun(b, startDeps(), entryOf(), { input: { content: "other" } }, { origin: { key: "idk_race", fingerprint: "f2" } }),
  ]);
  const won = settled.filter((one) => one.status === "fulfilled");
  const lost = settled.filter((one) => one.status === "rejected");
  assert.equal(won.length, 1, JSON.stringify(settled.map((one) => one.status)));
  assert.equal(lost[0].reason?.code, "idempotency_mismatch", String(lost[0].reason));
  assert.equal((await a.runOfOrigin("idk_race")).runId, won[0].value.id);
});

test("an inline start (startInline) under an origin key another writer used with another fingerprint is idempotency_mismatch; with the same, the first run", async (t) => {
  const [a, b] = await twoWriters(t);
  const inline = () => ({ external: { source: "host", kind: "expert", id: "x1", version: "1" }, name: "Inline", description: null, revision: makeRevision({ name: "Inline", instructions: "Answer.", skills: [], tools: [] }, {}, undefined) });
  const first = await startInline(a, startDeps(), inline(), BODY, { origin: { key: "idk_inline", fingerprint: "f1" } });
  const replay = await startInline(b, startDeps(), inline(), BODY, { origin: { key: "idk_inline", fingerprint: "f1" } });
  assert.equal(replay.id, first.id);
  await assert.rejects(startInline(b, startDeps(), inline(), { input: { content: "other" } }, { origin: { key: "idk_inline", fingerprint: "f2" } }), code("idempotency_mismatch"));
});

test("a run id another writer's start already took is run_exists, under another origin key or none; the same key and fingerprint get that run", async (t) => {
  const [a, b] = await twoWriters(t);
  const id = uuidv7();
  const first = await startRun(a, startDeps(id), entryOf(), BODY, { origin: { key: "idk_first", fingerprint: "f1" } });
  assert.equal(first.id, id);
  await assert.rejects(startRun(b, startDeps(id), entryOf(), BODY, { origin: { key: "idk_second", fingerprint: "f1" } }), code("run_exists"));
  await assert.rejects(startRun(b, startDeps(id), entryOf(), BODY), code("run_exists"));
  assert.equal((await startRun(b, startDeps(id), entryOf(), BODY, { origin: { key: "idk_first", fingerprint: "f1" } })).id, id);
  assert.equal(await b.runOfOrigin("idk_second"), undefined, "the refused start wrote no origin");
});

test("two writers racing one run id under different keys: one run is made, and the loser is run_exists", async (t) => {
  const [a, b] = await twoWriters(t);
  const id = uuidv7();
  const settled = await Promise.allSettled([
    startRun(a, startDeps(id), entryOf(), BODY, { origin: { key: "idk_a", fingerprint: "f1" } }),
    startRun(b, startDeps(id), entryOf(), BODY, { origin: { key: "idk_b", fingerprint: "f1" } }),
  ]);
  assert.deepEqual(settled.map((one) => one.status).sort(), ["fulfilled", "rejected"]);
  assert.equal(settled.find((one) => one.status === "rejected").reason?.code, "run_exists");
});
