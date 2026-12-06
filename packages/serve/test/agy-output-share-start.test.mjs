// agy sends each of a turn's requests with room for at least 17,408 output tokens (its policy's least at HIGH thinking,
// none of it seen yet: 1,024 for the answer and 16,384 for thinking), so a run whose model budget cannot pay for one such
// request would be refused at its first step. It is refused at its start
// instead, in plain words naming what it needs (cap-short.ts shareShortOf). Its model budget is its cap, and under limits
// no more than its model key holds (other_usd and the allowances of providers that charge no time); its first request
// is priced with the agent's prompt and the run's input (by their bytes on Gemini, the cap's own bound for it).
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { scratch } from "./support.mjs";
import { storeOn } from "./store-helpers.mjs";
import { schemaProblems } from "./schema-support.mjs";

const [{ shareShortOf }, { startRun }, { DATA_ENV }, { modelKeyUsdOf }] = await Promise.all([import("../dist/cap-short.js"), import("../dist/runs-over-store.js"), import("../dist/files.js"), import("../dist/run-limits.js")]);
const { openapiDocument } = await import("../dist/openapi.js");
// What the served document says input_invalid's details hold.
const DOC = openapiDocument(() => undefined);
const INVALID_DETAILS = DOC.components.schemas.ErrorBody.properties.details["x-agentrun-serve-details"].input_invalid;

const GATEWAY = "https://gateway.invalid";
const AGY = { model: "gemini-4-neon", instructions: "Answer." };
const envOf = async (t) => ({ [DATA_ENV]: join(await scratch(t), "agents"), AGENT_MODEL_BASE_URL: GATEWAY });

test("agy on Gemini 4 Neon: $0.25 for model requests cannot pay for one request at 17,408 output tokens; $0.30 and $0.50 can", async (t) => {
  const env = await envOf(t);
  const short = await shareShortOf(env, "agy", AGY, 0.25);
  assert.deepEqual({ modelUsd: short?.modelUsd, leastUsd: short?.leastUsd }, { modelUsd: 0.25, leastUsd: 0.3 });
  assert.equal(short?.message, "This run's budget for model requests ($0.25) cannot pay for one request on gemini-4-neon: each of agy's requests is sent with room for at least 17,408 output tokens, which costs up to $0.30 there. Give the run at least $0.30 for model requests.");
  assert.equal(await shareShortOf(env, "agy", AGY, 0.3), undefined);
  assert.equal(await shareShortOf(env, "agy", AGY, 0.5), undefined, "refused at 32,768 tokens before ($0.55)");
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
  shareShort: async (revision, capUsd, limits, input) => {
    const modelUsd = limits ? Math.min(capUsd, modelKeyUsdOf(limits, new Set())) : capUsd;
    asked.push(modelUsd);
    return shareShortOf(env, revision.body.harness, revision.body, modelUsd, JSON.stringify(input));
  },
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
  await assert.rejects(startRun(store, startDeps(env, asked), entryOf(), { input: { content: "hi" }, max_cost_usd: 0.25 }), (error) => {
    assert.equal(error.code, "input_invalid", error.message);
    // Its reason and both figures as numbers, so a caller says what to change without reading the words.
    assert.deepEqual(error.extra.details, { reason: "model_budget_short", model_budget_usd: 0.25, least_usd: 0.3 });
    assert.deepEqual(schemaProblems(DOC, INVALID_DETAILS, error.extra.details), [], "the document gives these details");
    assert.deepEqual(error.extra.fields.map(({ field, reason }) => ({ field, reason })), [{ field: "max_cost_usd", reason: "invalid" }]);
    assert.ok(JSON.stringify(error.details ?? error).includes("max_cost_usd"), JSON.stringify(error.details));
    assert.ok(JSON.stringify(error.details ?? error).includes("cannot pay for one request on gemini-4-neon"), JSON.stringify(error.details));
    return true;
  });
  assert.deepEqual(asked, [0.25]);
  assert.equal((await store.runs.list({})).length, 0, "no run is made");
});

