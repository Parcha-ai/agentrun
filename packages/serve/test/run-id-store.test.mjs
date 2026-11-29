// Two writers of one store starting runs (runs-over-store.ts startRun and startInline), each on a handle of its own: on
// SQLite two connections to one file, on Postgres (AGENTRUN_TEST_PG_URL, store-target.mjs) two pools on one schema. The
// store's one run per origin key and its primary key on the run id settle every race between them:
//   - the same origin key with the same fingerprint gets the first start's run (a replay), never a second;
//   - the same origin key with another fingerprint (another body under one Idempotency-Key) is 409 idempotency_mismatch,
//     never the first start's run handed to a request that asked for something else;
//   - a run id already taken, under another origin key or none, is 409 run_exists.
// The checks come after the store refused the write, so the loser of a real race answers the same as a later start.
// A caller's run id is reserved in the store before anything is prepared under it (runs-over-store.ts reserveRunId): a
// second start asking for the id while the first prepares is refused before it holds a file, so its undo never removes
// the first start's files (uploads.ts release removes a run's whole hold).
import assert from "node:assert/strict";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";

const { startInline, startRun } = await import("../dist/runs-over-store.js");
const { makeRevision } = await import("../dist/agents-store.js");
const { uuidv7 } = await import("../dist/ids.js");

const revisionOf = () => ({ id: "r1", agentId: "a1", kind: "agentic", body: { instructions: "Answer.", tools: [], skills: {} }, createdAt: 0 });
const entryOf = () => ({ agent: { id: "a1", name: "Agent one", description: null, currentRevision: "r1", createdAt: 0, archivedAt: null }, revision: revisionOf(), version: 1, revisions: 1, sizes: new Map() });

/** StartDeps whose leaf checks all pass; `runId`: the caller's id the start makes its run under (StartDeps.newRunId,
 *  callerRunId); `files`: StartDeps.files. */
