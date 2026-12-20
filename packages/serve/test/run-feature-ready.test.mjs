// Turn budgets are offered only when they can be kept. With AGENTRUN_TURN_BUDGET_V1 on, a host-scoped start is held to
// its turn budget or not started: live usage on, the operator's usage adapters running, and every live runner a release
// that holds a turn budget (TURN_BUDGET_FLOOR), else 503 and nothing is made. A ready start pins live_usage_v1 and
// turn_budget_v1 together, readiness is read again at each start and each capabilities read, and with the switch off
// nothing here is consulted. No key, no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, answered, flowAgent, serve, withEnv } from "./support.mjs";

const { scopedRunFeatures, turnBudgetUnready, TURN_FEATURES } = await import("../dist/run-feature-ready.js");
const { knowsTurnBudget, TURN_BUDGET_FLOOR } = await import("../dist/runner/presence.js");
const { prepareLaunch } = await import("../dist/runs-over-store.js");
const { RUNNER_STALE_MS } = await import("../dist/store/store.js");
const { spendBound } = await import("../dist/run-launch.js");
const { claimMetering } = await import("../dist/runner/mcp-run.js");

const SERVER = "0.1.0-beta.83";
const row = (runner, version, refused = null) => ({ runner, incarnation: runner + "-1", refused, host: null, port: null, seenAt: Date.now(), version, slots: 1 });
const runnersOf = (rows) => ({ live: async () => rows });
const ON = { live_usage_v1: true, turn_budget_v1: true };
const ready = (rows, extra = {}) => ({ coverage: true, switches: ON, runners: runnersOf(rows), build: SERVER, ...extra });
const notReady = { code: "unavailable" };

test("the floor is the first release whose runners hold a turn budget, by the release rule", () => {
  assert.equal(TURN_BUDGET_FLOOR, "0.1.0-beta.1095");
  assert.equal(knowsTurnBudget("0.1.0-beta.1095", SERVER), true);
  assert.equal(knowsTurnBudget("0.1.0-beta.1094", SERVER), false);
  // The newest release when this change landed, and the floor before it: neither refuses a decision on a model with no
  // price where it would spend.
  assert.equal(knowsTurnBudget("0.1.0-beta.1093", SERVER), false);
  assert.equal(knowsTurnBudget("0.1.0-beta.1040", SERVER), false);
  // A release with the live time sampler but without spend-bound metering of an uncapped protected run.
  assert.equal(knowsTurnBudget("0.1.0-beta.1033", SERVER), false);
  assert.equal(knowsTurnBudget("0.1.0-beta.1012", SERVER), false);
  // The release before the live time sampler can't read a protected turn at all.
  assert.equal(knowsTurnBudget("0.1.0-beta.1011", SERVER), false);
  assert.equal(knowsTurnBudget("0.1.0-beta.989", SERVER), false);
  assert.equal(knowsTurnBudget("0.1.0-beta.988", SERVER), false);
  assert.equal(knowsTurnBudget(null, SERVER), false);
  assert.equal(knowsTurnBudget("0.1.0-beta.83", SERVER), false, "main's package version says the last release, not the floor");
});

test("R1: with the turn switch off there is no scoped check at all", () => {
  assert.equal(scopedRunFeatures({ ...ready([row("a", TURN_BUDGET_FLOOR)]), switches: { live_usage_v1: true, turn_budget_v1: false } }), undefined);
});

test("R2: ready pins live usage and the turn budget together", async () => {
  const features = scopedRunFeatures(ready([row("a", TURN_BUDGET_FLOOR)]));
  assert.deepEqual(await features(), ON);
  assert.deepEqual(TURN_FEATURES, ON);
});

