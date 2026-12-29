// A run's rates (`limits.rates`): the host's multiplier for each provider's charges, so a run's cap and allowances are
// the host's dollars. A run create (an agent's, an inline one) takes them, its launch keeps them, its read shows them as
// given, and a raise keeps them and never changes them. The cap counts each charge at its provider's rate; one whose
// provider the rates leave out, or that names none, at the highest. What a run holds, books and reports stays in its
// providers' dollars. A run without rates is as before.
import assert from "node:assert/strict";
import { test } from "node:test";
import { VERTEX_GEMINI_WRITES_FROM } from "../dist/local-models.js";
import { launchOf } from "../dist/handed-values.js";
import { agent, follow, serve } from "./support.mjs";
import { made } from "./trigger-support.mjs";

// Vertex bills a cache write on Gemini Helium, 4 Hydrogen and 4 Neon from VERTEX_GEMINI_WRITES_FROM, and a hold
// prices fresh input at that rate from then. These rows pin the prices before that date (node:test mocks Date);
// vertex-gemini-cache-writes.test.mjs checks both sides of it.
const BEFORE_WRITES = VERTEX_GEMINI_WRITES_FROM - 86_400_000;

/** The tests' faux model priced on output only, $100 a million: a request's least (1,024 tokens) is $0.1024. Its charge
 *  names no provider. */
const OUTPUT_PRICED = new URL("./fixtures/faux-output-priced.mjs", import.meta.url).pathname;
const SETTLED = ["input_required", "completed", "failed", "cancelled"];
const fields = (answer) => (answer.body.error?.fields ?? []).map((f) => [f.field, f.reason]);
const RATES = { anthropic: 2, daytona: 8 };
const LIMITS = { time_usd: 0.5, other_usd: 1, allowances: [{ provider: "anthropic", usd: 0.5 }], rates: RATES };
const INLINE = (extra = {}, id = "rates-1") => ({ external: { source: "backend", kind: "expert", id, version: 1 }, definition: { name: "Expert", instructions: "Answer.", skills: [], tools: [], harness: "pi" }, input: { content: "What is six times seven?" }, ...extra });

test("a run created with rates is started (202); its launch and its read keep them as given", { timeout: 120_000 }, async (t) => {
  const { api, store } = await serve(t);
  await made(api, "rated");
  const created = await api("POST", "/agents/rated/runs", { input: { content: "Answer soon." }, max_cost_usd: 2, limits: LIMITS });
  assert.equal(created.status, 202, JSON.stringify(created.body));
  assert.deepEqual([created.body.cost.cap_usd, created.body.cost.limits], [2, LIMITS]);
  assert.deepEqual((await launchOf(store, created.body.run_id)).limits.rates, RATES);
  await follow(api, created.body.run_id, ["completed"]);
  const read = (await api("GET", `/runs/${created.body.run_id}`)).body;
  assert.deepEqual([read.status, read.cost.limits], ["completed", LIMITS], JSON.stringify(read.cost));
  // An inline run takes them too.
  const inline = await api("POST", "/runs", INLINE({ limits: LIMITS }));
  assert.equal(inline.status, 202, JSON.stringify(inline.body));
  assert.deepEqual(inline.body.cost.limits.rates, RATES);
  await follow(api, inline.body.run_id, ["completed"]);
});

test("a run's rates are refused, nothing started, when they are not one multiplier above 0 per provider this server prices", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t);
  await made(api, "refused");
  const limits = (rates) => ({ limits: { time_usd: 0.5, other_usd: 1, rates } });
  const cases = [
    [limits([{ provider: "anthropic", rate: 2 }]), [["limits.rates", "wrong_type"]]],
    [limits({}), [["limits.rates", "invalid"]]],
    [limits({ anthropic: 0 }), [["limits.rates.anthropic", "invalid"]]],
    [limits({ anthropic: -2 }), [["limits.rates.anthropic", "invalid"]]],
    [limits({ anthropic: "2" }), [["limits.rates.anthropic", "wrong_type"]]],
    // A provider as its charges name it, letter for letter.
    [limits({ Anthropic: 2 }), [["limits.rates.Anthropic", "not_an_option"]]],
    [limits({ nobody: 2 }), [["limits.rates.nobody", "not_an_option"]]],
  ];
  for (const [extra, expected] of cases) {
    const answer = await api("POST", "/agents/refused/runs", { input: { content: "hi" }, ...extra });
    assert.deepEqual([answer.status, ...fields(answer)], [422, ...expected], JSON.stringify([extra, answer.body]));
  }
  assert.equal((await api("GET", "/agents/refused/runs")).body.runs.length, 0, "nothing started");
});

test("capabilities say a run's limits take rates", async (t) => {
  const { api } = await serve(t, { runner: false });
  const caps = (await api("GET", "/capabilities")).body;
  assert.equal(caps.budgets.rates, true, JSON.stringify(caps.budgets));
});

