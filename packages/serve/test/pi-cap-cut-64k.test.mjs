// Exercise the Responses gateway, including the cap admission that sizes each request before dispatch.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, follow, responsesEndpoint, serve, withEnv } from "./support.mjs";

const { CUT_BY_CAP } = await import("../dist/runner/loop-contract.js");
const { catalogOutput, catalogPrices, catalogWindow, GATEWAY_OUTPUT, GATEWAY_OUTPUT_MOST, gatewayOutputCeiling } = await import("../dist/model.js");
const { routedLimits } = await import("../dist/adapters.js");
const { routeOf } = await import("../dist/runner/model-route.js");
const { capModelOf, PI_WIRES } = await import("../dist/runner/adapter-run-spec.js");
const { beforeRequestOf, pricingOf } = await import("@parcha/agentrun-kernel/kernel/cap");
const { noUsageLine, warnNoUsage, warnHoldShort } = await import("../dist/print.js");

const GATEWAY_VARS = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_PRICE", "AGENT_MODEL_API_KEY"];
/** Particle limits output to the remaining context. See https://docs.particle.ai/models-endpoint. */
const MODEL = "particle-1";
const WINDOW = 1_048_576;
const BACKUP = 943_718;

/** A server whose runs go to a Responses endpoint whose every answer stops at its length, on MODEL at $1 a million output
 *  tokens and nothing for input: a cap of $X buys X million output tokens. */
async function cutGateway(t) {
  const endpoint = await responsesEndpoint(t, "The report so far: revenue rose 12%, and", 10, { incomplete: true });
  withEnv(t, { AGENT_MODEL_BASE_URL: endpoint.url, AGENT_MODEL_API_KEY: `not-a-secret-${"gateway"}`, AGENT_MODEL: MODEL, AGENT_MODEL_PRICE: "0,1" }, GATEWAY_VARS);
  return { ...(await serve(t, { faux: undefined })), endpoint };
}

/** A run of agent `id` started with `extra`, read once it ended or paused. */
async function ended(api, id, extra = {}) {
  assert.equal((await api("POST", "/agents", agent(id))).status, 201);
  const started = await api("POST", `/agents/${id}/runs`, { input: { content: "Write the report." }, ...extra });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  await follow(api, started.body.run_id, ["input_required", "completed", "failed", "cancelled"], { deadlineMs: 60_000 });
  return (await api("GET", `/runs/${started.body.run_id}`)).body;
}

test("the Particle gateway request fits both provider catalogs", async () => {
  const catalog = await catalogPrices();
  assert.equal(catalogOutput(catalog, MODEL, undefined), WINDOW, "Particle's own entry");
  assert.equal(gatewayOutputCeiling(catalog, MODEL, undefined), BACKUP);
  assert.equal(gatewayOutputCeiling(catalog, `agent-model/${MODEL}`, undefined), BACKUP, "the gateway's route prefix names no vendor");
  assert.equal(catalogWindow(catalog, "agent-model/gpt-6.1-sol", undefined), undefined);
  const smaller = new Map(catalog).set("particle-ai/particle-1", [{ provider: "openrouter", maxTokens: 150_000 }]);
  assert.equal(gatewayOutputCeiling(smaller, MODEL, undefined), 150_000);
  assert.equal(gatewayOutputCeiling(catalog, "gpt-6.1-sol", undefined), GATEWAY_OUTPUT_MOST);
  assert.equal(catalogOutput(catalog, "cap-model", undefined), undefined);
  assert.equal(gatewayOutputCeiling(catalog, "cap-model", undefined), GATEWAY_OUTPUT, "unlisted: never a guess");
  // A catalog that lists less than GATEWAY_OUTPUT never lowers what a gateway model had; the vendor's entry wins over others.
  const listed = new Map([["m", [{ provider: "a", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, maxTokens: 8_192 }, { provider: "b", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, maxTokens: 48_000 }]]]);
  assert.equal(gatewayOutputCeiling(listed, "m", undefined), GATEWAY_OUTPUT, "no vendor: the least every entry says, never below 32,000");
  assert.equal(gatewayOutputCeiling(listed, "b/m", undefined), 48_000, "the vendor's own entry");
});

test("codex and opencode on the gateway ask the gateway model's ceiling, as pi does; on any other untranslated route, their own default", () => {
  const models = { getModel: (provider, id) => (id === MODEL ? { maxTokens: GATEWAY_OUTPUT_MOST, contextWindow: 128_000 } : undefined) };
  assert.deepEqual(routedLimits({}, { model: { provider: "agent-model", modelId: MODEL }, models }), { maxOutputTokens: GATEWAY_OUTPUT_MOST }, "the ceiling alone, never the window");
  assert.deepEqual(routedLimits({}, { model: { provider: "openai", modelId: MODEL }, models }), {}, "OpenAI's own key: codex's 32,000");
  assert.deepEqual(routedLimits({}, { model: { provider: "agent-model", modelId: "cap-model" }, models }), {}, "no entry: the adapter's own default");
});