test("R3: no usage adapters, or live usage off, is not ready: 503, retryable", async () => {
  const runners = [row("a", TURN_BUDGET_FLOOR)];
  for (const extra of [{ coverage: false }, { switches: { live_usage_v1: false, turn_budget_v1: true } }]) {
    const features = scopedRunFeatures(ready(runners, extra));
    await assert.rejects(features(), (error) => error.code === "unavailable" && error.extra?.details?.reason === "turn_budget_not_ready");
  }
  assert.match(await turnBudgetUnready(ready(runners, { coverage: false })), /usage adapters/);
  assert.match(await turnBudgetUnready(ready(runners, { switches: { live_usage_v1: false, turn_budget_v1: true } })), /AGENTRUN_LIVE_USAGE_V1/);
});

test("R4: a live runner of an earlier release is not ready, and is named", async () => {
  const why = await turnBudgetUnready(ready([row("new", TURN_BUDGET_FLOOR), row("old", "0.1.0-beta.988")]));
  assert.match(why, /old at 0\.1\.0-beta\.988/);
  assert.doesNotMatch(why, /new at/);
  await assert.rejects(scopedRunFeatures(ready([row("old", "0.1.0-beta.988")]))(), notReady);
});

test("R4b: two runners on different builds, both past the floor, are ready", async () => {
  assert.equal(await turnBudgetUnready(ready([row("a", TURN_BUDGET_FLOOR), row("b", "0.1.0-beta.1096")])), undefined);
});

test("R4c: a runner of the newest release before this change's runner holds is not ready, though it samples time", async () => {
  // 0.1.0-beta.1093 samples time and meters an uncapped protected run, but sends a learned decision on a model with no
  // price; 0.1.0-beta.1033 has the sampler but meters an uncapped protected run's unpriced calls as uncapped.
  for (const version of ["0.1.0-beta.1093", "0.1.0-beta.1033"]) {
    const why = await turnBudgetUnready(ready([row("sampler", version)]));
    assert.match(why ?? "", new RegExp(`sampler at ${version.replaceAll(".", "\\.")}`), version);
    await assert.rejects(scopedRunFeatures(ready([row("sampler", version)]))(), notReady);
  }
});

test("the runner beside the server, at the server's own build, holds what its server knows", async () => {
  const beside = row("beside", SERVER);
  assert.equal(await turnBudgetUnready(ready([beside], { beside: () => ({ runner: "beside", incarnation: "beside-1" }) })), undefined);
  assert.match(await turnBudgetUnready(ready([beside])), /beside at 0\.1\.0-beta\.83/);
  assert.match(await turnBudgetUnready(ready([row("other", SERVER)], { beside: () => ({ runner: "beside", incarnation: "beside-1" }) })), /other at/);
});

test("R5: no runner that claims is not ready", async () => {
  assert.match(await turnBudgetUnready(ready([])), /[Nn]o runner/);
  assert.match(await turnBudgetUnready(ready([row("a", TURN_BUDGET_FLOOR, "draining")])), /[Nn]o runner/);
});

test("R8 (unit): readiness is read at each call, never kept", async () => {
  const rows = [row("a", TURN_BUDGET_FLOOR)];
  let reads = 0;
  const features = scopedRunFeatures({ ...ready(rows), runners: { live: async (ms) => { reads++; assert.equal(ms, RUNNER_STALE_MS); return rows; } } });
  assert.deepEqual(await features(), ON);
  rows.push(row("old", "0.1.0-beta.900"));
  await assert.rejects(features(), notReady);
  assert.equal(reads, 2);
});

