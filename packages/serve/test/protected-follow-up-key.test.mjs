// A run held to a turn budget spends its own model key alone: its start is refused without one (runs-over-store.ts
// prepareLaunch), and so is a follow-up that would reopen it on the server's key. Its turn's end erases the key it had, so
// a message that brings none to a run that holds none is refused from inside the message write (routes/run-launch-secrets.ts
// messageSeal), 422 model_key_required, nothing written, whatever key the server holds. A message that brings its own key
// is taken on it; a run that still holds its key keeps it; a key the server can't take is refused, never swapped for the
// server's; a run with no turn budget is unchanged. A grade's words, which hand no key, open no feedback round on such a
// run (runner/feedback-round.ts openFeedbackRound).
import assert from "node:assert/strict";
import { test } from "node:test";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";

const { runLaunchSecrets } = await import("../dist/routes/run-launch-secrets.js");
const { launchBody } = await import("../dist/run-launch.js");
const { openRunLaunch, sealRunLaunch } = await import("../dist/store/seal.js");
const { MODEL_PROVIDER } = await import("../dist/model.js");
const { openFeedbackRound } = await import("../dist/runner/feedback-round.js");

const SEAL_KEY = Buffer.alloc(32, 9);
const RUN_KEY = `not-a-secret-${"run-key"}`;
const OTHER_KEY = `not-a-secret-${"next-turn-key"}`;
/** A server whose gateway it holds a key for: a run with no key of its own would spend it. */
const SERVER = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9", AGENT_MODEL: "claude-sonnet-5-5", AGENT_MODEL_API_KEY: `not-a-secret-${"server-key"}` };
const ORIGIN = "http://127.0.0.1:9";
const PROTECTED = { hostScope: { source: "example", kind: "session", id: "one", version: "1" }, initialTurnId: "turn-1", turnRates: { "*": 1 }, features: { live_usage_v1: true, turn_budget_v1: true } };
const run = { id: "run-1", kind: "agentic" };

/** The run's launch secrets over a store holding one run launched with `extra`, on a server whose environment is `env`. */
function secretsFor(extra, env = SERVER) {
  const launch = { input: { content: "Start." }, title: "t", place: { mode: "runner" }, model: { provider: MODEL_PROVIDER, modelId: "claude-sonnet-5-5" }, ...extra };
  const store = { runs: { launch: async () => ({ runId: run.id, body: launchBody(launch), sealed: null }), get: async () => undefined }, agents: { revision: async () => undefined } };
  return runLaunchSecrets({ store, mcpStore: {}, mcpServers: {}, options: {}, stopping: new AbortController(), sealKey: SEAL_KEY, getEnv: () => env });
}

/** What the message write does with `handed` on a run holding `current` (null: its last turn's end erased its key):
 *  { refused } with the error it threw, { sealed } with the run's secrets it seals, or { unsealed: true } when the message
 *  is written with no seal of its own (the run's next claim reads the server's key). */
async function written(secrets, handed, current) {
  const seal = await secrets.messageSeal(run, handed);
  if (seal === undefined) return { unsealed: true };
  try {
    return { sealed: openRunLaunch(SEAL_KEY, run.id, seal(current)) };
  } catch (error) {
    return { refused: error };
  }
}

test("held to a turn budget, a follow-up that brings no model_key to a run holding none is refused 422 model_key_required, never reopened on the server's key", async () => {
  const out = await written(secretsFor(PROTECTED), {}, null);
  assert.ok(out.refused, `refused, not written: ${JSON.stringify(out)}`);
  assert.equal(out.refused.code, "model_key_required");
  assert.match(out.refused.message, /turn budget/);
  assert.match(out.refused.message, /model_key/);
});

test("held to a turn budget, a follow-up that brings its own model_key is taken on that key", async () => {
  const out = await written(secretsFor(PROTECTED), { model: OTHER_KEY }, null);
  assert.deepEqual(out.sealed?.model, { key: OTHER_KEY, origin: ORIGIN });
});

test("held to a turn budget, a follow-up to a run that still holds its own key keeps that key", async () => {
  const current = sealRunLaunch(SEAL_KEY, run.id, { model: { key: RUN_KEY, origin: ORIGIN } });
  const out = await written(secretsFor(PROTECTED), {}, current);
  assert.equal(out.refused, undefined, `not refused: ${out.refused?.message}`);
  if (out.sealed) assert.deepEqual(out.sealed.model, { key: RUN_KEY, origin: ORIGIN });
});

test("held to a turn budget, a follow-up whose model_key the server can't take is refused, never swapped for the server's key", async () => {
  // No gateway here: a run's model key has nowhere to go, so it is refused as it is handed.
  const env = { ANTHROPIC_API_KEY: `not-a-secret-${"server-anthropic"}` };
  await assert.rejects(written(secretsFor({ ...PROTECTED, model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } }, env), { model: OTHER_KEY }, null), (error) => {
    assert.match(error.message, /model key/);
    return true;
  });
});

test("with no turn budget, a follow-up with no model_key is written as before: the run reads the server's key", async () => {
  assert.deepEqual(await written(secretsFor({}), {}, null), { unsealed: true });
  // A host scope with no turn budget pinned is no turn budget.
  assert.deepEqual(await written(secretsFor({ hostScope: PROTECTED.hostScope }), {}, null), { unsealed: true });
});

test("held to a turn budget, a grade's words open no feedback round on an ended learning run: a grade hands no key, and the run holds none", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  const launch = { input: { content: "Start." }, title: "t", place: { mode: "runner" }, model: { provider: MODEL_PROVIDER, modelId: "claude-sonnet-5-5" }, maxCostUsd: 8, ...PROTECTED, learning: { seed: null, section: "" } };
  const sealed = sealRunLaunch(SEAL_KEY, run.id, { model: { key: RUN_KEY, origin: ORIGIN } });
  await store.runs.create({ id: run.id, agentId: "agent-1", revisionId: "rev-1" }, { body: launchBody(launch), sealed });
  const claim = await store.claim(run.id, "runner", { leaseMs: 30_000 });
  await store.runs.update(claim, { state: "ended", summary: "First answer." });
  assert.equal((await store.runs.launch(run.id)).sealed, null, "its end erased its key");
  const opened = await openFeedbackRound(store, { run: run.id, correct: false, path: "agent" }, "The reference answer is 42.", () => true);
  assert.equal(opened, null, "no round: it would reopen the run on the server's key");
  assert.equal((await store.runs.get(run.id)).state, "ended", "the run stays ended");
  assert.equal((await store.runs.launch(run.id)).sealed, null, "and holds no key");
});