test("pi on Particle: an answer cut at the output its cap left it fails the run in the cap's words, never completed with result.cut", async (t) => {
  const { api, endpoint } = await cutGateway(t);
  const run = await ended(api, "cap-cut-64k", { max_cost_usd: 0.016 });
  const sent = endpoint.bodies[0]?.max_output_tokens;
  assert.ok(sent < GATEWAY_OUTPUT_MOST, `the cap limited the request's output: max_output_tokens ${sent}`);
  assert.equal(run.result?.cut, undefined, `the cap cut it, not the model's output limit: ${JSON.stringify(run.result)}`);
  assert.deepEqual([run.status, run.error?.code], ["failed", "run_failed"], JSON.stringify(run.error));
  assert.match(run.error.message, CUT_BY_CAP);
  assert.deepEqual(run.error.details, { reason: "cap_cut" }, `the cap's cut, read from the answer's stop: ${JSON.stringify(run.error)}`);
});

test("pi on Particle under a ceiling above its cap: the step the cap would cut is never sent, and the run parks for a raise", async (t) => {
  const { api, endpoint } = await cutGateway(t);
  // A host that grows the cap in steps (ceiling_usd above max_cost_usd): the same $0.016 cap, a $1 ceiling.
  const run = await ended(api, "cap-park-64k", { max_cost_usd: 0.016, ceiling_usd: 1 });
  assert.equal(endpoint.bodies.length, 0, `nothing was sent cut: ${JSON.stringify(endpoint.bodies.map((body) => body.max_output_tokens))}`);
  assert.equal(run.status, "input_required", JSON.stringify({ status: run.status, error: run.error, pending: run.pending }));
  assert.equal(run.pending?.kind, "budget", JSON.stringify(run.pending));
  assert.ok(run.pending.least_cap_usd > 0.016, `the raise it asks sends the whole step: ${JSON.stringify(run.pending)}`);
});

test("pi on Particle under a ceiling too low to send the whole step: it is sent cut as without one, never parked for a raise past the ceiling", async (t) => {
  const { api, endpoint } = await cutGateway(t);
  // The whole step needs a cap near $0.94; a $0.02 ceiling could never be raised to it.
  const run = await ended(api, "cap-low-ceiling-64k", { max_cost_usd: 0.016, ceiling_usd: 0.02 });
  assert.equal(endpoint.bodies.length, 1, "sent, as with no ceiling");
  assert.ok(endpoint.bodies[0].max_output_tokens < GATEWAY_OUTPUT_MOST, `cut at the cap: ${endpoint.bodies[0].max_output_tokens}`);
  assert.equal(run.pending ?? null, null, `no park: ${JSON.stringify(run.pending)}`);
  assert.deepEqual(run.error?.details, { reason: "cap_cut" }, JSON.stringify({ status: run.status, error: run.error }));
});

test("a 48k spend clamp on the raised model ends the run without a continuation", async (t) => {
  const { api, endpoint } = await cutGateway(t);
  const run = await ended(api, "limit-cut-48k", { max_cost_usd: 0.048 });
  assert.equal(endpoint.bodies.length, 1);
  const sent = endpoint.bodies[0].max_output_tokens;
  assert.ok(sent > GATEWAY_OUTPUT && sent <= 48_000, String(sent));
  assert.equal(run.error?.details?.reason, "cap_cut");
});

test("a $0.20 cap admits Particle, books actual usage and stops on a spend cut above 32k", async (t) => {
  const { api, endpoint } = await cutGateway(t);
  const run = await ended(api, "small-balance", { max_cost_usd: 0.20 });
  assert.equal(endpoint.bodies.length, 1);
  const sent = endpoint.bodies[0].max_output_tokens;
  assert.ok(sent > 190_000 && sent <= 200_000, String(sent));
  assert.equal(run.cost.usd, 10 / 1e6);
  assert.equal(run.error?.details?.reason, "cap_cut", JSON.stringify(run.error));
});