/** prepareLaunch with the server's deps reduced to what a start reads here (turn-limits.test.mjs). */
function prepare(body, { scoped, ownModelKey = true, media = false, refused, trigger, learned, price } = {}) {
  const revision = { id: "r", agentId: "a", kind: "agentic", body: { instructions: "Read.", harness: "pi", tools: ["fal"], skills: {}, ...(body.hold ? { computer: { kind: "sandbox", provider: "docker" } } : {}) } };
  const entry = { agent: { id: "a", name: "Reader", currentRevision: "r" }, revision, version: 1 };
  const calls = { scoped: 0, capped: [] };
  const deps = {
    runFeatures: {},
    ...(scoped ? { scopedRunFeatures: async () => { calls.scoped++; return scoped(); } } : {}),
    runBodyIssues: () => [], pinnedOf: async () => ({ revision, version: 1 }),
    inputIssuesOf: async () => [], explainRun: async (issues) => issues, told: (error) => error,
    runnable: async (_revision, _place, options) => (calls.capped.push(options.capped), options.held && refused ? { refused } : undefined), readyFiles: async () => [], fallbackPlace: () => ({ mode: "runner" }),
    serverSecrets: () => [], toolSettings: () => ({}), planeEnv: () => ({}), modelOf: () => undefined,
    mediaReady: async () => true,
    // The agent's learning, when the row gives it learned workflows: on, its seed laying them, and the catalog's prices.
    ...(learned ? { learning: "on", seedFor: async () => ({ seed: { sha: "s1", corrections: "", workflows: learned } }), decisionPrice: price ?? (async () => null) } : {}),
  };
  const media_program = media ? { version: 1, language: "javascript", code: "return 42" } : undefined;
  // A protected start sends its turn rates beside its host scope, as a host does.
  const rates = body.host_scope && scoped ? { turn_rates: { "*": 1 } } : {};
  const launched = prepareLaunch(deps, entry, { input: { content: "Start." }, ...(media_program ? { media_program } : {}), ...rates, ...body }, { ...(ownModelKey ? { ownModelKey } : {}), ...(trigger ? { trigger } : {}) });
  return { launched, calls };
}
const scope = { source: "sample", kind: "session", id: "one", version: "1" };

test("R2 (launch): a ready host-scoped start with a run key is pinned and protected", async () => {
  const { launched, calls } = prepare({ host_scope: scope }, { scoped: async () => ON });
  const { launch } = await launched;
  assert.deepEqual(launch.features, ON);
  assert.equal(calls.scoped, 1);
});

test("R3 (launch): not ready refuses the start with 503 before anything is made", async () => {
  const unready = async () => { throw Object.assign(new Error("not ready"), { code: "unavailable" }); };
  const { launched } = prepare({ host_scope: scope }, { scoped: unready });
  await assert.rejects(launched, notReady);
});

test("R6: a host-scoped start with no run key is refused at model_key, before readiness is read", async () => {
  const { launched, calls } = prepare({ host_scope: scope }, { scoped: async () => ON, ownModelKey: false });
  await assert.rejects(launched, (error) => error.code === "input_invalid" && JSON.stringify(error.details ?? error).includes("model_key"));
  assert.equal(calls.scoped, 0);
});

test("R6c: a host-scoped start a host makes for a trigger's firing it was handed is held to the same rule: no run key in the host's body, refused at model_key before readiness is read; with it, pinned", async () => {
  const trigger = { id: "trigger-1", attrs: {} };
  const keyless = prepare({ host_scope: scope }, { scoped: async () => ON, ownModelKey: false, trigger });
  await assert.rejects(keyless.launched, (error) => error.code === "input_invalid" && JSON.stringify(error.details ?? error).includes("model_key"));
  assert.equal(keyless.calls.scoped, 0);
  const keyed = prepare({ host_scope: scope }, { scoped: async () => ON, trigger });
  const { launch } = await keyed.launched;
  assert.deepEqual(launch.features, ON);
  assert.equal(launch.trigger?.id, "trigger-1");
  assert.equal(keyed.calls.scoped, 1);
});

test("R6b: a host-scoped start that holds its computer while its model is refused needs no run key, and is held to the turn's guard", async () => {
  const refused = { message: "No key for this model here.", fields: [], details: {} };
  const { launched, calls } = prepare({ host_scope: scope, hold: true }, { scoped: async () => ON, ownModelKey: false, refused });
  const { launch } = await launched;
  // Its computer's time is bound by the turn's guard, as any protected start's: checked as bound, never uncapped.
  assert.deepEqual(launch.features, ON);
  assert.equal(launch.maxCostUsd, undefined);
  assert.equal(spendBound(launch), true);
  assert.deepEqual(calls.capped, [true]);
  assert.equal(launch.hold.refused.message, refused.message);
  // With its model, a held start still needs the key: refused at model_key once readiness is read.
  const modeled = prepare({ host_scope: scope, hold: true }, { scoped: async () => ON, ownModelKey: false });
  await assert.rejects(modeled.launched, (error) => error.code === "input_invalid" && JSON.stringify(error.details ?? error).includes("model_key"));
  assert.equal(modeled.calls.scoped, 1);
});

