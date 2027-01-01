// Jev through the model gateway (decisions.ts jevGatewayBase, the "gateway" route): on a server whose models go through a
// gateway at AGENT_MODEL_BASE_URL and that holds no TypeSafe key, a workflow's judge, pick, sift, route and ask nodes and
// the web tools' Jev ranking reach TypeSafe through the gateway's TypeSafe route (`<gateway>/typesafe/v1/systemone`, as
// LiteLLM's pass-through serves it) on the run's own model key, the one its claim opens for its model requests. No
// TypeSafe key is on the server or its runner. Proven here, against a loopback gateway (fixtures/faux-typesafe-gateway.mjs):
//   1. a workflow's Jev judge, through the runner's real dispatch, reaches the gateway at /typesafe/v1/systemone carrying
//      the run's own key;
//   2. TYPESAFE_API_KEY, set, still wins: TypeSafe's API is asked and the gateway never is;
//   3. a run with no model key of its own is refused in words and sends nothing, the server's gateway key never in its
//      place;
//   4. the key a decision sends is its claim's own: two runs in flight at once on one runner each send their own;
//   5. web_search's results are ranked by Jev through the gateway, on the run's key;
//   6. capabilities say Jev is available on a gateway server with no TypeSafe key, with a note.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ownedDirectory } from "./fixtures/owned-directory.mjs";
import { startTypesafeGateway, SYSTEMONE_PATH } from "./fixtures/faux-typesafe-gateway.mjs";
import { asked } from "./fixtures/loopback-only-fetch.mjs";
import { CANARY as PARALLEL_KEY } from "./fixtures/faux-parallel.mjs";
import { serve, toolLedger, withEnv } from "./support.mjs";
import { atTestEnd, dropSchema, freshSchema, onPostgres, PG_URL } from "./store-target.mjs";

const { openSqliteStore, sealRunLaunch } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { resolveRunnerLoop } = await import("../dist/runner/harness-loops.js");
const { putSealedKey } = await import("../dist/server-keys.js");
const { decisionProvidersIn, decisionsOf, FAUX_JEV_ENV, JEV_MODELS, jevNoRunKey, jevRoute, jevRunKeyBudgetSpent, jevRunKeyOf, providerMissing, withJevRunKey } = await import("../dist/decisions.js");
const { layJevRunKey } = await import("../dist/runner/claim-secrets.js");
const { FAUX_ENV } = await import("../dist/model.js");
const { searchFor } = await import("../dist/web-search.js");
const { webOf } = await import("../dist/web-run.js");
const { jevWebWhy } = await import("../dist/decisions.js");
const { TOOL_PLANE_ENV } = await import("../dist/tool-plane.js");
const { bookedIn } = await import("../dist/paid-calls.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");

/** The run's own model key, as a caller hands it (model_key): a fake, never a key. */
const RUN_KEY = "not-a-secret-canary-jev-1";
const RUN_KEY_TWO = "not-a-secret-canary-jev-2";
/** A key the server holds for its gateway, which Jev on the gateway route must never send. */
const SERVER_KEY = "not-a-secret-canary-jev-server-9";
/** TypeSafe's key, which wins where it is set. */
const TYPESAFE_KEY = "not-a-secret-canary-jev-typesafe-7";
const LOOPBACK_ONLY = new URL("./fixtures/loopback-only-fetch.mjs", import.meta.url).pathname;
const FAUX_PARALLEL = new URL("./fixtures/faux-parallel.mjs", import.meta.url).pathname;
const FAUX_WEB = new URL("./fixtures/faux-web.mjs", import.meta.url).pathname;
const SEAL_KEY = Buffer.alloc(32, 7);
const TIMING = { leaseMs: 30_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };
/** Every variable of this process a run could read a key or a gateway from: cleared for each test. */
const NAMES = ["TYPESAFE_API_KEY", "TYPESAFE_BASE_URL", "OPENROUTER_API_KEY", "PARALLEL_API_KEY", "AGENT_MODEL_API_KEY", "AGENT_MODEL_BASE_URL", FAUX_ENV];
/** The gateway's model, which a gateway server names (AGENT_MODEL) before any run is runnable. */
const MODEL = "claude-sonnet-5-5";
/** A fake OpenRouter key, for the route that one picks. */
const OPENROUTER_KEY = "not-a-secret-canary-jev-or";
const QUESTION = { holds: { type: "noul", instructions: "Does it hold?" } };
const CTX = () => ({ decisionId: "d", signal: AbortSignal.timeout(10_000), deadlineMs: 10_000 });

const schemas = {
  In: { type: "object", required: ["doc"], properties: { doc: { type: "string" } } },
  Verdict: { type: "object", additionalProperties: false, required: ["is_coi"], properties: { is_coi: { type: "boolean", description: "Is `doc` a certificate of incorporation?" } } },
};
/** A workflow of one Jev judge (a node that names no provider). */
const FLOW = { v: 2, name: "asked", schemas, input: { schemaId: "In" }, output: { schemaId: "Verdict", path: "verdict" }, root: { node: "chain", steps: [{ node: "judge", label: "ask", state: { doc: "{doc}" }, out: "Verdict", as: "verdict" }] } };

/** This process's environment cleared of NAMES for the test, as it was after. */
function clearEnv(t) {
  const saved = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));
  for (const name of NAMES) delete process.env[name];
  t.after(() => { for (const [name, value] of Object.entries(saved)) value === undefined ? delete process.env[name] : (process.env[name] = value); });
}

async function gatewayFor(t, options) {
  const gw = await startTypesafeGateway(options);
  t.after(() => gw.close());
  return gw;
}

/** Runs `runs` (each `{ id, doc, key? }`: a workflow run of FLOW whose launch seals `key` as its own model key, bound to
 *  the gateway's origin, or none) through the runner's real dispatch (harness-loops.ts resolveRunnerLoop, as main.ts runs
 *  it), on a runner whose environment is `env` and whose store seals `sealed` (name -> value). No --faux: a run's own
 *  model key is opened only where its model is real. Each run's row once all end. */