test("the request hold fits the available $0.20 before and after raising the ceiling", async () => {
  const price = { input: 0, output: 1, cacheRead: 0, cacheWrite: 0 };
  for (const outputCeiling of [64_000, BACKUP]) {
    const model = { id: MODEL, chargedBy: "particle", api: "openai-responses", price, outputCeiling, baseCeiling: 32_000 };
    const judge = beforeRequestOf({ capUsd: () => 0.20, modelOf: () => model });
    const request = { model: MODEL, key: "s", label: "s", turn: 1, maxTurns: null, inFlight: [], spentUsd: 0, inputTokensMax: 100, outputTokensAsked: outputCeiling };
    const admitted = await judge(request);
    assert.equal(admitted.holdUsd, Math.min(outputCeiling / 1e6, 0.20));
    assert.equal(admitted.outputTokensMax, Math.min(outputCeiling, 200_000));
    const claim = beforeRequestOf({ capUsd: () => 0.20, allowances: () => [{ provider: "particle", usd: 0.20 }], modelOf: () => model });
    const sponsored = await claim(request);
    assert.equal(sponsored.holdUsd, admitted.holdUsd);
    assert.equal(sponsored.outputTokensMax, admitted.outputTokensMax);
    const later = await judge({ ...request, spentUsd: 0.16 });
    assert.ok(later.outputTokensMax <= 40_000 && later.outputTokensMax > 39_990);
    assert.equal(later.capCut?.capUsd, 0.20);
  }
});

test("a gateway model raised past 32,000 is capped with a base ceiling of 32,000: a request with no usage is booked at its input and 32,000 output tokens, below its full hold", async () => {
  const env = { ...process.env, AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1", AGENT_MODEL: MODEL, AGENT_MODEL_PRICE: "30,180", AGENT_MODEL_API_KEY: `not-a-secret-${"gateway"}` };
  const capModel = capModelOf(await routeOf(undefined, env, "default", PI_WIRES));
  assert.deepEqual([capModel.outputCeiling, capModel.baseCeiling], [BACKUP, GATEWAY_OUTPUT]);
  const unlisted = capModelOf(await routeOf(undefined, { ...env, AGENT_MODEL: "cap-model" }, "default", PI_WIRES));
  assert.deepEqual([unlisted.outputCeiling, unlisted.baseCeiling], [GATEWAY_OUTPUT, undefined], "a gateway model at 32,000 has none");
  const worst = (input, output) => pricingOf(capModel.price)(input, output);
  for (const input of [1_000, 100_000]) {
    const verdict = await beforeRequestOf({ capUsd: () => 1_000, modelOf: () => capModel })({ model: capModel.id, key: "s", label: "s", turn: 1, maxTurns: null, inFlight: [], spentUsd: 0, inputTokensMax: input, outputTokensAsked: BACKUP });
    assert.ok(Math.abs(verdict.holdUsd - worst(input, BACKUP)) < 1e-9, `held at its whole output: ${verdict.holdUsd}`);
    assert.ok(Math.abs(verdict.noUsageUsd - worst(input, GATEWAY_OUTPUT)) < 1e-9, `booked with no usage at 32,000 out: ${verdict.noUsageUsd}`);
  }
  // Its warn line, one per no-usage booking: ids and figures only.
  assert.match(noUsageLine({ run: "r1", session: "root", turn: 3, harness: "pi", model: MODEL, bookedUsd: 5.76, heldUsd: 11.52, rule: "lost:cut" }), /event=cap_no_usage run=r1 session=root turn=3 harness=pi model=particle-1 rule=lost:cut booked_usd=5\.76 held_usd=11\.52$/);
});

test("pi on Particle: a short prompt allows the backup's full ceiling, and its cut there is the model's output limit: completed, with result.cut", async (t) => {
  const { api, endpoint } = await cutGateway(t);
  const run = await ended(api, "limit-cut-64k");
  const sent = endpoint.bodies[0]?.max_output_tokens;
  assert.equal(sent, BACKUP);
  assert.equal(run.status, "completed", JSON.stringify(run.error));
  assert.equal(run.result?.cut?.reason, "output_limit", JSON.stringify(run.result));
});

test("a no-usage booking's line and a short hold's go to stderr as warnings (line-out.ts errLine, so exported logs count them), never console.warn alone", (t) => {
  const errors = [];
  const warns = [];
  t.mock.method(console, "error", (line) => errors.push(line));
  t.mock.method(console, "warn", (line) => warns.push(line));
  warnNoUsage("r1", "pi", { type: "request_end", key: "root", turn: 3, noUsage: { model: MODEL, bookedUsd: 5.76, heldUsd: 11.52, rule: "lost:cut" } });
  warnHoldShort("r1", "pi", { type: "request_end", key: "root", turn: 4, holdShort: { model: MODEL, boundTokens: 100, billedTokens: 200, heldUsd: 1, billedUsd: 2 } });
  warnNoUsage("r1", "pi", { type: "request_start", key: "root", turn: 5 });
  assert.deepEqual(warns, []);
  assert.equal(errors.length, 2, errors.join("\n"));
  assert.match(errors[0], /event=cap_no_usage run=r1 session=root turn=3 harness=pi /);
  assert.match(errors[1], /event=cap_hold_short run=r1 session=root turn=4 harness=pi /);
});