test("an unpriced subagent tier refuses its call on a protected run with no cap, in the turn budget's words; a capped run as before; an unprotected one sends it", async () => {
  const { unpricedTierWhy } = await import("../dist/runner/adapter-run-spec.js");
  const protectedRun = { hostScope: scope, initialTurnId: "turn-1", features: ON };
  assert.equal(unpricedTierWhy("tier-model", protectedRun), "tier-model has no known price here, so this turn's budget cannot hold its requests.");
  assert.equal(unpricedTierWhy("tier-model", { maxCostUsd: 5 }), "tier-model has no known price here, so this run's cost cap cannot hold its requests.");
  assert.equal(unpricedTierWhy("tier-model", { maxCostUsd: 5, features: ON }), "tier-model has no known price here, so this run's cost cap cannot hold its requests.");
  assert.equal(unpricedTierWhy("tier-model", { features: { live_usage_v1: true } }), undefined);
  assert.equal(unpricedTierWhy("tier-model", {}), undefined);
});

test("a protected learning start with no cap counts its learning work's spend beside its gates, as a capped one does; an unbound one counts none", async () => {
  const { spentBesideOf } = await import("../dist/runner/learning-end.js");
  // Its audit's shadow ended at $3; it started no keyed replays.
  const store = { runs: { get: async () => ({ state: "ended", costUsd: 3 }), launch: async () => ({ body: {} }) }, settings: { get: async () => undefined } };
  const learning = { seed: null, section: "" };
  const beside = (launch) => spentBesideOf({ input: { content: "Do it." }, title: "t", place: { mode: "runner" }, harness: "pi", learning, ...launch }, store, "run-1");
  assert.equal(await beside({ hostScope: scope, initialTurnId: "turn-1", features: ON, turnRates: { "*": 1 } })(), 3);
  assert.equal(await beside({ maxCostUsd: 5 })(), 3);
  assert.equal(beside({ features: { live_usage_v1: true } }), undefined);
  assert.equal(spentBesideOf({ input: { content: "Do it." }, title: "t", place: { mode: "runner" }, harness: "pi", features: ON }, store, "run-1"), undefined);
});

test("R10: switch on but no host scope is an ordinary start: readiness is never read", async () => {
  const { launched, calls } = prepare({ max_cost_usd: 5 }, { scoped: async () => ON, ownModelKey: false });
  const { launch } = await launched;
  assert.equal(Object.hasOwn(launch, "features"), false);
  assert.equal(calls.scoped, 0);
});

/** A learned workflow whose one decision asks OpenRouter's `model` (a judge, as learning compiles one). */
const learnedFlow = (model, name = "coi-check") => ({ name, description: "Says whether a document is a certificate of incorporation.", workflow: JSON.stringify({
  v: 2, name,
  schemas: { In: { type: "object", required: ["doc"], properties: { doc: { type: "string" } } }, Coi: { type: "object", additionalProperties: false, required: ["is_coi"], properties: { is_coi: { type: "boolean", description: "Is `doc` a certificate of incorporation?" } } } },
  input: { schemaId: "In" }, output: { schemaId: "Coi", path: "coi" },
  root: { node: "chain", steps: [{ node: "judge", label: "coi", provider: "openrouter", model, state: { doc: "{doc}" }, out: "Coi", as: "coi" }] },
}) });
const pricedAt = (prices) => async (model) => (Object.hasOwn(prices, model) ? prices[model] : null);