test("a run on its own model key whose limits keep most of its cap for computer time is refused on what the key holds", async (t) => {
  const env = await envOf(t);
  const store = await storeWithAgy(t);
  const asked = [];
  // $2.25 in all, $2 of it for time, on a key of its own: the key holds $0.25, too little for one request.
  const limited = { input: { content: "hi" }, limits: { time_usd: 2, other_usd: 0.25, allowances: [] } };
  await assert.rejects(startRun(store, startDeps(env, asked), entryOf(), limited, { ownModelKey: true }), (error) => {
    assert.equal(error.code, "input_invalid", error.message);
    assert.equal(error.extra.details.reason, "model_budget_short");
    assert.equal(error.extra.details.model_budget_usd, 0.25, "the budget the key holds, not the cap");
    assert.ok(JSON.stringify(error.details ?? error).includes("\"limits\""), JSON.stringify(error.details));
    return true;
  });
  assert.deepEqual(asked, [0.25]);
  // The same limits on the server's own keys: no key budget, the cap is the measure, and the run starts.
  const run = await startRun(store, startDeps(env, asked), entryOf(), limited);
  assert.equal(run.state, "queued");
  assert.deepEqual(asked, [0.25, 2.25]);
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

test("the run's input counts toward its first request: a long one tips a run the floor alone would let start", async (t) => {
  const env = await envOf(t);
  // 17,408 output tokens on Neon cost $0.29; with a 20,000-byte input the first request needs some $0.37.
  assert.equal(await shareShortOf(env, "agy", AGY, 0.35, "hi"), undefined);
  assert.match((await shareShortOf(env, "agy", AGY, 0.35, "x".repeat(20_000)))?.message ?? "", /costs up to \$0\.37 there/);
});

test("under limits, the time budget is no model budget, but a model allowance is", async () => {
  // A key of other_usd $0.50 and a $1 Google allowance: $1.50 for model requests.
  assert.equal(modelKeyUsdOf({ timeUsd: 2, otherUsd: 0.5, allowances: [{ provider: "google", usd: 1 }, { provider: "daytona", usd: 3 }] }, new Set(["daytona"])), 1.5);
});

test("the key's budget holds only while the run holds the key of its launch: a key a message hands it later is judged on the cap alone", async () => {
  const [{ launchAllowancesOf }, { onClaimKey }] = await Promise.all([import("../dist/run-limits.js"), import("../dist/runner/claim-secrets.js")]);
  const launch = { limits: { timeUsd: 2, otherUsd: 0.5, allowances: [{ provider: "google", usd: 1 }, { provider: "daytona", usd: 3 }] } };
  const keyOf = (first) => { let key = first; return { runKey: { key: () => key }, hand: (next) => { key = next; } }; };
  const launched = keyOf("k-launch");
  assert.equal(launchAllowancesOf(launch, new Set(["daytona"]), onClaimKey(launched.runKey)).modelKeyUsd(), 1.5, "on its launch key: other_usd and the model allowances");
  const later = keyOf(undefined);
  const { modelKeyUsd } = launchAllowancesOf(launch, new Set(["daytona"]), onClaimKey(later.runKey));
  assert.equal(modelKeyUsd(), undefined, "on the server's keys: the cap alone");
  later.hand("k-message");
  assert.equal(modelKeyUsd(), undefined, "a key handed later carries none of the earlier spend: the cap alone");
  assert.equal(launchAllowancesOf({}, new Set(), () => true).modelKeyUsd, undefined, "no limits: no key budget");
});

test("on a run with rates, the start check prices its first request at its rate, on the server's keys too: $0.10 at 0.1 pays for agy's $0.55", async (t) => {
  const env = await envOf(t);
  const store = await storeWithAgy(t);
  const asked = [];
  const deps = {
    ...startDeps(env, []),
    shareShort: async (revision, capUsd, limits, input, rateOf) => {
      const modelUsd = limits ? Math.min(capUsd, modelKeyUsdOf(limits, new Set())) : capUsd;
      asked.push({ modelUsd, rated: rateOf !== undefined });
      return shareShortOf(env, revision.body.harness, revision.body, modelUsd, JSON.stringify(input), rateOf);
    },
  };
  const rated = (rates) => ({ input: { content: "hi" }, limits: { time_usd: 0, other_usd: 0.1, allowances: [], rates } });
  const run = await startRun(store, deps, entryOf(), rated({ google: 0.1 }));
  assert.equal(run.state, "queued", JSON.stringify(run));
  assert.deepEqual(asked, [{ modelUsd: 0.1, rated: true }]);
  // Through the gateway its first request names no charger yet, so it counts at the highest rate given: at 8, $0.10 is short.
  await assert.rejects(startRun(store, deps, entryOf(), rated({ google: 0.1, daytona: 8 })), (error) => error.extra?.details?.reason === "model_budget_short");
});

test("a pane start of an agent whose pane of the same CLI is live joins it before any check of a new run's: a cap too short for agy's first request is not refused, nothing is priced or made", async (t) => {
  const env = await envOf(t);
  // An agy agent on a sandbox, as a pane's agent is.
  const paneBody = { ...revisionOf().body, computer: { kind: "sandbox", provider: "docker" } };
  const { store } = await storeOn(t, { clock: { now: Date.now() } });
  await store.agents.create({ id: "a1", name: "Agent one" }, { id: "r1", kind: "agentic", body: paneBody });
  const paneEntry = () => ({ ...entryOf(), revision: { ...revisionOf(), body: paneBody } });
  const paneDeps = (asked) => ({ ...startDeps(env, asked), pinnedOf: async () => ({ revision: { ...revisionOf(), body: paneBody }, version: 1 }) });
  // The agent's live agy pane, as a pane start made it (Runs.create `pane`, its launch naming the CLI).
  const live = await store.runs.create({ id: "pane-1", agentId: "a1", revisionId: "r1", pane: true }, { body: { pane: "agy" } });
  const asked = [];
  const joined = await startRun(store, paneDeps(asked), paneEntry(), { input: { content: "agy session" }, pane: "agy", max_cost_usd: 0.25 });
  assert.deepEqual([joined.id, joined.existing], [live.id, true], JSON.stringify(joined));
  assert.deepEqual(asked, [], "a join prices no start: the live run's cap is its own");
  assert.deepEqual((await store.runs.list({})).map((row) => row.id), ["pane-1"], "no run is made");

  // A body with a field wrong is refused as it is today, live pane or not: only a start that reads right joins.
  const wrongDeps = { ...paneDeps([]), runBodyIssues: (body) => (body.bogus !== undefined ? [{ field: "bogus", reason: "unknown", message: "bogus is not a field" }] : []) };
  await assert.rejects(startRun(store, wrongDeps, paneEntry(), { input: { content: "agy session" }, pane: "agy", bogus: 1 }), (error) => error.code === "input_invalid" && /bogus/.test(JSON.stringify(error.extra ?? error.message)));
  // A start naming anything a check guards (here a repo; a file, a disk, a revision alike) is not joined early: it goes
  // through every check of a start, the cap's first, as before.
  await assert.rejects(startRun(store, paneDeps([]), paneEntry(), { input: { content: "agy session" }, pane: "agy", repo: "acme/widgets", max_cost_usd: 0.25 }), (error) => error.extra?.details?.reason === "model_budget_short");
  // A pane start of another CLI is no join: it is checked as a start (here its cap refused first), as before.
  await assert.rejects(startRun(store, paneDeps([]), paneEntry(), { input: { content: "pi session" }, pane: "pi", max_cost_usd: 0.25 }), (error) => error.extra?.details?.reason === "model_budget_short");
  // The pane ended: a start is a new run's again, its cap checked.
  const claim = await store.claim("pane-1", "runner-t");
  await store.runs.update(claim, { state: "stopped", outcome: "cancelled", summary: "stopped by a person" });
  await assert.rejects(startRun(store, paneDeps([]), paneEntry(), { input: { content: "agy session" }, pane: "agy", max_cost_usd: 0.25 }), (error) => error.extra?.details?.reason === "model_budget_short");
});
