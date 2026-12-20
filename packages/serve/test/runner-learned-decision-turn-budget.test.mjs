// A real run's learned_workflow tool knows the run is held to a turn budget from its launch: pi's spec
// (runner/adapter-run-spec.ts) and a CLI harness's (runner/cli-run-spec.ts) each hand the tool the launch's features.
// Through each spec, built for a claim as the dispatch builds it, a learned workflow's decision asking a model the
// catalog doesn't price fails unsent on a run held to a turn budget, and is handed to the run's decisions on one that
// isn't. OpenRouter is never reached: the claim's OpenRouter provider answers from the faux catalog, and any request to
// openrouter.ai fails the row.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { offlineOpenRouter } from "./fixtures/offline-openrouter.mjs";
import { specFor } from "./runner-spec-support.mjs";
import { linkHarnesses } from "./support.mjs";
import { landWorkflows, promoteChecked, startAt } from "./learned-workflow-seed-support.mjs";

const offline = offlineOpenRouter();
const { openSqliteStore } = await import("../dist/store/sqlite/store.js");
const { cliRunSpecFromLaunch } = await import("../dist/runner/cli-run-spec.js");
const { OPENCODE_STANDIN_ENV } = await import("../dist/adapters.js");
const { LEARNED_WORKFLOW_TOOL } = await import("../dist/learned-workflow.js");

const CATALOG = new URL("./fixtures/faux-openrouter-catalog.mjs", import.meta.url).pathname;
/** The faux model module (FAUX_ENV names it by path): with it set, the claim's decision providers read the faux catalog. */
const FAUX = new URL("./fixtures/faux-at-once.mjs", import.meta.url).pathname;
/** The runner's environment: an OpenRouter key, answered by the faux catalog and Decisions API. */
const RUNNER_ENV = { OPENROUTER_API_KEY: `not-a-secret-${"openrouter-key"}`, AGENTRUN_SERVE_FAUX: FAUX, AGENTRUN_SERVE_FAUX_OPENROUTER: CATALOG };
const TURN_BUDGET = { hostScope: { source: "example", kind: "session", id: "one", version: "1" }, initialTurnId: "turn-1", turnRates: { "*": 1 }, features: { live_usage_v1: true, turn_budget_v1: true } };

/** A learned workflow of one judge node asking OpenRouter's `unpriced/two`, which the faux catalog doesn't price. */
const coiCheck = {
  name: "coi-check", description: "Says whether a document is a certificate of incorporation",
  workflow: {
    v: 2, name: "coi-check",
    schemas: {
      In: { type: "object", required: ["doc"], properties: { doc: { type: "string" } } },
      Coi: { type: "object", additionalProperties: false, required: ["is_coi"], properties: { is_coi: { type: "boolean", description: "Is the document a certificate of incorporation?" } } },
    },
    input: { schemaId: "In" }, output: { schemaId: "Coi", path: "coi" },
    root: { node: "chain", steps: [{ node: "judge", label: "coi", provider: "openrouter", model: "unpriced/two", state: { doc: "{doc}" }, out: "Coi", as: "coi" }] },
  },
};

/** The run's one ledger as the adapter loop hands it: its models, its decisions (recording each admission) and its pause. */
function ledgerOf() {
  const admitted = [];
  const paused = [];
  const ledger = {
    models: async () => ({ getModel: () => undefined, getModels: () => [], completeSimple: async () => ({}), streamSimple: () => ({}) }),
    decisions: { admit: async (request) => (admitted.push(request), { holdUsd: 0.001 }), settle: async (_id, how) => how.usd ?? null, spentUsd: () => 0, heldUsd: () => 0 },
    pause: async (refusal) => void paused.push(refusal),
  };
  return { ledger, admitted, paused };
}

/** The spec's learned_workflow tool run on coi-check: what reached OpenRouter, what was admitted, and the run's pauses. */
async function runCoi(tools, recorded) {
  const tool = tools.find((one) => one.name === LEARNED_WORKFLOW_TOOL);
  assert.ok(tool, `the spec lists learned_workflow: ${tools.map((one) => one.name).join(", ")}`);
  globalThis.__fauxDecisionsSent = 0;
  await tool.call({ name: "coi-check", input: { doc: "Certificate of Incorporation of Example, Inc." } }, { callId: "call-1", signal: new AbortController().signal, attempt: 0 });
  return { sent: globalThis.__fauxDecisionsSent, admitted: recorded.admitted, paused: recorded.paused };
}