test("R13: a start held to a turn budget whose learned workflow asks a decision model the catalog does not price is refused, naming the workflow and how its owner retires it", async () => {
  const learned = [learnedFlow("priced/one", "first"), learnedFlow("unpriced/two", "second")];
  const price = pricedAt({ "priced/one": { promptUsd: 1e-6, completionUsd: 2e-6 } });
  await assert.rejects(prepare({ host_scope: scope, learning: "use" }, { scoped: async () => ON, learned, price }).launched, (error) => {
    assert.equal(error.code, "agent_not_runnable");
    assert.match(error.message, /learned workflow second asks the decision model unpriced\/two at its node coi, which has no price in OpenRouter's catalog, so this run's turn budget cannot be kept on it/);
    assert.deepEqual(error.extra.fields.map(({ field, reason }) => [field, reason]), [["learning", "not_set_up_here"]]);
    assert.match(error.extra.fields[0].fix, /retire that workflow .*workflows\/second\/README\.md/);
    assert.equal(error.extra.details.learned_workflow, "second");
    return true;
  });
  // Capped too: a turn's read admits a model with no price under either bound.
  await assert.rejects(prepare({ host_scope: scope, learning: "use", max_cost_usd: 5 }, { scoped: async () => ON, learned, price }).launched, (error) => error.code === "agent_not_runnable");
  // A catalog that can't be read is no price: refused, retry named.
  await assert.rejects(prepare({ host_scope: scope, learning: "use" }, { scoped: async () => ON, learned: [learnedFlow("priced/one")], price: async () => { throw new Error("down"); } }).launched, (error) => error.code === "agent_not_runnable" && /could not be read/.test(error.message) && /Try the run again/.test(error.extra.fields[0].fix));
  // Every decision priced: it starts, its workflows laid.
  const { launch } = await prepare({ host_scope: scope, learning: "use" }, { scoped: async () => ON, learned: [learnedFlow("priced/one")], price }).launched;
  assert.deepEqual(launch.learning.workflows, ["coi-check"]);
  assert.deepEqual(launch.features, ON);
});

test("R6d: a held start whose model is refused starts though its learned workflow asks a model with no price: its agent never runs, so the catalog is never read for it", async () => {
  const refused = { message: "No key for this model here.", fields: [], details: {} };
  let reads = 0;
  const price = async () => (reads++, null);
  const learned = [learnedFlow("unpriced/two")];
  const started = await prepare({ host_scope: scope, hold: true, learning: "use" }, { scoped: async () => ON, ownModelKey: false, refused, learned, price }).launched.then((made) => made, (error) => ({ error }));
  assert.equal(started.error, undefined, `started, not refused: ${started.error?.message}`);
  const { launch } = started;
  assert.equal(launch.hold.refused.message, refused.message, "held, its model refused: its agent never starts");
  assert.deepEqual(launch.features, ON);
  assert.equal(reads, 0, "nothing asked of OpenRouter's catalog for a start that can run no learned workflow");
  // With its model and its key, the same start runs its agent, so the workflow is priced and refused.
  await assert.rejects(prepare({ host_scope: scope, hold: true, learning: "use" }, { scoped: async () => ON, learned, price }).launched, (error) => error.code === "agent_not_runnable");
  assert.equal(reads, 1);
});

test("R13 (flags off): with no turn budget pinned the same learned workflow starts as on main, its price never read", async () => {
  let reads = 0;
  const price = async () => (reads++, null);
  const learned = [learnedFlow("unpriced/two")];
  for (const [body, options] of [[{ host_scope: scope, learning: "use", max_cost_usd: 5 }, {}], [{ learning: "use", max_cost_usd: 5 }, { scoped: async () => ON }], [{ learning: "use" }, {}]]) {
    const started = await prepare(body, { ...options, learned, price }).launched.then((made) => made, (error) => ({ error }));
    assert.equal(started.error, undefined, `started as on main: ${started.error?.message}`);
    assert.deepEqual(started.launch.learning.workflows, ["coi-check"]);
    assert.equal(Object.hasOwn(started.launch, "features"), false);
  }
  assert.equal(reads, 0);
});

test("R1 (launch): without the scoped check a host-scoped start is as on main: no features", async () => {
  const { launched } = prepare({ host_scope: scope, max_cost_usd: 5 }, { ownModelKey: false });
  const { launch } = await launched;
  assert.deepEqual(launch.hostScope, scope);
  assert.equal(Object.hasOwn(launch, "features"), false);
});

