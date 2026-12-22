// A harness while a runner of an earlier build is there. A host's deploy rolls the server first and its runners after
// (runners in processes of their own): in that window the new server offers a harness its build added, and an earlier
// runner claims the run, refuses it for a harness it does not run (harness_not_allowed) and fails it for good. So each
// harness added since runners said their build names the first release that runs it (HARNESS_FLOORS: agy, 0.1.0-beta.105,
// the first image it is baked into), and while any live runner's build is below it (and is not the server's own build),
// a start of it and a message to a run of it are refused 503 `unavailable`, retryable, with nothing written, and
// capabilities serve it `available: false` in the same words. A harness with no floor is never refused for it, and reads
// no runner row.
import assert from "node:assert/strict";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";

const [presence, { startRun, message }] = await Promise.all([import("../dist/runner/presence.js"), import("../dist/runs-over-store.js")]);
const { HARNESS_FLOORS, runsHarness, harnessBehind, offersRunnersRun } = presence;
const SERVER = "0.1.0-beta.240";
const FLOOR = "0.1.0-beta.105";
const OLD = { runner: "runner-old", incarnation: "i-old", refused: null, slots: 4 };

/** Runners whose live rows are `rows`, counting each read. */
function runnersOf(rows) {
  const runners = { reads: 0, live: async () => (runners.reads++, rows) };
  return runners;
}

test("agy's floor is the first release whose image bakes it in", () => {
  assert.equal(HARNESS_FLOORS.get("agy"), FLOOR);
  assert.match(HARNESS_FLOORS.get("muse") ?? "", /^0\.1\.0-beta\.\d+$/, "Muse's, the release that carries it");
  assert.match(HARNESS_FLOORS.get("grok") ?? "", /^0\.1\.0-beta\.\d+$/, "Grok's, the release that carries it");
  assert.equal(HARNESS_FLOORS.get("pi"), undefined);
});

test("runsHarness: a runner runs a floored harness from its floor's release on, or when it is the server's own build", () => {
  for (const [version, runs] of [
    ["0.1.0-beta.104", false],
    [null, false],
    ["not-a-version", false],
    ["0.1.0-canary.12.gabcdef0", false],
    ["0.1.0-beta.105", true],
    ["0.1.0-beta.239", true],
    [SERVER, true],
  ]) assert.equal(runsHarness(version, "agy", SERVER), runs, `${version}`);
  // A dev build between releases says the last release's version, as its runner beside it does: it runs what it offers.
  assert.equal(runsHarness("0.1.0-beta.83", "agy", "0.1.0-beta.83"), true);
  // The harness id is read as the allow list reads it, trimmed and case-folded.
  assert.equal(runsHarness("0.1.0-beta.104", " AGY ", SERVER), false);
  // A harness with no floor runs on any runner, one with no version too.
  assert.equal(runsHarness(null, "pi", SERVER), true);
});