function assertRefused(out, what) {
  assert.equal(out.sent, 0, `${what}: no decision reached OpenRouter`);
  assert.deepEqual(out.admitted, [], `${what}: nothing held`);
  assert.equal(out.paused.length, 1, `${what}: the run stops: ${JSON.stringify(out.paused)}`);
  assert.equal(out.paused[0].forGood, true);
  assert.match(out.paused[0].refuse, /the workflow coi-check asks the decision model unpriced\/two at its node coi, which has no price here/);
}

function assertHanded(out, what) {
  assert.equal(out.admitted.length, 1, `${what}: handed to the run's decisions`);
  assert.equal(out.admitted[0].model.price, null, `${what}: priced as having no price`);
  assert.deepEqual(out.paused, [], `${what}: no stop`);
}

/** pi's spec (adapterRunSpecFromLaunch) for a learning run that laid coi-check, launched with `launch`. */
async function piRun(t, launch) {
  const recorded = ledgerOf();
  const given = { ...launch };
  const { spec } = await specFor(t, {
    body: { learning: true, tools: ["read"] },
    env: RUNNER_ENV,
    launch: given,
    ledger: recorded.ledger,
    before: async (server, _key, dir) => {
      given.learning = startAt(await landWorkflows(dir, "agent-1", [coiCheck]));
      await promoteChecked(server, "agent-1", [coiCheck]);
    },
  });
  return runCoi(spec.session.tools, recorded);
}

/** codex's spec (cliRunSpecFromLaunch) for the same run, built for its claim as the dispatch builds it. */
async function codexRun(t, extra) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "learned-decision-turn-cli-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  let built;
  let harnessRun;
  t.after(async () => {
    await built?.release?.().catch(() => {});
    await harnessRun?.close(ctx).catch(() => {});
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  const sha = await landWorkflows(dir, "agent-1", [coiCheck]);
  await promoteChecked(server, "agent-1", [coiCheck]);
  await server.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", harness: "codex", tools: ["read"], learning: true } });
  const launch = { input: { content: "Check it." }, title: "t", place: { mode: "runner" }, harness: "codex", model: { provider: "openai", modelId: "gpt-6.1-sol" }, learning: startAt(sha), ...extra };
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: launch });
  await server.flush?.();
  await linkHarnesses(dir);
  const [claim] = await store.runs.claimMany("runner-a", 1, { leaseMs: 60_000 });
  const registry = createRegistry();
  let models = createModels();
  harnessRun = await Harness.open(store.journal(claim), { models: () => models, registry, onReport: () => {} }, ctx);
  const recorded = ledgerOf();
  const env = { ...RUNNER_ENV, AGENT_MODEL_BASE_URL: "http://127.0.0.1:9", AGENT_MODEL_API_KEY: `not-a-secret-${"gateway"}`, [OPENCODE_STANDIN_ENV]: JSON.stringify({ command: process.execPath, args: [new URL("./fixtures/fake-opencode-serve.mjs", import.meta.url).pathname] }) };
  const deps = { env, data: dir, journal: (c) => store.journal(c), store, sealKey: Buffer.alloc(32, 7), routeOf: async () => assert.fail("no pi route"), computerForClaim: async () => ({ release: async () => {} }) };
  built = await cliRunSpecFromLaunch(launch, { harness: harnessRun, registry, setModels: (given) => (models = given), ledger: recorded.ledger, redact: Object.assign((text) => text, { hold: () => {} }) }, deps, claim);
  return runCoi(built.session.tools, recorded);
}

test("pi's spec: held to a turn budget, a learned workflow's decision asking a model with no price fails unsent; with no turn budget it is handed to the run's decisions", async (t) => {
  assertRefused(await piRun(t, TURN_BUDGET), "pi, turn budget");
  assertHanded(await piRun(t, {}), "pi, no turn budget");
  assert.deepEqual(offline.refused, [], "nothing reached openrouter.ai");
});

test("a CLI harness's spec: held to a turn budget, a learned workflow's decision asking a model with no price fails unsent; with no turn budget it is handed to the run's decisions", async (t) => {
  assertRefused(await codexRun(t, TURN_BUDGET), "codex, turn budget");
  assertHanded(await codexRun(t, {}), "codex, no turn budget");
  assert.deepEqual(offline.refused, [], "nothing reached openrouter.ai");
});