test("R7: a ready host-scoped media program with a run key and no cap starts under the guard; not ready, 503", async () => {
  const { launch } = await prepare({ host_scope: scope }, { scoped: async () => ON, media: true }).launched;
  assert.deepEqual(launch.features, ON);
  assert.equal(launch.maxCostUsd, undefined, "the guard is not stored as the run's cap");
  const unready = async () => { throw Object.assign(new Error("not ready"), { code: "unavailable" }); };
  await assert.rejects(prepare({ host_scope: scope }, { scoped: unready, media: true }).launched, notReady);
});

test("R-11: a protected start with no cap is checked as a capped start, and its claim holds its metered jobs as a capped run's", async () => {
  const { launched, calls } = prepare({ host_scope: scope }, { scoped: async () => ON });
  const { launch } = await launched;
  assert.equal(launch.maxCostUsd, undefined);
  assert.deepEqual(calls.capped, [true], "a model or tool no capped start can price is refused at the start, not at its first step");
  const plain = prepare({ host_scope: scope }, { ownModelKey: false });
  await plain.launched;
  assert.deepEqual(plain.calls.capped, [false], "an unprotected start with no cap is checked as on main");
  assert.equal(spendBound(launch), true);
  assert.equal(spendBound({ maxCostUsd: 5 }), true);
  assert.equal(spendBound({}), false);
  assert.equal(spendBound({ features: { live_usage_v1: true } }), false);
  const metering = (one) => claimMetering({ env: {} }, undefined, one).capped;
  assert.equal(metering(launch), true, "an unpriced job is held against the turn's guard");
  assert.equal(metering({ maxCostUsd: 5 }), true);
  assert.equal(metering({}), false);
});

/** A live runner row at `version`, put directly (no runner process): a test's server runs none. */
async function runnerSays(store, version, name = "remote") {
  await store.runners.put({ runner: name, incarnation: name + "-1", refused: null, version, slots: 1 });
}
const adapters = { tools: () => {}, gateway: () => {}, usageChanged: async () => {} };
/** A run key goes to the model gateway: an address nothing calls here, as no runner runs. */
const GATEWAY = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1", AGENT_MODEL: "claude-sonnet-5-5", AGENT_MODEL_PRICE: "1,2", AGENT_MODEL_API_KEY: ["not-a-secret", "server"].join("-") };
const GATEWAY_AGENT = agent("summary", { model: "agent-model/claude-sonnet-5-5" });
const SWITCHES = ["AGENTRUN_LIVE_USAGE_V1", "AGENTRUN_TURN_BUDGET_V1", "AGENTRUN_TOOL_ADMISSION_V1", "AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE"];
const input = { content: "Summarize." };
const hostScope = { source: "example", kind: "session", id: "scope-0042", version: "01" };