test("the cap counts a charge at its rate: a charge naming no provider at the highest, so a $0.15 cap at 2 cannot send a $0.1024 request", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t, { faux: OUTPUT_PRICED });
  assert.equal((await api("POST", "/agents", agent("counted"))).status, 201);
  const plain = await api("POST", "/agents/counted/runs", { input: { content: "Answer soon." }, limits: { time_usd: 0, other_usd: 0.15 } });
  assert.equal(plain.status, 202, JSON.stringify(plain.body));
  const unrated = await follow(api, plain.body.run_id, SETTLED);
  assert.notEqual((await api("GET", `/runs/${plain.body.run_id}`)).body.pending?.kind, "budget", `without rates its $0.1024 least fits $0.15: ${JSON.stringify(unrated)}`);
  const rated = await api("POST", "/agents/counted/runs", { input: { content: "Answer soon." }, limits: { time_usd: 0, other_usd: 0.15, rates: { anthropic: 1, daytona: 2 } } });
  assert.equal(rated.status, 202, JSON.stringify(rated.body));
  await follow(api, rated.body.run_id, SETTLED);
  const read = (await api("GET", `/runs/${rated.body.run_id}`)).body;
  assert.equal(read.pending?.kind, "budget", JSON.stringify(read));
  // Its words are the host's dollars: the $0.15 cap, and its least at 2.
  assert.match(read.pending.said ?? "", /\$0\.15/, read.pending.said);
  assert.match(read.pending.said ?? "", /needs at least \$0\.2/, read.pending.said);
  // What it reports spent is the providers' dollars: nothing was sent.
  assert.equal(read.cost.usd, 0, JSON.stringify(read.cost));
});

/** A run of `id` started with `limits` and paused for its budget (pending.kind "budget"). */
async function pausedWith(api, id, limits) {
  assert.equal((await api("POST", "/agents", agent(id))).status, 201);
  const created = await api("POST", `/agents/${id}/runs`, { input: { content: "Write one.md" }, limits });
  assert.equal(created.status, 202, JSON.stringify(created.body));
  await follow(api, created.body.run_id, SETTLED);
  assert.equal((await api("GET", `/runs/${created.body.run_id}`)).body.pending?.kind, "budget");
  return created.body.run_id;
}

test("a raise keeps the run's rates and never changes them", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t, { faux: OUTPUT_PRICED });
  const rates = { anthropic: 1, daytona: 2 };
  const runId = await pausedWith(api, "kept", { time_usd: 0.01, other_usd: 0.04, rates });
  const changed = await api("PATCH", `/runs/${runId}`, { limits: { other_usd: 1, rates: { anthropic: 1, daytona: 1 } } });
  assert.deepEqual([changed.status, ...fields(changed)], [422, ["limits.rates", "not_allowed"]], JSON.stringify(changed.body));
  const raised = await api("PATCH", `/runs/${runId}`, { limits: { other_usd: 1 } });
  const expected = { time_usd: 0.01, other_usd: 1, allowances: [], rates };
  assert.deepEqual([raised.status, raised.body.limits], [200, expected], JSON.stringify(raised.body));
  await follow(api, runId, ["completed", "failed", "cancelled"], { deadlineMs: 60_000 });
  const run = (await api("GET", `/runs/${runId}`)).body;
  assert.deepEqual([run.status, run.cost.limits], ["completed", expected], JSON.stringify(run.cost));
});

/** A store the runner's ledger keeps its row in (settings) and reads the run's raises from (commands): none. */
function ledgerStore() {
  const rows = new Map();
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  return {
    commands: async () => [],
    settings: {
      get: async (key) => (rows.has(key) ? structuredClone(rows.get(key)) : undefined),
      put: async (key, value) => void rows.set(key, structuredClone(value)),
      putIfAbsent: async (key, value) => (rows.has(key) || rows.set(key, structuredClone(value)), structuredClone(rows.get(key))),
      replaceIf: async (key, was, value) => (rows.has(key) && same(rows.get(key), was) ? (rows.set(key, structuredClone(value)), true) : false),
      all: async () => [],
    },
  };
}

test("the runner's own ledger of its paid steps counts each at its provider's rate: daytona's $1.25 at 8 is a $10 cap's whole", async () => {
  const { runnerLedger } = await import("../dist/runner/runner-ledger.js");
  const { rateOfLimits } = await import("../dist/run-limits.js");
  const rateOf = rateOfLimits({ timeUsd: 0, otherUsd: 10, allowances: [], rates: { anthropic: 2, daytona: 8 } });
  const step = (id, holdUsd) => ({ id, name: "computer time", holdUsd, basis: "daytona's price", chargedBy: "daytona" });
  const rated = runnerLedger(ledgerStore(), { runId: "run-rated", epoch: 1 }, 10, () => {}, rateOf).over(undefined);
  await assert.rejects(rated.admit(step("t#0", 1.26)), /Not sent/, "$1.26 at 8 does not fit $10");
  await rated.admit(step("t#1", 1.25));
  await rated.settle("t#1", 1.25);
  await assert.rejects(rated.admit(step("t#2", 0.001)), /Not sent/, "the cap is spent");
  // Without rates, the same ledger holds $10 of daytona's time.
  const plain = runnerLedger(ledgerStore(), { runId: "run-plain", epoch: 1 }, 10).over(undefined);
  await plain.admit(step("t#1", 1.26));
});