test("harnessBehind names each live runner that does not run the harness; nothing for one with no floor, which reads no row", async () => {
  const runners = runnersOf([{ ...OLD, version: "0.1.0-beta.104" }, { ...OLD, runner: "runner-new", incarnation: "i-new", version: SERVER }]);
  const words = await harnessBehind(runners, "agy", SERVER);
  assert.match(words ?? "", /^A runner of an earlier build is there \(runner-old at 0\.1\.0-beta\.104\): it does not run the harness agy, so a run of it would fail \(a release 0\.1\.0-beta\.105 or later runs it, as does a runner of this server's own build; this server is 0\.1\.0-beta\.240\)\. Try again once every runner runs such a build\.$/);
  assert.doesNotMatch(words, /runner-new/);
  const reads = runners.reads;
  assert.equal(await harnessBehind(runners, "pi", SERVER), undefined);
  assert.equal(runners.reads, reads, "a harness with no floor reads no row");
  assert.equal(await harnessBehind(runnersOf([{ ...OLD, version: FLOOR }]), "agy", SERVER), undefined);
  assert.equal(await harnessBehind(runnersOf([]), "agy", SERVER), undefined, "no runner there: the run queues for the ones a roll starts");
  assert.match(await harnessBehind(runnersOf([{ ...OLD, version: null }]), "agy", SERVER), /runner-old at no version/);
});

test("capabilities: a floored harness an earlier runner does not run is served unavailable in the refusal's words; others as they were", async () => {
  const offers = [{ id: "agy", available: true }, { id: "pi", available: true }, { id: "agy", available: false, reason: "HARNESS_NOT_INSTALLED: install it" }];
  const old = runnersOf([{ ...OLD, version: "0.1.0-beta.104" }]);
  const served = await offersRunnersRun(old, offers, SERVER);
  assert.equal(served[0].available, false);
  assert.equal(served[0].reason, await harnessBehind(old, "agy", SERVER));
  assert.deepEqual(served[1], offers[1]);
  assert.deepEqual(served[2], offers[2], "one already unavailable keeps its own reason");
  assert.deepEqual(await offersRunnersRun(runnersOf([{ ...OLD, version: FLOOR }]), offers, SERVER), offers);
  // A read that fails leaves the offers as they were: a start then says why.
  assert.deepEqual(await offersRunnersRun({ live: async () => { throw new Error("down"); } }, offers, SERVER), offers);
});

const revisionOf = () => ({ id: "r1", agentId: "a1", kind: "agentic", body: { instructions: "Answer.", harness: "agy", model: "gemini-4-neon", tools: [], skills: {} }, createdAt: 0 });
const entryOf = () => ({ agent: { id: "a1", name: "Agent one", description: null, currentRevision: "r1", createdAt: 0, archivedAt: null }, revision: revisionOf(), version: 1, revisions: 1, sizes: new Map() });
const startDeps = (runners) => ({
  runBodyIssues: () => [],
  pinnedOf: async () => ({ revision: revisionOf(), version: 1 }),
  inputIssuesOf: async () => [],
  explainRun: async (issues) => issues,
  told: (error) => error,
  runnable: async () => {},
  shareShort: async () => undefined,
  readyFiles: async () => [],
  fallbackPlace: () => ({ mode: "runner" }),
  workflowTitle: (name) => `Workflow of ${name}`,
  serverSecrets: () => [],
  toolSettings: () => ({}),
  planeEnv: () => ({}),
  modelOf: () => ({ provider: "google", modelId: "gemini-4-neon" }),
  harnessBehind: (harness) => harnessBehind(runners, harness, SERVER),
});

async function storeWithAgy(t) {
  const { store } = await storeOn(t, { clock: { now: Date.now() } });
  await store.agents.create({ id: "a1", name: "Agent one" }, { id: "r1", kind: "agentic", body: revisionOf().body });
  return store;
}

test("a start of agy while a runner below its floor is there is refused 503 unavailable, retryable, and nothing is made; at the floor it starts", async (t) => {
  const store = await storeWithAgy(t);
  await assert.rejects(startRun(store, startDeps(runnersOf([{ ...OLD, version: "0.1.0-beta.104" }])), entryOf(), { input: { content: "hi" }, max_cost_usd: 1 }), (error) => {
    assert.equal(error.code, "unavailable", error.message);
    assert.equal(error.status, 503);
    assert.ok(Number.isInteger(error.extra.retry_after_ms) && error.extra.retry_after_ms > 0, JSON.stringify(error.extra));
    assert.match(error.message, /runner-old at 0\.1\.0-beta\.104\): it does not run the harness agy/);
    return true;
  });
  assert.equal((await store.runs.list({})).length, 0, "no run is made");
  const run = await startRun(store, startDeps(runnersOf([{ ...OLD, version: FLOOR }])), entryOf(), { input: { content: "hi" }, max_cost_usd: 1 });
  assert.equal(run.state, "queued");
  assert.equal((await store.runs.list({})).length, 1);
});

test("a message to a run of agy while a runner below its floor is there is refused 503 unavailable before anything is read or written", async (t) => {
  const runners = runnersOf([{ ...OLD, version: "0.1.0-beta.104" }]);
  // A store that holds runners alone: any other read or write fails the test with a TypeError, not the refusal.
  const moment = { id: "run-1", agentId: "a1", kind: "agentic", harness: "agy", cancelled: false };
  const { RUNNER_VERSION } = presence;
  // The refusal reads against this build: below the floor unless this build is the runner's own.
  if (runsHarness("0.1.0-beta.104", "agy", RUNNER_VERSION)) return t.skip("this build says 0.1.0-beta.104");
  await assert.rejects(message({ runners }, moment, "hello"), (error) => {
    assert.equal(error.code, "unavailable", `${error.name}: ${error.message}`);
    assert.match(error.message, /does not run the harness agy/);
    return true;
  });
  // A run of a harness with no floor is not refused for it: the message goes on to read the run (and fails on this store).
  await assert.rejects(message({ runners }, { ...moment, harness: "pi" }, "hello"), (error) => error.code !== "unavailable");
});