test("R2/R8/R9 (server): capabilities and starts read readiness live; a started run keeps its pins", async (t) => {
  withEnv(t, { AGENTRUN_LIVE_USAGE_V1: "1", AGENTRUN_TURN_BUDGET_V1: "1", ...GATEWAY }, SWITCHES);
  const { api, store } = await serve(t, { runner: false, faux: undefined, usageAdapters: adapters });
  await answered(api("POST", "/agents", GATEWAY_AGENT), 201);
  const start = (key, fields = {}) => api("POST", "/agents/summary/runs", { input, host_scope: hostScope, turn_rates: { "*": 1 }, model_key: "not-a-secret-run", ...fields }, { "idempotency-key": key });

  // R5 at the server: no runner yet.
  let caps = await answered(api("GET", "/capabilities"), 200);
  assert.equal(Object.hasOwn(caps.body.features, "turn_budget_v1"), false);
  assert.equal(Object.hasOwn(caps.body.features, "live_usage_v1"), false);
  const refused = await answered(start("none"), 503);
  assert.equal(refused.body.error.details?.reason, "turn_budget_not_ready");
  assert.equal((await store.runs.list({ agentId: "summary" })).length, 0, "nothing was made");

  // R2: a runner past the floor.
  await runnerSays(store, TURN_BUDGET_FLOOR);
  caps = await answered(api("GET", "/capabilities"), 200);
  assert.equal(caps.body.features.turn_budget_v1, true);
  assert.equal(caps.body.features.live_usage_v1, true);
  // The refused start kept nothing under its key: the same key starts the run now.
  const started = await answered(start("none"), 202);
  const id = started.body.run_id;
  const { body } = await store.runs.launch(id);
  assert.deepEqual(body.features, ON);
  assert.equal(body.max_cost_usd, undefined, "the guard is not a stored cap");

  // R6 at the server: the run key is missing.
  // The server holds a key of its own, so only the scoped rule refuses this start.
  const nokey = await answered(api("POST", "/agents/summary/runs", { input, host_scope: hostScope, turn_rates: { "*": 1 } }, { "idempotency-key": "nokey" }), 422);
  assert.equal(nokey.body.error.code, "input_invalid");
  assert.match(JSON.stringify(nokey.body.error), /model_key/);

  // R8: an earlier runner comes up; the next read and the next start see it.
  await runnerSays(store, "0.1.0-beta.900", "old");
  caps = await answered(api("GET", "/capabilities"), 200);
  assert.equal(Object.hasOwn(caps.body.features, "turn_budget_v1"), false);
  await answered(start("later"), 503);

  // R9: the run started protected keeps its pins.
  assert.deepEqual((await store.runs.launch(id)).body.features, ON);

  // R10 at the server: no host scope, an ordinary start.
  const plain = await answered(api("POST", "/agents/summary/runs", { input }, { "idempotency-key": "plain" }), 202);
  assert.equal(Object.hasOwn((await store.runs.launch(plain.body.run_id)).body, "features"), false);
});

test("R3 (server): the turn switch on without usage adapters refuses every host-scoped start", async (t) => {
  withEnv(t, { AGENTRUN_LIVE_USAGE_V1: "1", AGENTRUN_TURN_BUDGET_V1: "1", ...GATEWAY }, SWITCHES);
  const { api, store } = await serve(t, { runner: false, faux: undefined });
  await answered(api("POST", "/agents", GATEWAY_AGENT), 201);
  await runnerSays(store, TURN_BUDGET_FLOOR);
  const refused = await answered(api("POST", "/agents/summary/runs", { input, host_scope: hostScope, turn_rates: { "*": 1 }, model_key: "not-a-secret-run" }, { "idempotency-key": "k" }), 503);
  assert.match(refused.body.error.message, /usage adapters/);
  const caps = await answered(api("GET", "/capabilities"), 200);
  assert.equal(Object.hasOwn(caps.body.features, "turn_budget_v1"), false);
});

/** A fake docker first on PATH and Docker's box listed (agent-workspace.test.mjs's): a pane's agent has a sandbox
 *  computer, and with no runner here none is ever started. */