async function workflowRuns(t, { gw, env, runs, sealed = {}, model, isolated, triple, placement, service }) {
  const workflow = structuredClone(FLOW);
  if (triple) for (const as of ["second", "third"]) workflow.root.steps.push({ ...workflow.root.steps[0], as, label: as });
  if (model !== undefined) workflow.root.steps[0].model = model;
  const dir = service?.data ?? mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-jev-gateway-"));
  const server = service?.store ?? await openSqliteStore({ dataDir: dir, role: "server" });
  const store = service?.store ?? await openSqliteStore({ dataDir: dir, role: "runner" });
  let runner;
  t.after(async () => {
    if (service) return;
    await runner?.close();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  for (const [name, value] of Object.entries(sealed)) await putSealedKey(server, SEAL_KEY, name, value);
  await server.agents.create({ id: "agent-1", name: "Judge" }, { id: "rev-1", kind: "workflow", body: { workflow } });
  const local = placement === "documents" ? { documents: dir } : placement === "login" ? { harness: "claude-agent" } : {};
  if (placement === "login") {
    env = { ...env, HOME: ownedDirectory() };
    await server.settings.put("claude_login", (await import("../dist/claude-login.js")).settingFor("agentrun", dir));
  }
  for (const run of runs) {
    const launch = { body: { ...local, ...(run.limits && { limits: run.limits }), ...(run.cap && { max_cost_usd: run.cap }), input: { doc: run.doc }, title: "t", place: { mode: "runner" } }, ...(run.key ? { sealed: sealRunLaunch(SEAL_KEY, run.id, { model: { key: run.key, origin: gw.url } }) } : {}) };
    await server.runs.create({ id: run.id, agentId: "agent-1", revisionId: "rev-1" }, launch);
  }
  const deps = {
    env, data: dir, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY,
    routeOf: async () => assert.fail("a judge-only workflow resolves no model route"),
    computerForClaim: async () => ({ release: async () => {} }),
  };
  if (placement) {
    const { staysInRunner } = await import("../dist/runner/run-child-host.js");
    const launch = { ...local, place: { mode: "runner" } };
    const place = await staysInRunner(deps, local.harness ?? "pi", launch, "run-1", { kind: "process" });
    assert.equal(place.stays, placement !== "child");
  }
  const createLoop = isolated
    ? (await import("../dist/runner/run-child-host.js")).childLoops({ deps, isolation: { kind: "process", why: "test" }, log: line => isolated.push(line) })
    : createDispatchLoop({ launchOf: (runId) => store.runs.launch(runId), resolve: resolveRunnerLoop(deps) });
  runner = startRunner({ store, name: "runner-a", ...TIMING, createLoop });
  if (service) service.runner = runner;
  const from = Date.now();
  const rows = {};
  for (const run of runs) {
    let stopSent = false;
    for (;;) {
      if (run.stopOnDispatch && gw.requests.length && !stopSent) {
        await server.command(run.id, { kind: "stop" });
        stopSent = true;
      }
      const row = await server.runs.get(run.id);
      if (["ended", "failed", "stopped", "parked"].includes(row.state) && row.runner === null) {
        rows[run.id] = row;
        break;
      }
      if (Date.now() - from > 45_000) assert.fail(`run ${run.id} never ended: ${JSON.stringify({ state: row.state, summary: row.summary })}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  // run-1's record as the runner wrote it: every entry and task.
  const journal = await journalRecords(server.readJournal("run-1"), BACKGROUND_CONTEXT);
  return { rows, journal, store };
}

test("1. a workflow's Jev judge on a gateway server with no TypeSafe key reaches the gateway's /typesafe/v1/systemone on the run's own model key", { timeout: 60_000 }, async (t) => {
  clearEnv(t);
  const gw = await gatewayFor(t, { keys: [RUN_KEY] });
  // AGENT_MODEL_BASE_URL with /v1, as a gateway's OpenAI base is often given: Jev's base drops it.
  const { rows } = await workflowRuns(t, { gw, env: { AGENT_MODEL_BASE_URL: `${gw.url}/v1`, AGENT_MODEL: MODEL }, runs: [{ id: "run-1", doc: "Certificate of incorporation of Acme, Inc.", key: RUN_KEY }] });
  assert.equal(rows["run-1"].state, "ended", `the judge decided: ${JSON.stringify({ state: rows["run-1"].state, summary: rows["run-1"].summary })}`);
  assert.deepEqual(gw.requests.map(r => r.model), ["jev-1.16.0"]);
  assert.deepEqual(gw.requests.map((r) => [r.method, r.path, r.bearer]), [["POST", SYSTEMONE_PATH, RUN_KEY]], "one System One request to the gateway's TypeSafe route, on the run's own key");
  assert.ok(!JSON.stringify(process.env).includes(RUN_KEY), "the run's key is in no environment of this process");
});

test("2. TYPESAFE_API_KEY, set, still wins on a gateway server: TypeSafe's API is asked on its key and the gateway never is", async (t) => {
  clearEnv(t);
  const gw = await gatewayFor(t);
  asked.length = 0;
  const server = { AGENT_MODEL_BASE_URL: `${gw.url}/v1`, TYPESAFE_API_KEY: TYPESAFE_KEY };
  assert.equal(jevRoute(server), "typesafe");
  assert.deepEqual(decisionsOf(server)[0], { id: "jev", available: true, models: JEV_MODELS }, "TypeSafe's route, with no gateway note");
  // The claim's environment as the runner lays it on that server: TypeSafe's key for the Jev node; the run holds its own
  // model key too. layJevRunKey lays no reader there, and the providers are TypeSafe's.
  const claimEnv = layJevRunKey({ ...server, [FAUX_ENV]: "1", [FAUX_JEV_ENV]: LOOPBACK_ONLY }, { origin: gw.url, key: () => RUN_KEY });
  assert.equal(jevRunKeyOf(claimEnv), undefined, "no run key is laid for Jev where TypeSafe's key is");
  const built = await decisionProvidersIn(claimEnv);
  await built.providers.jev.decide({ label: "x", kind: "judge", state: {}, questions: QUESTION }, CTX()).catch(() => undefined);
  assert.deepEqual(asked, ["https://api.typesafe.ai/v1/systemone"], "the request went to TypeSafe's API");
  assert.deepEqual(gw.requests, [], "and nothing to the gateway");
});

test("3. a run with no model key of its own on the gateway route is refused in words, nothing is sent, and the server's gateway key never goes in its place", { timeout: 60_000 }, async (t) => {
  clearEnv(t);
  const gw = await gatewayFor(t);
  // Through the runner's real dispatch: a server that holds a gateway key (in its environment and saved), a run that
  // brought none. Its judge is not asked, and neither key reaches the gateway.
  const { rows, journal } = await workflowRuns(t, { gw, env: { AGENT_MODEL_BASE_URL: `${gw.url}/v1`, AGENT_MODEL: MODEL, AGENT_MODEL_API_KEY: SERVER_KEY }, sealed: { AGENT_MODEL_API_KEY: SERVER_KEY }, runs: [{ id: "run-1", doc: "Certificate of incorporation of Acme, Inc." }] });
  assert.notEqual(rows["run-1"].state, "ended", "a Jev judge with no run key does not decide");
  const flow = journal.tasks.find((task) => task.kind === "agentrun.workflow");
  const failed = flow?.state?.outcome?.error;
  assert.match(failed?.message ?? "", /through the model gateway at AGENT_MODEL_BASE_URL, on each run's own model key \(model_key\), and this run holds none/, "the run's workflow failed in words: Jev is on the gateway, on the run's own key, and this run brought none");
  assert.equal(failed.message, jevNoRunKey);
  assert.deepEqual({ code: failed.detail?.code, unsent: failed.detail?.unsent }, { code: "configuration", unsent: true }, "a configuration failure, nothing sent");
  assert.ok(!JSON.stringify(journal).includes(SERVER_KEY), "the server's key is not in the run's record");
  const probe = await fetch(gw.url);
  assert.equal(probe.status, 404, "the fixture answered a bare request to its root");
  await probe.arrayBuffer();
  assert.deepEqual(gw.requests, [], "nothing was sent to the gateway: no request on the server's key");
  // The provider alone: no reader laid (a claim with no key holder), and a reader that answers none (a run whose launch
  // holds no key yet, or no longer).
  const env = { AGENT_MODEL_BASE_URL: `${gw.url}/v1`, AGENT_MODEL_API_KEY: SERVER_KEY };
  for (const claimEnv of [{ ...env }, withJevRunKey({ ...env }, () => undefined)]) {
    const built = await decisionProvidersIn(claimEnv);
    await assert.rejects(built.providers.jev.decide({ label: "x", kind: "judge", state: {}, questions: QUESTION }, CTX()), (error) => error.code === "configuration" && error.message === jevNoRunKey && error.unsent === true, "refused in words, unsent");
  }
  assert.match(jevNoRunKey, /model_key/);
});

test("4. the key a decision sends is its claim's own: two runs in flight at once on one runner each send their own key", { timeout: 60_000 }, async (t) => {
  clearEnv(t);
  // The first request is held until the second arrives, so both runs' decisions are in flight together.
  let held = 0;
  const gw = await gatewayFor(t, { keys: [RUN_KEY, RUN_KEY_TWO], hold: () => ++held === 1 });
  const watch = setInterval(() => { if (gw.requests.length >= 2) gw.release(); }, 10);
  t.after(() => clearInterval(watch));
  const { rows } = await workflowRuns(t, { gw, env: { AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL: MODEL }, runs: [{ id: "run-1", doc: "doc of run one", key: RUN_KEY }, { id: "run-2", doc: "doc of run two", key: RUN_KEY_TWO }] });
  assert.deepEqual([rows["run-1"].state, rows["run-2"].state], ["ended", "ended"], JSON.stringify(Object.values(rows).map((row) => row.summary)));
  const byDoc = Object.fromEntries(gw.requests.map((r) => [r.doc, r.bearer]));
  assert.deepEqual(byDoc, { "doc of run one": RUN_KEY, "doc of run two": RUN_KEY_TWO }, "each run's decision carried its own key, never the other's");
  // The claims' own readers: one claim's environment answers its own key, and a key handed later is the next request's.
  let now = RUN_KEY;
  const one = layJevRunKey({ AGENT_MODEL_BASE_URL: gw.url }, { origin: gw.url, key: () => now });
  const two = layJevRunKey({ AGENT_MODEL_BASE_URL: gw.url }, { origin: gw.url, key: () => RUN_KEY_TWO });
  assert.deepEqual([jevRunKeyOf(one)(), jevRunKeyOf(two)()], [RUN_KEY, RUN_KEY_TWO]);
  now = RUN_KEY_TWO;
  assert.equal(jevRunKeyOf(one)(), RUN_KEY_TWO, "a message's new key is read at the next request");
  assert.equal(JSON.stringify(one).includes(RUN_KEY_TWO), false, "the reader is never serialized");
  assert.equal(jevRunKeyOf(layJevRunKey({ AGENT_MODEL_BASE_URL: gw.url }, { origin: "https://elsewhere.example", key: () => RUN_KEY })), undefined, "a key handed for another origin is never laid for Jev");
});

test("5. web_search's results are ranked by Jev through the gateway on the run's own key", async (t) => {
  clearEnv(t);
  const gw = await gatewayFor(t, { keys: [RUN_KEY] });
  asked.length = 0;
  // A claim's tool environment as the runner hands it on a gateway server: Parallel for the web tools, no TypeSafe key,
  // and the run's own key laid for Jev. Jev's requests go through the loopback-only fetch to the gateway.
  const env = layJevRunKey({
    AGENT_MODEL_BASE_URL: `${gw.url}/v1`,
    [FAUX_ENV]: "1", [FAUX_JEV_ENV]: LOOPBACK_ONLY, AGENTRUN_SERVE_FAUX_PARALLEL: FAUX_PARALLEL, AGENTRUN_SERVE_FAUX_WEB: FAUX_WEB,
    PARALLEL_API_KEY: PARALLEL_KEY,
    [TOOL_PLANE_ENV]: JSON.stringify({ web_search: "parallel", web_fetch: "parallel" }),
  }, { origin: gw.url, key: () => RUN_KEY });
  // Inside a call on a run's ledger, as a run's web tool is (paid-calls.ts bookedIn): each request holds its price there.
  const ledger = await toolLedger();
  const found = await bookedIn({ call: "test-call", paid: ledger }, () => searchFor(env, { query: "widgets delaware", n: 4 }));
  assert.equal(found.error, undefined, `the search ran: ${JSON.stringify(found).slice(0, 300)}`);
  assert.match(found.sift ?? "", /^jev ordered \d+ results by relevance/, `Jev ranked the results: sift ${JSON.stringify(found.sift)}`);
  assert.ok(gw.requests.length >= 1, "Jev was asked through the gateway");
  assert.deepEqual([...new Set(gw.requests.map((r) => `${r.path} ${r.bearer}`))], [`${SYSTEMONE_PATH} ${RUN_KEY}`], "every Jev request went to the gateway's TypeSafe route on the run's key");
  assert.ok(!JSON.stringify(found).includes(RUN_KEY), "the key is not in the answer");
  assert.match(jevWebWhy({ AGENT_MODEL_BASE_URL: gw.url }, "web_search"), /model gateway.*run's own model key/, "capabilities' why names the gateway and the run's key");
});

test("6. capabilities say Jev is available on a gateway server with no TypeSafe key, with a note naming the gateway's TypeSafe route and the run's key", () => {
  const server = { AGENT_MODEL_BASE_URL: "https://gateway.example/v1" };
  assert.equal(jevRoute(server), "gateway");
  const [jev] = decisionsOf(server);
  assert.equal(jev.available, true, JSON.stringify(jev));
  assert.match(jev.note ?? "", /https:\/\/gateway\.example\/typesafe\b/, "the gateway's TypeSafe route, its /v1 dropped");
  assert.match(jev.note ?? "", /run's own model key/);
  assert.equal(providerMissing(server, "jev"), undefined, "a workflow naming Jev is runnable");
  // Where the route does not apply: no gateway; OpenRouter's own host (its Jev route is its own); an OpenRouter key.
  assert.equal(jevRoute({}), undefined);
  assert.equal(decisionsOf({})[0].available, false);
  assert.equal(jevRoute({ AGENT_MODEL_BASE_URL: "https://openrouter.ai/api/v1" }), undefined);
  assert.equal(jevRoute({ ...server, OPENROUTER_API_KEY: OPENROUTER_KEY }), "openrouter", "the OpenRouter route stays as it is");
  assert.equal(jevRoute({ AGENT_MODEL_BASE_URL: "http://gateway.example/v1" }), undefined, "a gateway a key may not go to (http off loopback)");
});

test("7. a run whose own model key has no budget left at the gateway: its Jev decision fails in words, and nothing more is sent, on that key or any other", { timeout: 60_000 }, async (t) => {
  clearEnv(t);
  // Through the runner's real dispatch: a server that holds a gateway key of its own (in its environment and saved), and a
  // run whose own key the gateway refuses as LiteLLM does a key whose max_budget is spent.
  const gw = await gatewayFor(t, { exhausted: [RUN_KEY] });
  const { rows, journal } = await workflowRuns(t, { gw, env: { AGENT_MODEL_BASE_URL: `${gw.url}/v1`, AGENT_MODEL: MODEL, AGENT_MODEL_API_KEY: SERVER_KEY }, sealed: { AGENT_MODEL_API_KEY: SERVER_KEY }, runs: [{ id: "run-1", doc: "Certificate of incorporation of Acme, Inc.", key: RUN_KEY }] });
  assert.notEqual(rows["run-1"].state, "ended", "a Jev judge whose key has no budget left does not decide");
  const failed = journal.tasks.find((task) => task.kind === "agentrun.workflow")?.state?.outcome?.error;
  assert.match(failed?.message ?? "", /on this run's own model key \(model_key\), and the gateway refused it: that key has no budget left/, `the run's workflow failed in words: ${failed?.message}`);
  assert.equal(failed.detail?.code, "payment_required");
  assert.deepEqual(gw.requests.map((r) => [r.path, r.bearer]), [[SYSTEMONE_PATH, RUN_KEY]], "one request, on the run's own key, and none after the refusal: not the server's key, not again");
  assert.ok(!JSON.stringify(journal).includes(SERVER_KEY), "the server's key is not in the run's record");
  // The provider alone, for each status LiteLLM refuses a spent key with, on a claim environment that also holds the
  // server's gateway key. Under --faux every Jev request goes through the loopback-only fetch: a request to TypeSafe's
  // API, OpenRouter or any host but the gateway would show in `asked`.
  for (const [status, exhaustedError] of [[400], [429], [422, { type: "invalid_request_error", litellm_error_type: "budget_exceeded" }]]) {
    const spentGw = await gatewayFor(t, { exhausted: [RUN_KEY], exhaustedStatus: status, exhaustedError });
    asked.length = 0;
    const env = layJevRunKey({ AGENT_MODEL_BASE_URL: `${spentGw.url}/v1`, AGENT_MODEL_API_KEY: SERVER_KEY, [FAUX_ENV]: "1", [FAUX_JEV_ENV]: LOOPBACK_ONLY }, { origin: spentGw.url, key: () => RUN_KEY });
    const built = await decisionProvidersIn(env);
    await assert.rejects(built.providers.jev.decide({ label: "x", kind: "judge", state: {}, questions: QUESTION }, CTX()), (error) => error.code === "payment_required" && error.message === jevRunKeyBudgetSpent && error.status === status, `refused in words on a ${status}`);
    assert.deepEqual(spentGw.requests.map((r) => [r.path, r.bearer]), [[SYSTEMONE_PATH, RUN_KEY]], `${status}: one request, on the run's own key`);
    assert.deepEqual(asked, [`${spentGw.url}${SYSTEMONE_PATH}`], `${status}: no request to TypeSafe's API, OpenRouter or any other host`);
  }
});

test("8. a gateway's redirect is never followed: the run's key and the decision's state go to no other host", async (t) => {
  clearEnv(t);
  // Another host, as a redirect could name one: it must hear nothing.
  const elsewhere = await gatewayFor(t);
  const gw = await gatewayFor(t, { redirectTo: `${elsewhere.url}${SYSTEMONE_PATH}` });
  const env = layJevRunKey({ AGENT_MODEL_BASE_URL: `${gw.url}/v1` }, { origin: gw.url, key: () => RUN_KEY });
  const built = await decisionProvidersIn(env);
  await assert.rejects(built.providers.jev.decide({ label: "x", kind: "judge", state: { doc: "the run's state" }, questions: QUESTION }, CTX()), "the decision fails on the redirect");
  assert.deepEqual(gw.requests.map((r) => [r.path, r.bearer]), [[SYSTEMONE_PATH, RUN_KEY]], "the gateway was asked once");
  assert.deepEqual(elsewhere.requests, [], "the host the redirect named heard nothing: no key, no state");
});

test("9. a run handed its first model key after its web tools were made has its later searches ranked by Jev through the gateway, in the same Web", async (t) => {
  clearEnv(t);
  const gw = await gatewayFor(t, { keys: [RUN_KEY] });
  let now;
  const env = layJevRunKey({
    AGENT_MODEL_BASE_URL: `${gw.url}/v1`,
    [FAUX_ENV]: "1", [FAUX_JEV_ENV]: LOOPBACK_ONLY, AGENTRUN_SERVE_FAUX_PARALLEL: FAUX_PARALLEL, AGENTRUN_SERVE_FAUX_WEB: FAUX_WEB,
    PARALLEL_API_KEY: PARALLEL_KEY,
    [TOOL_PLANE_ENV]: JSON.stringify({ web_search: "parallel", web_fetch: "parallel" }),
  }, { origin: gw.url, key: () => now });
  const ledger = await toolLedger();
  const search = () => bookedIn({ call: "test-call", paid: ledger }, () => searchFor(env, { query: "widgets delaware", n: 4 }));
  const before = await search();
  assert.equal(before.error, undefined, JSON.stringify(before).slice(0, 300));
  assert.doesNotMatch(before.sift ?? "", /^jev /, "no key yet: the results are not ranked by Jev");
  assert.deepEqual(gw.requests, [], "and nothing was sent to the gateway");
  const web = webOf(env);
  now = RUN_KEY; // a message hands the run its first key
  const after = await search();
  assert.equal(webOf(env), web, "the same Web: its pages and holds are kept when the key comes");
  assert.match(after.sift ?? "", /^jev ordered \d+ results by relevance/, `ranked once the key came: sift ${JSON.stringify(after.sift)}`);
  assert.deepEqual([...new Set(gw.requests.map((r) => `${r.path} ${r.bearer}`))], [`${SYSTEMONE_PATH} ${RUN_KEY}`], "on the run's own key");
});

const OPERATOR = "operator-test-credential";
const hosted = (gw, route = "operator_gateway") => ({
  AGENTRUN_JEV_ROUTE: route, AGENTRUN_JEV_OPERATOR_KEY: OPERATOR, AGENT_MODEL_BASE_URL: gw.url + "/v1", AGENT_MODEL: MODEL,
  TYPESAFE_BASE_URL: gw.url, AGENT_MODEL_API_KEY: SERVER_KEY,
});

async function captureGateway(t) {
  const gw = await gatewayFor(t, { keys: [OPERATOR, RUN_KEY] });
  const send = globalThis.fetch;
  const transport = t.mock.method(globalThis, "fetch", (url, init) => send(gw.url + new URL(url).pathname, init));
  return { gw, transport };
}

for (const [name, base, forwards = false, direct] of [
  ["trailing dot", "https://api.typesafe.ai."],
  ["double trailing dot", "https://api.typesafe.ai.."],
  ["uppercase", "https://API.TYPESAFE.AI"],
  ["default port", "https://api.typesafe.ai:443"],
  ["userinfo", "https://user@api.typesafe.ai"],
  ["vendor subdomain", "https://any.sub.typesafe.ai"],
  ["vendor apex", "https://typesafe.ai"],
  ["dotted apex", "https://typesafe.ai."],
  ["invalid gateway", "bad URL"],
  ["empty base", ""],
  ["empty gateway host", "https://..."],
  ["single dot host", "https://."],
  ["gateway", "https://gateway.example", true],
  ["shared API and gateway host", "https://shared.example", true, "https://shared.example/api"],
  ["lookalike", "https://xtypesafe.ai", true],
  ["unrelated OpenRouter suffix", "https://notopenrouter.ai", true],
  ["IP gateway", undefined, true],
]) test(`hosted Jev gateway host: ${name}`, async t => {
  const { hostedJev } = await import("../dist/jev-operator.js");
  const { gw, transport } = await captureGateway(t);
  const gateway = base ?? gw.url;
  const binding = hostedJev({ ...hosted(gw), AGENT_MODEL_BASE_URL: gateway, TYPESAFE_BASE_URL: direct });
  await binding.provider?.decide({ label: "sample", kind: "judge", state: {}, questions: QUESTION }, CTX());
  assert.deepEqual(gw.requests.map(r => [r.path, r.bearer]), forwards ? [[SYSTEMONE_PATH, OPERATOR]] : []);
  assert.deepEqual(transport.mock.calls.map(c => String(c.arguments[0])), forwards ? [gateway + SYSTEMONE_PATH] : []);
  assert.equal(binding.route, forwards ? "operator_gateway" : "unavailable");
  if (!forwards) assert.equal(binding.guard, undefined);
});

for (const host of ["openrouter.ai", "OpenRouter.ai", "openrouter.ai.", "openrouter.ai..", "OPENROUTER.AI.",
  "openrouter.ai.example", "api.openrouter.ai", "API.OpenRouter.ai..", "WWW.OPENROUTER.AI."]) {
  test(`hosted Jev refuses an OpenRouter gateway at ${host}`, async t => {
    const { hostedJev } = await import("../dist/jev-operator.js");
    const { withRunModelKey } = await import("../dist/run-model-key.js");
    const { gw, transport } = await captureGateway(t);
    const origin = new URL("https://" + host).origin;
    const key = t.mock.fn(() => RUN_KEY);
    const env = withRunModelKey(hosted({ url: "https://" + host }), { origin, key });
    const binding = hostedJev(env);
    await binding.provider?.decide({ label: "sample", kind: "judge", state: {}, questions: QUESTION }, CTX());
    assert.deepEqual(gw.requests.map(r => r.bearer), [], "the gateway received no credentials");
    assert.equal(transport.mock.callCount(), 0);
    assert.equal(binding.route, "unavailable");
    assert.equal(binding.guard, undefined);
    assert.equal(key.mock.callCount(), 0);
    assert.equal(env.AGENT_MODEL_API_KEY, RUN_KEY);
  });
}

test("hosted Jev gateway host: web ranking cannot fall through a refused binding", async t => {
  const { jevWebOf } = await import("../dist/web-run.js");
  const { transport } = await captureGateway(t);
  const env = withJevRunKey(hosted({ url: "https://api.typesafe.ai." }), () => RUN_KEY);
  const web = jevWebOf(env);
  const decider = typeof web?.decider === "function" ? web.decider() : web?.decider;
  await decider?.judge("https://example.test", "Find the answer", ["passage"], CTX());
  assert.equal(transport.mock.callCount(), 0);
  assert.equal(web, undefined);
});

test("hosted Jev gateway host: a refused claim cannot lay a run key or send a decision", async t => {
  const { claimSecrets } = await import("../dist/runner/claim-secrets.js");
  const { transport } = await captureGateway(t);
  const origin = "https://api.typesafe.ai.";
  const env = hosted({ url: origin }, "run_gateway");
  const claim = await claimSecrets({ env, store: {} }, { kind: "agentic", body: { tools: ["web_fetch"] } }, { plane: { web_fetch: "kernel" } });
  layJevRunKey(claim, { origin, key: () => RUN_KEY });
  const jev = (await decisionProvidersIn(claim))?.providers.jev;
  await jev?.decide({ label: "sample", kind: "judge", state: {}, questions: QUESTION }, CTX());
  assert.equal(transport.mock.callCount(), 0);
  assert.equal(jevRunKeyOf(claim), undefined);
  assert.equal(jev, undefined);
});

test("hosted Jev gateway host: with the route unset only the run key reaches the exact API host", async t => {
  const { gw, transport } = await captureGateway(t);
  const origin = "https://api.typesafe.ai";
  const env = layJevRunKey({ AGENT_MODEL_BASE_URL: origin, AGENTRUN_JEV_OPERATOR_KEY: OPERATOR }, { origin, key: () => RUN_KEY });
  const decisions = await decisionProvidersIn(env);
  assert.ok(decisions?.providers.jev, "the run key must still reach the direct Jev provider with no hosted route");
  await decisions.providers.jev.decide({ label: "sample", kind: "judge", state: {}, questions: QUESTION }, CTX());
  assert.deepEqual(transport.mock.calls.map(c => String(c.arguments[0])), [origin + SYSTEMONE_PATH]);
  assert.deepEqual(gw.requests.map(r => r.bearer), [RUN_KEY]);
});

for (const route of ["operator_gateway", "run_gateway"]) test(`hosted Jev: ${route} selects the configured payer even with saved provider keys`, async t => {
  clearEnv(t);
  const { JEV_MODEL } = await import("@parcha/agentrun-web");
  const gw = await gatewayFor(t, { keys: [RUN_KEY, OPERATOR] });
  const env = hosted(gw, route);
  const sealed = { TYPESAFE_API_KEY: TYPESAFE_KEY, OPENROUTER_API_KEY: OPENROUTER_KEY };
  const { rows, journal } = await workflowRuns(t, { gw, env, sealed, runs: [
    { id: "run-1", doc: "first", key: RUN_KEY }, { id: "run-2", doc: "second" },
  ] });
  const operator = route === "operator_gateway";
  assert.equal(rows["run-1"].state, "ended");
  assert.equal(rows["run-2"].state === "ended", operator);
  assert.deepEqual(gw.requests.map(r => [r.path, r.bearer]), operator
    ? [[SYSTEMONE_PATH, OPERATOR], [SYSTEMONE_PATH, OPERATOR]] : [[SYSTEMONE_PATH, RUN_KEY]]);
  assert.deepEqual(gw.requests.map(r => r.model), gw.requests.map(() => JEV_MODEL));
  assert.ok(!JSON.stringify(journal).includes(OPERATOR));
  assert.match(decisionsOf(env)[0].note, operator ? /operator/i : /run's own/);
});

for (const route of ["operator_gateway", "run_gateway"]) test(`hosted Jev: ${route} runs jev-1.16.0 alone and refuses any other pin before sending, naming it`, async t => {
  clearEnv(t);
  const { JEV_MODEL } = await import("@parcha/agentrun-web");
  assert.equal(JEV_MODEL, "jev-1.16.0");
  const gw = await gatewayFor(t, { keys: [OPERATOR, RUN_KEY] });
  const env = hosted(gw, route);
  const runs = [{ id: "run-1", doc: "sample", key: RUN_KEY }];
  const offer = decisionsOf(env)[0];
  assert.deepEqual([offer.models, offer.closed], [[JEV_MODEL], true]);
  const { providers } = await decisionProvidersIn(withJevRunKey(hosted(gw, route), () => RUN_KEY));
  assert.deepEqual(providers.jev.capabilities.models, [JEV_MODEL]);
  for (const model of ["jev-1.14.0", "jev-1.14", "jev-latest", "jev-preview", "typesafe/jev-1.14"]) {
    const { rows, journal } = await workflowRuns(t, { gw, env, runs, model });
    assert.notEqual(rows["run-1"].state, "ended", model);
    assert.ok(JSON.stringify(journal).includes(`pins the model ${model}, which the decision provider jev does not answer with; it answers with ${JEV_MODEL}`), model);
    await assert.rejects(providers.jev.decide({ label: "x", kind: "judge", questions: QUESTION, state: {}, model }, CTX()),
      e => e.code === "invalid_request" && e.unsent && e.message.includes(JEV_MODEL), model);
    assert.deepEqual(gw.requests, [], model);
  }
  for (const model of [undefined, JEV_MODEL]) {
    const { rows } = await workflowRuns(t, { gw, env, runs, model });
    assert.equal(rows["run-1"].state, "ended");
  }
  assert.deepEqual(gw.requests.map(r => r.model), [JEV_MODEL, JEV_MODEL]);
});

test("zero operator Jev ceiling also stops in-process decisions and both routes' operator guards", async t => {
  clearEnv(t);
  const { hostedJev } = await import("../dist/jev-operator.js");
  const gw = await gatewayFor(t);
  for (const route of ["operator_gateway", "run_gateway"]) {
    const binding = hostedJev({ ...hosted(gw, route), AGENTRUN_JEV_OPERATOR_RUN_USD: "0.00" });
    await assert.rejects(binding.guard("https://example.test", 200, "Page", CTX()), { code: "operator_jev_ceiling", retryable: false });
    if (route === "operator_gateway") {
      await assert.rejects(binding.provider.decide({ label: "x", kind: "judge", questions: QUESTION, state: {} }, CTX()), { code: "payment_required", unsent: true });
    }
  }
  assert.equal(gw.requests.length, 0);
});

test("zero operator Jev ceiling leaves run-paid workflow decisions available", async t => {
  clearEnv(t);
  const gw = await gatewayFor(t, { keys: [RUN_KEY] });
  const env = { ...hosted(gw, "run_gateway"), AGENTRUN_JEV_OPERATOR_RUN_USD: "0" };
  const { rows } = await workflowRuns(t, { gw, env, runs: [{ id: "run-1", doc: "first", key: RUN_KEY }] });
  assert.equal(rows["run-1"].state, "ended");
  assert.deepEqual(gw.requests.map(r => r.bearer), [RUN_KEY]);
});

test("the beside runner binds the operator transport to this start's faux switches only", async t => {
  clearEnv(t);
  const { besideRunEnv } = await import("../dist/runner/main.js");
  const gw = await gatewayFor(t);
  const switches = { [FAUX_ENV]: "1", [FAUX_JEV_ENV]: LOOPBACK_ONLY };
  const decide = async env => (await decisionProvidersIn(env)).providers.jev.decide({ label: "x", kind: "judge", questions: QUESTION, state: {} }, CTX());
  const n = asked.length;
  await decide(besideRunEnv(hosted(gw), switches));
  assert.equal(asked.length, n + 1);
  await decide(besideRunEnv({ ...hosted(gw), ...switches }, {}));
  assert.equal(asked.length, n + 1);
  await assert.rejects(decide(besideRunEnv(hosted(gw), { [FAUX_ENV]: "1" })));
  assert.equal(gw.requests.length, 2);
});

for (const exhaustedStatus of [400, 429]) test(`a ${exhaustedStatus} gateway budget refusal keeps the sent state on the failed decision`, async t => {
  clearEnv(t);
  const gw = await gatewayFor(t, { exhausted: [OPERATOR], exhaustedStatus });
  const doc = "a".repeat(64000);
  const { runWorkflow, judgeFromProvider } = await import("@parcha/agentrun-dsl");
  const decisionProviders = await decisionProvidersIn(hosted(gw));
  const receipts = [];
  await assert.rejects(runWorkflow(FLOW, { doc }, {
    decisionProviders, runJudge: judgeFromProvider(decisionProviders.providers.jev),
    recordDecision: async receipt => { receipts.push(receipt); },
  }));
  assert.equal(gw.requests.length, 1);
  assert.ok(gw.requests[0].doc.length < doc.length);
  assert.equal(receipts[0].status, "failed");
  assert.equal(receipts[0].state_cut[0].bytes, doc.length);
  assert.equal(receipts[0].state_cut[0].sent_bytes, gw.requests[0].doc.length);
});

test("hosted Jev: missing or invalid operator settings cannot select a saved vendor or run key", async t => {
  const { pageGuardStatus, decisionKeysFor } = await import("../dist/decisions.js");
  const { withSavedGateway } = await import("../dist/model-gateway.js");
  const gw = await gatewayFor(t);
  const env = { ...hosted(gw), TYPESAFE_API_KEY: TYPESAFE_KEY, OPENROUTER_API_KEY: OPENROUTER_KEY };
  for (const bad of [
    { AGENTRUN_JEV_OPERATOR_KEY: " " }, { AGENTRUN_JEV_ROUTE: "typo" },
    { AGENT_MODEL_BASE_URL: "https://api.typesafe.ai" }, { AGENT_MODEL_BASE_URL: "https://openrouter.ai" }, { AGENT_MODEL_BASE_URL: "http://remote.example" },
    { AGENT_MODEL_BASE_URL: undefined },
  ]) {
    const config = withSavedGateway({ ...env, ...bad }, { base_url: gw.url, models: {} });
    assert.equal(pageGuardStatus(config).route, "unavailable");
    assert.equal(decisionsOf(config)[0].available, false);
    assert.ok(providerMissing(config, "jev"));
    assert.deepEqual(decisionKeysFor(config, { providers: ["jev"], parallelWeb: false, jevWeb: true }), {});
    assert.equal((await decisionProvidersIn(config))?.providers.jev, undefined);
  }
  const { checkKey } = await import("../dist/key-check.js");
  const probes = [];
  const probe = async url => { probes.push(url); return new Response(null, { status: 200 }); };
  const row = { id: "typesafe", label: "Jev" };
  const direct = { TYPESAFE_BASE_URL: "https://direct.example" };
  assert.equal((await checkKey(row, TYPESAFE_KEY, { ...env, ...direct }, probe)).state, "not_checked");
  assert.deepEqual(probes, []);
  assert.equal((await checkKey(row, TYPESAFE_KEY, direct, probe)).state, "accepted");
  assert.deepEqual(probes, [direct.TYPESAFE_BASE_URL + "/v1/models"]);
  assert.deepEqual(gw.requests, []);
});

test("hosted Jev: operator calls ignore a run key and ambient bases, never follow redirects or retry another payer", async t => {
  const target = await gatewayFor(t);
  const { JEV_MODEL } = await import("@parcha/agentrun-web");
  for (const options of [{ redirectTo: target.url }, { exhausted: [OPERATOR] }, { keys: [RUN_KEY] }, {}]) {
    const gw = await gatewayFor(t, options);
    const env = withJevRunKey({ ...hosted(gw), TYPESAFE_BASE_URL: target.url, OPENROUTER_API_KEY: OPENROUTER_KEY, AGENTRUN_SERVE_FAUX_OPENROUTER: LOOPBACK_ONLY,
      [FAUX_ENV]: "1", [FAUX_JEV_ENV]: LOOPBACK_ONLY }, () => RUN_KEY);
    const { providers } = await decisionProvidersIn(env);
    const request = { label: "x", kind: "judge", state: {}, questions: QUESTION };
    const result = providers.jev.decide(request, CTX());
    if (Object.keys(options).length) await assert.rejects(result);
    else assert.equal((await result).model, JEV_MODEL);
    assert.deepEqual(gw.requests.map(r => [r.path, r.bearer]), [[SYSTEMONE_PATH, OPERATOR]]);
    await assert.rejects(providers.openrouter.decide({ ...request, model: "typesafe/jev-latest" }, CTX()),
      e => e.code === "configuration" && e.unsent);
  }
  assert.deepEqual(target.requests, []);
});

for (const [status, code] of [[400, "payment_required"], [429, "payment_required"], [429, "rate_limited"]]) {
  test(`hosted Jev: the operator reports ${code} on a gateway ${status}`, async t => {
    const gw = await gatewayFor(t, code === "rate_limited" ? { rateLimited: true } : { exhausted: [OPERATOR], exhaustedStatus: status });
    const { providers } = await decisionProvidersIn({ ...hosted(gw), [FAUX_ENV]: "1", [FAUX_JEV_ENV]: LOOPBACK_ONLY });
    await assert.rejects(providers.jev.decide({ label: "sample", kind: "judge", state: {}, questions: QUESTION }, CTX()), { code, status });
    assert.deepEqual(gw.requests.map(r => r.bearer), [OPERATOR]);
  });
}

test("hosted Jev: only the runner holds the operator key and a child can use its bound judge", async t => {
  const { claimSecrets } = await import("../dist/runner/claim-secrets.js");
  const { SECRET_NAMES } = await import("../dist/secrets.js");
  const { runEnv } = await import("../dist/runner/run-env.js");
  const gw = await gatewayFor(t, { keys: [OPERATOR] });
  const env = runEnv(hosted(gw));
  assert.ok(SECRET_NAMES.includes("AGENTRUN_JEV_OPERATOR_KEY"));
  const claim = await claimSecrets({ env, store: {} }, { kind: "agentic", body: { tools: ["web_fetch"] } }, { plane: { web_fetch: "kernel" } });
  for (const view of [env, claim]) {
    assert.equal(view.AGENTRUN_JEV_OPERATOR_KEY, undefined);
    assert.ok(!JSON.stringify(view).includes(OPERATOR));
  }
  const { duplexPair } = await import("node:stream");
  const { Channel } = await import("../dist/runner/run-channel.js");
  const { hostedJev } = await import("../dist/jev-operator.js");
  const { childDeps } = await import("../dist/runner/run-child-deps.js");
  const { harnessLogTo } = await import("../dist/harness-log-sink.js");
  const { RUN_SECRETS } = await import("../dist/run-secrets.js");
  assert.ok(!RUN_SECRETS.includes("AGENTRUN_JEV_OPERATOR_KEY"));
  t.after(() => harnessLogTo(undefined));
  const [a, b] = duplexPair();
  const runner = new Channel(a);
  const child = new Channel(b);
  t.after(() => { child.close(); runner.close(); });
  runner.expose("runner", () => hostedJev({ ...claim, AGENT_MODEL_BASE_URL: "http://127.0.0.1:1" }));
  const judge = await child.remote("runner").judge();
  assert.ok(!JSON.stringify(judge).includes(OPERATOR));
  const deps = childDeps({ jev: judge }, {}, {}, {}, child);
  assert.equal(deps.env.AGENTRUN_JEV_OPERATOR_KEY, undefined);
  const registry = await decisionProvidersIn(deps.env);
  const doc = "x".repeat(64_000);
  await registry.providers.jev.decide({ label: "x", kind: "judge", state: { doc }, questions: QUESTION }, CTX());
  assert.deepEqual(gw.requests.map(r => r.bearer), [OPERATOR]);
  assert.ok(gw.requests[0].doc.length < doc.length, "the gateway accepts only standard context");
});

/** Only the host holding the claim can issue a ranking handle. */
async function bindRanking(t, env) {
  const { bindJev, hostedJev } = await import("../dist/jev-operator.js");
  const { heldJev } = await import("../dist/runner/held-jev.js");
  const { runnerLedger } = await import("../dist/runner/runner-ledger.js");
  const { storeOn } = await import("./store-helpers.mjs");
  const { store } = await storeOn(t);
  await store.agents.create({ id: "agent", name: "Search" }, { id: "rev", kind: "agentic", body: { instructions: "Search.", tools: ["web_search"] } });
  await store.runs.create({ id: "run", agentId: "agent", revisionId: "rev" });
  const claim = await store.claim("run", "runner");
  const host = heldJev(hostedJev(env), store, claim, env, runnerLedger(store, claim, 1), () => {}, async tool => tool === "web_search");
  return bindJev(env, host.child);
}

test("hosted Jev: ranking uses only the selected account across key changes and still records its fee", async t => {
  const { paidBookings } = await import("./support.mjs");
  for (const route of ["operator_gateway", "run_gateway"]) {
    const gw = await gatewayFor(t, { keys: [OPERATOR, RUN_KEY, "next-run-key"] });
    let key;
    const env = layJevRunKey({
      ...hosted(gw, route), [FAUX_ENV]: "1", [FAUX_JEV_ENV]: LOOPBACK_ONLY, AGENTRUN_SERVE_FAUX_PARALLEL: FAUX_PARALLEL,
      AGENTRUN_SERVE_FAUX_WEB: FAUX_WEB, TYPESAFE_API_KEY: TYPESAFE_KEY, PARALLEL_API_KEY: PARALLEL_KEY,
      // The page check of the results is the operator's on either route, so it is off where only ranking is read.
      [TOOL_PLANE_ENV]: JSON.stringify({ web_search: "parallel" }), AGENTRUN_PAGE_GUARD: "off",
    }, { origin: gw.url, key: () => key });
    if (route === "operator_gateway") await bindRanking(t, env);
    for (key of [undefined, RUN_KEY, "next-run-key"]) {
      const ledger = await toolLedger();
      const payer = route === "operator_gateway" ? OPERATOR : key;
      const start = gw.requests.length;
      const found = await bookedIn({ call: "rank", paid: ledger }, () => searchFor(env, { query: "widgets delaware", n: 4 }));
      assert.equal(found.error, undefined);
      assert.equal(/^jev ordered/.test(found.sift ?? ""), Boolean(payer));
      assert.deepEqual([...new Set(gw.requests.slice(start).map(r => r.bearer))], payer ? [payer] : []);
      assert.equal(paidBookings(await ledger.records()).some(r => r.charged_by === (route === "operator_gateway" ? "typesafe" : "jev") && r.kind === "agentrun.tool_cost"), Boolean(payer));
    }
  }
});

for (const absorbed of ["", "typesafe"]) test(`isolated operator workflow keeps the direct route's customer total (absorbed=${absorbed})`, async t => {
  const gw = await gatewayFor(t);
  const run = async overrides => {
    const isolated = [];
    const env = { PATH: process.env.PATH, AGENTRUN_ABSORBED_PROVIDERS: absorbed, ...overrides };
    const { rows, store } = await workflowRuns(t, { gw, env, isolated, runs: [{ id: "run-1", doc: "sample", cap: 1 }] });
    const row = rows["run-1"];
    assert.equal(row.state, "ended", row.summary ?? isolated.slice(-8).join("\n"));
    // The row includes absorbed charges. Read the decision session as the run cap does as well.
    const { sessionSpendOf } = await import("@parcha/agentrun-kernel");
    const { DECISION_SESSION } = await import("@parcha/agentrun-kernel/kernel/cap");
    const { withoutAbsorbed } = await import("../dist/runner/adapter-loop.js");
    const { absorbedProviders } = await import("../dist/absorbed.js");
    const { journalSessions } = await import("../dist/runner/sessions.js");
    const { createRegistry, Harness } = await import("@earendil-works/pi-durable");
    const { createModels } = await import("@earendil-works/pi-ai/models");
    const journal = store.journal({ runId: "run-1", runner: "reader", epoch: row.epoch, until: 0, from: row.state });
    const reader = await Harness.open(journal, { models: createModels(), registry: createRegistry() }, BACKGROUND_CONTEXT);
    try {
      const records = await journalSessions(reader, BACKGROUND_CONTEXT, store).read(DECISION_SESSION);
      assert.equal(records.filter(r => r.kind === "runner.request").length, 1);
      const counted = sessionSpendOf(withoutAbsorbed(records, absorbedProviders(env))).spentUsd;
      assert.equal(counted, absorbed ? 0 : 0.00000504);
      return { counted, gross: row.costUsd };
    } finally {
      await reader.close(BACKGROUND_CONTEXT);
    }
  };
  const { CANARY } = await import("./fixtures/faux-jev.mjs");
  const direct = await run({ TYPESAFE_API_KEY: CANARY, [FAUX_ENV]: new URL("./fixtures/faux-model.mjs", import.meta.url).pathname, [FAUX_JEV_ENV]: new URL("./fixtures/faux-jev.mjs", import.meta.url).pathname });
  const via = await run({ ...hosted(gw), TYPESAFE_BASE_URL: undefined });
  assert.deepEqual(gw.requests.map(r => r.bearer), [OPERATOR]);
  assert.deepEqual(via, direct);
});

test("the operator ceiling fails a decision before dispatch", async t => {
  const gw = await gatewayFor(t);
  const env = { ...hosted(gw), TYPESAFE_BASE_URL: undefined, AGENTRUN_JEV_OPERATOR_RUN_USD: "0.000001" };
  const { rows, journal } = await workflowRuns(t, { gw, env, isolated: [], runs: [{ id: "run-1", doc: "sample" }] });
  assert.equal(rows["run-1"].state, "failed");
  assert.match(JSON.stringify(journal), /operator.*ceiling/i);
  assert.deepEqual(gw.requests, []);
});

test("an operator ranking refusal returns no unsifted hits", async t => {
  const gw = await gatewayFor(t, { exhausted: [OPERATOR] });
  const env = { ...hosted(gw), [FAUX_ENV]: "1", [FAUX_JEV_ENV]: LOOPBACK_ONLY, AGENTRUN_SERVE_FAUX_PARALLEL: FAUX_PARALLEL,
    PARALLEL_API_KEY: PARALLEL_KEY, [TOOL_PLANE_ENV]: JSON.stringify({ web_search: "parallel" }) };
  await bindRanking(t, env);
  const found = await bookedIn({ call: "rank", paid: await toolLedger() }, () => searchFor(env, { query: "widgets delaware", n: 4 }));
  assert.equal(gw.requests.length, 1);
  assert.match(found.error, /ranking/i);
  assert.equal(found.results, undefined);
});

test("operator decision usage: a workflow's unpriced receipt counts only once", async t => {
  const gw = await gatewayFor(t, { omitUsage: true });
  const env = { PATH: process.env.PATH, ...hosted(gw), TYPESAFE_BASE_URL: undefined };
  const { store } = await workflowRuns(t, { gw, env, isolated: [], runs: [{ id: "run-1", doc: "sample", cap: 1 }] });
  const { runUsageOverStore } = await import("../dist/run-usage.js");
  const usage = await runUsageOverStore(store, "run-1");
  assert.equal(gw.requests.length, 1);
  assert.deepEqual(usage.total, { usd: null, so_far_usd: 0, unpriced: 1 });
  assert.equal(usage.lines.length, 1);
  assert.equal(usage.lines[0].requests, 1);
});

for (const absorbed of ["", "typesafe"]) test(`three workflow decisions still appear once in usage (absorbed=${absorbed})`, async t => {
  const gw = await gatewayFor(t, { cost: 0.01 });
  const env = { PATH: process.env.PATH, AGENTRUN_ABSORBED_PROVIDERS: absorbed, ...hosted(gw), TYPESAFE_BASE_URL: undefined };
  const { store, rows } = await workflowRuns(t, { gw, env, isolated: [], triple: true, runs: [{ id: "run-1", doc: "sample", cap: 1 }] });
  assert.equal(rows["run-1"].state, "ended", rows["run-1"].summary);
  assert.equal(gw.requests.length, 3);
  const { runUsageOverStore } = await import("../dist/run-usage.js");
  const usage = await runUsageOverStore(store, "run-1");
  assert.equal(usage.total.usd, 0.03, JSON.stringify(usage.lines));
  assert.equal(usage.lines.length, 1);
  const [line] = usage.lines;
  assert.deepEqual([line.charged_by, line.requests, line.usd, line.billable], ["typesafe", 3, 0.03, !absorbed]);
});

test("a workflow with room for exactly one Jev hold does not reserve the same decision twice", async t => {
  const gw = await gatewayFor(t);
  const env = { PATH: process.env.PATH, ...hosted(gw), TYPESAFE_BASE_URL: undefined };
  const { rows, journal } = await workflowRuns(t, { gw, env, isolated: [], runs: [{ id: "run-1", doc: "sample", cap: 0.000006 }] });
  assert.equal(gw.requests.length, 1, rows["run-1"].summary);
  assert.equal(rows["run-1"].state, "ended");
  assert.equal(journal.entries.find(e => e.kind === "runner.request").data.charged_by, "typesafe");
});

for (const placement of ["documents", "login", "child"]) test(`operator decisions share the run ceiling on ${placement}`, async t => {
  const gw = await gatewayFor(t, { cost: 0.01 });
  const env = { ...hosted(gw), TYPESAFE_BASE_URL: undefined, PATH: process.env.PATH, AGENTRUN_JEV_OPERATOR_RUN_USD: "0.01" };
  const { rows, store, journal } = await workflowRuns(t, { gw, env, isolated: [], placement, triple: true, runs: [{ id: "run-1", doc: "sample" }] });
  assert.equal(gw.requests.length, 1, rows["run-1"].summary);
  assert.equal(rows["run-1"].state, "failed");
  assert.match(JSON.stringify(journal), /operator.*ceiling/i);
  const allowance = await store.settings.get("runner-jev.run-1");
  assert.equal(allowance.spent, 10000);
  if (placement !== "child") assert.equal(allowance.decisions, undefined, "only the journal records local usage");
  if (placement !== "child") assert.equal(allowance.local?.[0].usd, 0.01);
  const { runUsageOverStore } = await import("../dist/run-usage.js");
  const usage = await runUsageOverStore(store, "run-1");
  assert.equal(usage.total.usd, 0.01);
  assert.equal(usage.lines.filter(line => line.usd > 0).length, 1);
});

for (const model of ["jev-1.16.0", undefined, "jev-1.14.0"]) test(`document judge on the operator route uses ${model ?? "the default"} under the claim allowance`, async t => {
  clearEnv(t);
  const gw = await gatewayFor(t, { keys: [OPERATOR], cost: 0.01 });
  const env = { ...hosted(gw), TYPESAFE_BASE_URL: undefined, PATH: process.env.PATH, AGENTRUN_JEV_OPERATOR_RUN_USD: "0.01" };
  const { rows, store, journal } = await workflowRuns(t, { gw, env, model, isolated: [], placement: "documents", runs: [{ id: "run-1", doc: "sample" }] });
  const allowance = await store.settings.get("runner-jev.run-1");
  if (model === "jev-1.14.0") {
    assert.deepEqual(gw.requests, []);
    assert.match(JSON.stringify(journal), /pins the model jev-1\.14\.0/);
    assert.equal(allowance, undefined);
    return;
  }
  assert.deepEqual(gw.requests.map(r => r.model), [model ?? "jev-1.16.0"]);
  assert.equal(rows["run-1"].state, "ended");
  assert.equal(allowance.spent, 10_000);
  assert.equal(allowance.decisions, undefined);
});

async function readJobCost(store) {
  const { runReadRoutes } = await import("../dist/routes/run-read.js");
  const { runRead } = runReadRoutes({ ctx: BACKGROUND_CONTEXT, readSources: { store }, runReadDepsFor: () => ({ origin: "", serverSecrets: () => [] }),
    learning: "off", learningShown: async () => ({ name: x => x }) });
  return (await runRead("run-1", "")).cost;
}

for (const [placement, absorbed, bill, infra] of [
  ["documents", "typesafe", 0, 0],
  ["documents", "parallel,typesafe", 0, 0],
  ["documents", "parallel", 0.01, 0],
  ["documents", "", 0.01, 0],
  ["child", "typesafe", 0, 0.01],
]) test(`operator decision payer on ${placement} (absorbed=${absorbed})`, async t => {
  clearEnv(t);
  const gw = await gatewayFor(t, { cost: 0.01, keys: [OPERATOR] });
  const env = { ...hosted(gw), TYPESAFE_BASE_URL: undefined, PATH: process.env.PATH, AGENTRUN_ABSORBED_PROVIDERS: absorbed };
  const { rows, store, journal } = await workflowRuns(t, { gw, env, isolated: [], placement, runs: [{ id: "run-1", doc: "sample", cap: 1 }] });
  assert.equal(gw.requests.length, 1, rows["run-1"].summary);
  assert.equal(rows["run-1"].state, "ended");
  if (placement === "documents") {
    assert.deepEqual(journal.entries.filter(e => e.kind === "runner.turn").map(e => e.data.usd), [bill]);
    assert.equal(rows["run-1"].costUsd, bill);
  }
  const { runUsageOverStore } = await import("../dist/run-usage.js");
  const { paidPartsOverStore } = await import("../dist/store-view.js");
  const cost = await readJobCost(store);
  const usage = await runUsageOverStore(store, "run-1");
  assert.deepEqual(usage.lines.map(line => [line.usd, line.requests]), [[bill + infra, 1]]);
  if (bill + infra > 0) assert.equal(usage.lines[0].billable, bill > 0);
  assert.equal((await paidPartsOverStore(store, "run-1")).absorbed_usd, infra);
  assert.deepEqual([cost.usd, cost.billable_usd, cost.learning_spend.bill_usd], [bill + infra, bill, bill]);
});

async function absorbedWorkflow(t, { gateway, run, triple, ceiling } = {}) {
  clearEnv(t);
  const gw = await gatewayFor(t, { keys: [OPERATOR], cost: 0.01, ...gateway });
  const env = { ...hosted(gw), TYPESAFE_BASE_URL: undefined, PATH: process.env.PATH,
    AGENTRUN_ABSORBED_PROVIDERS: "jev,typesafe", AGENTRUN_JEV_OPERATOR_RUN_USD: ceiling };
  const result = await workflowRuns(t, { gw, env, isolated: [], placement: "documents", triple,
    runs: [{ id: "run-1", doc: "sample", ...run }] });
  return { ...result, gw, row: result.rows["run-1"], allowance: await result.store.settings.get("runner-jev.run-1") };
}

for (const run of [
  { cap: 0.000001 },
  { cap: 0.000002, limits: { time_usd: 0, other_usd: 0.000001, allowances: [{ provider: "typesafe", usd: 0.000001 }] } },
]) test(`absorbed local decisions leave the next request its full ${run.limits ? "allowance" : "cap"}`, async t => {
  const { row, gw, journal } = await absorbedWorkflow(t, { run, triple: true });
  assert.equal(gw.requests.length, 3, row.summary);
  assert.equal(row.state, "ended");
  const requests = journal.entries.filter(e => e.kind === "runner.request");
  assert.deepEqual(requests.map(e => e.data.heldUsd), [0, 0, 0]);
  assert.deepEqual(journal.entries.filter(e => e.kind === "runner.turn").map(e => e.data.usd), [0, 0, 0]);
});

test("cancelling a workflow during an operator-paid decision leaves cap spend and usage at zero", async t => {
  const { runUsageOverStore } = await import("../dist/run-usage.js");
  const { row, store, journal, gw } = await absorbedWorkflow(t, {
    gateway: { hold: () => true }, run: { stopOnDispatch: true, cap: 0.000001 },
  });
  assert.equal(gw.requests.length, 1);
  assert.equal(row.state, "stopped");
  assert.deepEqual(journal.entries.filter(e => e.kind === "runner.request").map(e => e.data.heldUsd), [0]);
  assert.deepEqual(journal.entries.filter(e => e.kind === "runner.turn").map(e => e.data.usd), [0]);
  assert.equal(row.costUsd, 0);
  const usage = await runUsageOverStore(store, "run-1");
  assert.deepEqual(usage.lines.map(line => [line.usd, line.unpriced ?? 0]), [[0, 0]]);
  assert.equal(usage.total.usd, 0);
});

// Answer validation precedes usage validation. A missing answer leaves the operator price unknown.
const rejectedAnswer = { observe: body => { body.questions = {}; } };

for (const [status, gateway] of [["answered", {}], ["failed", rejectedAnswer]]) {
  test(`absorbed local receipt keeps an explicit zero when ${status}`, async t => {
    const { row, store, journal, gw } = await absorbedWorkflow(t, { gateway });
    const { decisionsOverStore } = await import("../dist/store-reads/decisions.js");
    const receipts = await decisionsOverStore(store, "run-1", BACKGROUND_CONTEXT);
    assert.deepEqual(receipts.map(r => [r.status, r.cost_usd]), [[status, 0]]);
    assert.equal(gw.requests.length, 1);
    assert.equal(row.state, status === "answered" ? "ended" : "failed");
    assert.deepEqual(journal.entries.filter(e => e.kind === "runner.turn").map(e => e.data.usd), [0]);
    assert.equal(row.costUsd, 0);
    const cost = await readJobCost(store);
    assert.deepEqual([cost.usd, cost.billable_usd, cost.learning_spend.bill_usd], [0, 0, 0]);
  });
}

for (const [name, gateway] of [
  ["priced answer", {}],
  ["rejected answer", rejectedAnswer],
  ["missing price", { omitUsage: true }],
]) test(`operator allowance retains the local cost for a ${name}`, async t => {
  const { gw, allowance, row } = await absorbedWorkflow(t, { gateway });
  assert.equal(gw.requests.length, 1, row.summary);
  assert.equal(row.state, gateway === rejectedAnswer ? "failed" : "ended");
  const unknown = gateway.omitUsage || gateway === rejectedAnswer;
  assert.equal(allowance.spent, unknown ? 6 : 10000);
  assert.deepEqual(allowance.local.map(r => r.operatorUsd), [unknown ? null : 0.01]);
  assert.equal(allowance.decisions, undefined, "the journal is the only source of run usage");
  assert.deepEqual(allowance.local.map(r => r.usd), [0]);
});

test("operator allowance stops absorbed decisions independently of the run cap", async t => {
  const { gw, row, journal, allowance } = await absorbedWorkflow(t, { triple: true, ceiling: "0.01", run: { cap: 1 } });
  assert.equal(gw.requests.length, 1, row.summary);
  assert.equal(row.state, "failed");
  assert.match(JSON.stringify(journal), /operator.*ceiling/i);
  assert.equal(allowance.spent, 10000);
  assert.deepEqual(allowance.local.map(r => r.usd), [0]);
  assert.equal(row.costUsd, 0);
});

for (const [name, gateway] of [["answered", {}], ["failed", rejectedAnswer], ["unpriced", { omitUsage: true }]]) {
  test(`absorbed local decision leaves aggregate tool and harness prices unchanged when ${name}`, async t => {
    const { gw, row, store } = await absorbedWorkflow(t, { gateway });
    assert.equal(gw.requests.length, 1, row.summary);
    const cost = await readJobCost(store);
    const { paidPartsOverStore } = await import("../dist/store-view.js");
    const parts = await paidPartsOverStore(store, "run-1");
    assert.equal(parts.tools_usd, 0);
    assert.equal(cost.tools_usd, 0);
    assert.equal(cost.all_in_usd, 0);
    assert.equal(cost.billable_usd, 0);
    assert.equal(cost.learning_spend.bill_usd, 0);
    assert.equal(row.costUsd, 0);
  });
}

test(`absorbed local decision owes zero at the usage endpoint and leaves run-other unchanged (store=${onPostgres ? "postgres" : "sqlite"})`, async t => {
  clearEnv(t);
  if (onPostgres) {
    const schema = await freshSchema();
    atTestEnd(() => dropSchema(schema));
    withEnv(t, { AGENTRUN_STORE_URL: PG_URL, AGENTRUN_STORE_SCHEMA: schema });
  }
  const service = await serve(t, { runner: false, log: () => {} });
  const { api, store } = service;
  assert.equal(store.where.startsWith("postgres:"), onPostgres);
  const usage = async id => {
    const response = await api("GET", `/runs/${id}/usage`);
    assert.equal(response.status, 200);
    assert.equal(response.body.run_id, id);
    assert.equal(response.body.reason, null);
    return response.body;
  };

  // A positive charge in the same store makes accidental cross-run updates visible.
  const { openToolSession } = await import("./tool-admission-support.mjs");
  const { runUsageOverStore } = await import("../dist/run-usage.js");
  const other = "run-other";
  await store.runs.createInline({
    agent: { id: "other-agent", name: "Other", ref: "example:other" },
    revision: { id: "other-rev", version: "1", kind: "agentic", body: { instructions: "Read." } },
    run: { id: other }, launch: { body: { title: "Other", input: { content: "Read." } } },
  });
  const claim = await store.claim(other, "other-runner", { leaseMs: 60000 });
  const session = await openToolSession(store, other, claim.epoch, claim.runner);
  try {
    await session.paid.admit({ id: "tool", name: "example", tool: "job", chargedBy: "example", holdUsd: 0.02, basis: "quoted" });
    await session.paid.settle("tool", 0.02);
  } finally { await session.close(); }
  await store.runs.update(claim, { state: "ended", costUsd: 0.02 });
  await store.release(claim);
  const before = await usage(other);
  assert.equal(before.total.usd, 0.02);
  // An ended run can have a cached response. Check its uncached store read too.
  const persisted = await runUsageOverStore(store, other);
  assert.equal(persisted.total.usd, 0.02);

  const gw = await gatewayFor(t, { keys: [OPERATOR], cost: 0.01 });
  const env = { ...hosted(gw), TYPESAFE_BASE_URL: undefined, PATH: process.env.PATH, AGENTRUN_ABSORBED_PROVIDERS: "jev,typesafe" };
  assert.equal(await store.settings.get("runner-jev.run-1"), undefined);
  try {
    const { rows } = await workflowRuns(t, { service, gw, env, isolated: [], placement: "documents", runs: [{ id: "run-1", doc: "sample" }] });
    assert.equal(rows["run-1"].state, "ended", rows["run-1"].summary);
    assert.equal(gw.requests.length, 1);
    const allowance = await store.settings.get("runner-jev.run-1");
    assert.equal(allowance.spent, 10000);
    assert.deepEqual(allowance.local.map(r => [r.operatorUsd, r.usd]), [[0.01, 0]]);
    const result = await usage("run-1");
    const owed = result.lines.filter(line => line.billable).reduce((sum, line) => sum + line.usd, 0);
    assert.equal(owed, 0, "run-1 owes no billable usage");
    assert.equal(result.total.usd, 0, "the operator price is absent even as a nonbillable residual");
    assert.deepEqual(result.lines.map(line => [line.meter, line.requests, line.usd]), [["tokens", 1, 0]]);
    assert.equal((await api("GET", "/runs/run-1")).body.cost.billable_usd, 0);
    assert.equal(rows["run-1"].costUsd, 0);
    assert.deepEqual(await usage(other), before);
    assert.deepEqual(await runUsageOverStore(store, other), persisted);
  } finally { await service.runner?.close(); }
});