const startDeps = (runId, files) => ({
  ...(runId ? { newRunId: () => runId, callerRunId: true } : {}),
  ...(files ? { files } : {}),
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

/** StartDeps.files as uploads.ts keeps them in Mode 1: `hold` adds a run's files to its hold, `release` removes the run's
 *  whole hold. `gate`: the first hold waits on it, so a test starts a second start while the first prepares. */
function heldFiles() {
  const held = new Map();
  const calls = [];
  let open;
  const gate = new Promise((resolve) => (open = resolve));
  let first = true;
  const files = {
    hold: async (runId, ids) => {
      calls.push(["hold", runId, ...ids]);
      if (first) { first = false; await gate; }
      held.set(runId, new Set([...(held.get(runId) ?? []), ...ids]));
    },
    release: async (runId) => {
      calls.push(["release", runId]);
      held.delete(runId);
    },
  };
  return { held, calls, files, open: () => open() };
}

const until = async (check) => { for (let i = 0; i < 1000 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 5)); assert.ok(check(), "the first start reached its hold"); };
const withFiles = (...ids) => ({ ...BODY, file_ids: ids });

test("a start asking for a run id another start holds files under is refused before it holds any, and the first start's files stay held", async (t) => {
  const [a, b] = await twoWriters(t);
  const id = uuidv7();
  const fake = heldFiles();
  t.after(() => fake.open());
  const first = startRun(a, startDeps(id, fake.files), entryOf(), withFiles("f1"), { origin: { key: "idk_first", fingerprint: "f1" } });
  await until(() => fake.calls.length > 0);
  await assert.rejects(startRun(b, startDeps(id, fake.files), entryOf(), withFiles("f2"), { origin: { key: "idk_other", fingerprint: "f2" } }), code("run_exists"));
  await assert.rejects(startRun(b, startDeps(id, fake.files), entryOf(), withFiles("f2")), code("run_exists"));
  fake.open();
  assert.equal((await first).id, id);
  assert.deepEqual(fake.calls, [["hold", id, "f1"]], "the refused starts held and released nothing");
  assert.deepEqual([...(fake.held.get(id) ?? [])], ["f1"], "the run keeps its files");
  await assert.rejects(startRun(b, startDeps(id, fake.files), entryOf(), withFiles("f2"), { origin: { key: "idk_other", fingerprint: "f2" } }), code("run_exists"));
  assert.deepEqual([...(fake.held.get(id) ?? [])], ["f1"], "a start after the run is made touches none of its files either");
  assert.equal(fake.calls.length, 1);
});

test("a retry of a start still preparing (its origin key and fingerprint) is idempotency_in_progress; the key with another body is idempotency_mismatch", async (t) => {
  const [a, b] = await twoWriters(t);
  const id = uuidv7();
  const fake = heldFiles();
  t.after(() => fake.open());
  const first = startRun(a, startDeps(id, fake.files), entryOf(), withFiles("f1"), { origin: { key: "idk_one", fingerprint: "f1" } });
  await until(() => fake.calls.length > 0);
  await assert.rejects(startRun(b, startDeps(id, fake.files), entryOf(), withFiles("f1"), { origin: { key: "idk_one", fingerprint: "f1" } }), code("idempotency_in_progress"));
  await assert.rejects(startRun(b, startDeps(id, fake.files), entryOf(), withFiles("f9"), { origin: { key: "idk_one", fingerprint: "f9" } }), code("idempotency_mismatch"));
  fake.open();
  assert.equal((await first).id, id);
  assert.equal((await startRun(b, startDeps(id, fake.files), entryOf(), withFiles("f1"), { origin: { key: "idk_one", fingerprint: "f1" } })).id, id, "once made, the retry is the replay");
  assert.deepEqual([...(fake.held.get(id) ?? [])], ["f1"]);
});

test("an inline start (startInline) asking for a run id another start holds is refused before it prepares", async (t) => {
  const [a, b] = await twoWriters(t);
  const id = uuidv7();
  const fake = heldFiles();
  t.after(() => fake.open());
  const inline = () => ({ external: { source: "host", kind: "expert", id: "x2", version: "1" }, name: "Inline", description: null, revision: makeRevision({ name: "Inline", instructions: "Answer.", skills: [], tools: [] }, {}, undefined) });
  const first = startInline(a, startDeps(id, fake.files), inline(), withFiles("f1"), { origin: { key: "idk_inline_a", fingerprint: "f1" } });
  await until(() => fake.calls.length > 0);
  await assert.rejects(startInline(b, startDeps(id, fake.files), inline(), withFiles("f2"), { origin: { key: "idk_inline_b", fingerprint: "f2" } }), code("run_exists"));
  fake.open();
  assert.equal((await first).id, id);
  assert.deepEqual(fake.calls, [["hold", id, "f1"]]);
});

test("a run id's reservation is let go once its run is made; one a start left behind is honored until it is stale, then taken over", async (t) => {
  const [a] = await twoWriters(t);
  const { RUN_ID_RESERVATION_STALE_MS } = await import("../dist/runs-over-store.js");
  const made = uuidv7();
  assert.equal((await startRun(a, startDeps(made), entryOf(), BODY)).id, made);
  assert.equal(await a.settings.get(`run.id_reserved.${made}`), undefined, "let go once the run is made");
  const fresh = uuidv7();
  await a.settings.put(`run.id_reserved.${fresh}`, { token: "another start", at: Date.now(), origin: null, fingerprint: null });
  await assert.rejects(startRun(a, startDeps(fresh), entryOf(), BODY), code("run_exists"));
  assert.equal(await a.runs.get(fresh), undefined, "nothing made");
  const stale = uuidv7();
  await a.settings.put(`run.id_reserved.${stale}`, { token: "a start that died", at: Date.now() - RUN_ID_RESERVATION_STALE_MS - 1000, origin: null, fingerprint: null });
  assert.equal((await startRun(a, startDeps(stale), entryOf(), BODY)).id, stale, "a stale reservation is taken over");
  assert.equal(await a.settings.get(`run.id_reserved.${stale}`), undefined);
});

test("a start that fails after reserving its run id, before any write of its run (its learning name), lets the id go: the next start makes the run", async (t) => {
  const [a] = await twoWriters(t);
  const id = uuidv7();
  // The store's settings refuse a run's learning name (agent-run-learning.ts noteRunLearning) and nothing else.
  const settings = Object.fromEntries(["get", "putIfAbsent", "replaceIf", "removeIf", "remove", "all"].map((name) => [name, a.settings[name].bind(a.settings)]));
  settings.put = async (key, value) => {
    if (key.startsWith("agent.run_learning.")) throw new Error("the settings write failed");
    return a.settings.put(key, value);
  };
  const failing = new Proxy(a, { get: (target, prop) => (prop === "settings" ? settings : typeof target[prop] === "function" ? target[prop].bind(target) : target[prop]) });
  const learning = { ...startDeps(id), learning: "on", seedFor: async () => ({}) };
  await assert.rejects(startRun(failing, learning, entryOf(), { ...BODY, learning: { settings: { compile_after: 1 } } }, { origin: { key: "idk_learn", fingerprint: "f1" } }), /the settings write failed/);
  assert.equal(await a.runs.get(id), undefined, "nothing made");
  assert.equal(await a.settings.get(`run.id_reserved.${id}`), undefined, "the reservation is let go");
  assert.equal((await startRun(a, startDeps(id), entryOf(), BODY, { origin: { key: "idk_learn", fingerprint: "f1" } })).id, id, "a retry under the key makes the run");
});