async function fakeDocker(t) {
  const { mkdir, writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { scratch } = await import("./support.mjs");
  const dir = await scratch(t);
  const bin = join(dir, "bin");
  const state = join(dir, "state");
  await mkdir(bin);
  await mkdir(state);
  const fake = new URL("./fixtures/fake-docker.mjs", import.meta.url).pathname;
  await writeFile(join(bin, "docker"), `#!/bin/sh\nexport FAKE_DOCKER_STATE='${state}'\nexec '${process.execPath}' '${fake}' "$@"\n`, { mode: 0o755 });
  withEnv(t, { PATH: `${bin}:${process.env.PATH}`, FAKE_DOCKER_STATE: state, AGENTRUN_BOXES: "docker" }, ["AGENTRUN_DOCKER_IMAGE", "AGENTRUN_BOX_ALLOW", "DAYTONA_API_KEY"]);
}

test("R12 (server): a protected pane start never joins a live pane of its host scope that isn't held to a turn budget; one that is, it joins", async (t) => {
  withEnv(t, { AGENTRUN_LIVE_USAGE_V1: "1", AGENTRUN_TURN_BUDGET_V1: "1", AGENTRUN_EXPERIMENTAL_CODEX_TUI: "1", ...GATEWAY }, [...SWITCHES, "AGENTRUN_EXPERIMENTAL_CODEX_TUI"]);
  await fakeDocker(t);
  const { api, store } = await serve(t, { runner: false, faux: undefined, usageAdapters: adapters });
  await answered(api("POST", "/agents", agent("summary", { model: "agent-model/claude-sonnet-5-5", computer: { kind: "sandbox", provider: "docker" } })), 201);
  await runnerSays(store, TURN_BUDGET_FLOOR);
  const { revision } = await store.agents.get("summary").then((got) => ({ revision: got.currentRevision }));
  /** A live Codex pane of this host scope, as a start made it: `features`, what that start pinned (none: before the switch). */
  const livePane = async (id, features) => {
    await store.runs.create({ id, agentId: "summary", revisionId: revision, pane: { max: 1 } }, { body: { input: { content: "" }, title: "pane", place: { mode: "runner" }, pane: "codex", host_scope: hostScope, turn_rates: { "*": 1 }, ...(features ? { turn_id: "turn-0", features } : {}) } });
  };
  const start = (key) => api("POST", "/agents/summary/runs", { input: { content: "" }, pane: "codex", host_scope: hostScope, turn_rates: { "*": 1 }, model_key: "not-a-secret-run" }, { "idempotency-key": key });
  await livePane("pane-unprotected");
  const refused = await start("join-unprotected");
  assert.deepEqual([refused.status, refused.body.error?.code], [409, "agent_not_runnable"], JSON.stringify(refused.body));
  assert.match(JSON.stringify(refused.body), /not held to a turn budget/);
  // Ended (never claimed, a cancel ends it), and a pane held to a turn budget live in its place: joined, as before.
  await store.command("pane-unprotected", { kind: "cancel" });
  await livePane("pane-protected", ON);
  const joined = await start("join-protected");
  assert.equal(joined.status, 200, JSON.stringify(joined.body));
  assert.deepEqual([joined.body.run_id, joined.body.existing], ["pane-protected", true]);
});

test("R13 (server): with the turn switch on, a host-scoped workflow start is refused before anything is read, held or made; one with no host scope starts as before", async (t) => {
  withEnv(t, { AGENTRUN_LIVE_USAGE_V1: "1", AGENTRUN_TURN_BUDGET_V1: "1", ...GATEWAY }, SWITCHES);
  const { api, store } = await serve(t, { runner: false, faux: undefined, usageAdapters: adapters });
  await answered(api("POST", "/agents", flowAgent("flow")), 201);
  const start = (key, fields) => api("POST", "/agents/flow/runs", { input: { question: "Why?" }, ...fields }, { "idempotency-key": key });
  const WORDS = "This workflow can't run with a turn budget yet.";
  // Not ready (no runner): refused in its own words, never the readiness 503 whose retry could not help.
  const early = await answered(start("early", { host_scope: hostScope, turn_rates: { "*": 1 }, model_key: "not-a-secret-run" }), 422);
  assert.deepEqual([early.body.error.message, early.body.error.retryable, early.body.error.fields?.[0]?.field], [WORDS, false, "host_scope"]);
  // Ready: refused the same.
  await runnerSays(store, TURN_BUDGET_FLOOR);
  const ready = await answered(start("ready", { host_scope: hostScope, turn_rates: { "*": 1 }, model_key: "not-a-secret-run" }), 422);
  assert.equal(ready.body.error.message, WORDS);
  assert.equal(ready.headers?.["retry-after"] ?? ready.headers?.get?.("retry-after") ?? undefined, undefined, "no Retry-After");
  assert.equal((await store.runs.list({ agentId: "flow" })).length, 0, "nothing made, so nothing held or sent");
  // No host scope: an ordinary start, unchanged.
  const plain = await answered(start("plain", {}), 202);
  assert.equal(Object.hasOwn((await store.runs.launch(plain.body.run_id)).body, "features"), false);
});