test("the start check of a harness that shares its output prices its first request at its rate: $0.50 at 2 cannot pay for agy's $0.30", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: BEFORE_WRITES });
  const { join } = await import("node:path");
  const { scratch } = await import("./support.mjs");
  const [{ shareShortOf }, { DATA_ENV }] = await Promise.all([import("../dist/cap-short.js"), import("../dist/files.js")]);
  const env = { [DATA_ENV]: join(await scratch(t), "agents"), AGENT_MODEL_BASE_URL: "https://gateway.invalid" };
  const AGY = { model: "gemini-4-neon", instructions: "Answer." };
  assert.equal(await shareShortOf(env, "agy", AGY, 0.5), undefined, "without rates $0.50 pays for it");
  const short = await shareShortOf(env, "agy", AGY, 0.5, "", () => 2);
  assert.deepEqual({ modelUsd: short?.modelUsd, leastUsd: short?.leastUsd }, { modelUsd: 0.5, leastUsd: 0.59 }, JSON.stringify(short));
  assert.equal(await shareShortOf(env, "agy", AGY, 0.6, "", () => 2), undefined, "$0.60 pays for it at 2");
});

test("an SDK run's learning ask through OpenRouter keeps its route's charger, so a run's rates count it at OpenRouter's rate", async () => {
  const { askRouteOf } = await import("../dist/runner/sdk-ask.js");
  const { capModelOf } = await import("../dist/runner/adapter-run-spec.js");
  // Anthropic's Messages reached only through OpenRouter (no Anthropic key, no base): the ask goes to OpenRouter.
  const env = { OPENROUTER_API_KEY: "not-a-secret" };
  const priced = [];
  const routeOf = (model) => {
    priced.push(model);
    return { model, provider: { api: "anthropic-messages", origin: "https://openrouter.invalid", credential: () => "not-a-secret" }, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, chargedBy: "openrouter" };
  };
  const route = await askRouteOf("anthropic/claude-sonnet-4-5", env, routeOf);
  assert.equal(route.chargedBy, "openrouter", JSON.stringify({ priced, route: { ...route, provider: undefined } }));
  assert.equal(capModelOf(route).chargedBy, "openrouter");
});

test("what a rated run reports spent is its providers' dollars: the same run with and without rates reports the same cost.usd", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t, { faux: OUTPUT_PRICED });
  assert.equal((await api("POST", "/agents", agent("reported"))).status, 201);
  const costOf = async (limits) => {
    const created = await api("POST", "/agents/reported/runs", { input: { content: "Answer soon." }, limits });
    assert.equal(created.status, 202, JSON.stringify(created.body));
    await follow(api, created.body.run_id, SETTLED);
    const read = (await api("GET", `/runs/${created.body.run_id}`)).body;
    assert.equal(read.status, "completed", JSON.stringify(read));
    return read.cost.usd;
  };
  const plain = await costOf({ time_usd: 0, other_usd: 5 });
  const rated = await costOf({ time_usd: 0, other_usd: 5, rates: { anthropic: 1, daytona: 2 } });
  assert.ok(plain > 0, `the faux model's answer costs something: ${plain}`);
  assert.equal(rated, plain, "the rate counts against the cap only");
});

// A run's learning is bounded by its cap and learning's runaway bound past it (learning-work.ts learningCeilingOf: $10 and
// $20 past it here), never by the cap alone.
test("a rated run's learning work is given what its learning bound leaves in the host's dollars: a $10 cap (bound $30) at 2 that spent $4 of openai's leaves its shadow $11 at the highest rate, not $26", async (t) => {
  const [{ storeOn }, { auditRoomOf, capSpendOf }, { rateOfLimits }] = await Promise.all([import("./store-helpers.mjs"), import("../dist/runner/learning-end.js"), import("../dist/run-limits.js")]);
  const { store } = await storeOn(t);
  // One model session's request, charged by openai, answered at $4.
  const entries = [
    { kind: "runner.request", conversationId: 1, data: { turn: 1, heldUsd: 5, charged_by: "openai" } },
    { kind: "runner.turn", conversationId: 1, data: { turn: 1, usd: 4 } },
  ];
  assert.equal(await auditRoomOf(store, "run-plain", 10, entries), 26, "without rates: $30 less $4");
  const rateOf = rateOfLimits({ timeUsd: 0, otherUsd: 10, allowances: [], rates: { openai: 2 } });
  assert.equal(await capSpendOf(store, "run-rated", entries, rateOf), 8, "$4 of openai's at 2");
  // $30 less $8 leaves $22 of the host's; the shadow's own cap is its providers' dollars, at the highest rate (2), as the
  // run's cap counts what its learning work spends beside it.
  assert.equal(await auditRoomOf(store, "run-rated", 10, entries, rateOf), 11);
  const mixed = rateOfLimits({ timeUsd: 0, otherUsd: 10, allowances: [], rates: { openai: 2, daytona: 8 } });
  assert.equal(await auditRoomOf(store, "run-mixed", 10, entries, mixed), 2.75, "$22 left at the highest rate, 8");
});
