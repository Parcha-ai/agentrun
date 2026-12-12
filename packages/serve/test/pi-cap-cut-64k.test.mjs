// A gateway model's output ceiling is its catalog's most output, at most 64,000 (model.ts gatewayOutputCeiling): Particle-1,
// which the catalog lists at 131,072, asks 64,000 where every gateway model asked 32,000. Each request is sent with the
// least of that ceiling and what the cap's room pays for at the model's price (kernel cap rule.ts judgeModel). The cap's
// cut still stops a capped run on it as on a 32,000-token model (pi-cap-cut.test.mjs): an answer cut at an output the cap
// left it under 32,000 fails the run with `details.reason` `cap_cut`. One the cap still sent with 32,000 or more ends as it
// did before the raise, when 32,000 was all it was sent with: completed on its partial answer, with result.cut
// `output_limit` (CapModel.baseCeiling, model.ts gatewayBaseCeiling). A request that reports no usage is booked at its
// input and 32,000 output tokens, as before the raise, never its 64,000-token hold. pi through a gateway (a Responses
// endpoint on loopback whose every answer stops at its length), priced on output only, so the cap buys a known output.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, follow, responsesEndpoint, serve, withEnv } from "./support.mjs";

const { CUT_BY_CAP } = await import("../dist/runner/loop-contract.js");
const { catalogOutput, catalogPrices, GATEWAY_OUTPUT, GATEWAY_OUTPUT_MOST, gatewayOutputCeiling } = await import("../dist/model.js");
const { routedLimits } = await import("../dist/adapters.js");
const { routeOf } = await import("../dist/runner/model-route.js");
const { capModelOf, PI_WIRES } = await import("../dist/runner/adapter-run-spec.js");
const { beforeRequestOf, pricingOf } = await import("@parcha/agentrun-kernel/kernel/cap");
const { noUsageLine, warnNoUsage, warnHoldShort } = await import("../dist/print.js");

const GATEWAY_VARS = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_PRICE", "AGENT_MODEL_API_KEY"];
/** A gateway model the catalog lists with more output than GATEWAY_OUTPUT_MOST: Particle's own provider, 131,072. */
const MODEL = "particle-1";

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

test("a gateway model's ceiling is its catalog's most output, at most 64,000; one the catalog lists none for keeps 32,000", async () => {
  const catalog = await catalogPrices();
  assert.equal(catalogOutput(catalog, MODEL, undefined), 131_072, "Particle's own entry");
  assert.equal(gatewayOutputCeiling(catalog, MODEL, undefined), GATEWAY_OUTPUT_MOST);
  assert.equal(gatewayOutputCeiling(catalog, `agent-model/${MODEL}`, undefined), GATEWAY_OUTPUT_MOST, "the gateway's route prefix names no vendor");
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

test("pi at a 64,000 ceiling: an answer cut at the output its cap left it fails the run in the cap's words, never completed with result.cut", async (t) => {
  const { api, endpoint } = await cutGateway(t);
  const run = await ended(api, "cap-cut-64k", { max_cost_usd: 0.016 });
  const sent = endpoint.bodies[0]?.max_output_tokens;
  assert.ok(sent < GATEWAY_OUTPUT_MOST, `the cap limited the request's output: max_output_tokens ${sent}`);
  assert.equal(run.result?.cut, undefined, `the cap cut it, not the model's output limit: ${JSON.stringify(run.result)}`);
  assert.deepEqual([run.status, run.error?.code], ["failed", "run_failed"], JSON.stringify(run.error));
  assert.match(run.error.message, CUT_BY_CAP);
  assert.deepEqual(run.error.details, { reason: "cap_cut" }, `the cap's cut, read from the answer's stop: ${JSON.stringify(run.error)}`);
});

test("pi at a 64,000 ceiling: a cap that buys 48,000 tokens, which the old 32,000 ceiling sent whole, sends 48,000 and its cut there is the model's output limit: completed, with result.cut", async (t) => {
  const { api, endpoint } = await cutGateway(t);
  const run = await ended(api, "limit-cut-48k", { max_cost_usd: 0.048 });
  const sent = endpoint.bodies[0]?.max_output_tokens;
  assert.ok(sent > GATEWAY_OUTPUT && sent < GATEWAY_OUTPUT_MOST, `sent with what the cap's room pays for, between the old ceiling and the new: max_output_tokens ${sent}`);
  assert.equal(run.status, "completed", JSON.stringify(run.error));
  assert.equal(run.result?.cut?.reason, "output_limit", JSON.stringify(run.result));
});

test("a gateway model raised past 32,000 is capped with a base ceiling of 32,000: a request with no usage is booked at its input and 32,000 output tokens, not its 64,000-token hold", async () => {
  const env = { ...process.env, AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1", AGENT_MODEL: MODEL, AGENT_MODEL_PRICE: "30,180", AGENT_MODEL_API_KEY: `not-a-secret-${"gateway"}` };
  const capModel = capModelOf(await routeOf(undefined, env, "default", PI_WIRES));
  assert.deepEqual([capModel.outputCeiling, capModel.baseCeiling], [GATEWAY_OUTPUT_MOST, GATEWAY_OUTPUT]);
  const unlisted = capModelOf(await routeOf(undefined, { ...env, AGENT_MODEL: "cap-model" }, "default", PI_WIRES));
  assert.deepEqual([unlisted.outputCeiling, unlisted.baseCeiling], [GATEWAY_OUTPUT, undefined], "a gateway model at 32,000 has none");
  const worst = (input, output) => pricingOf(capModel.price)(input, output);
  for (const input of [1_000, 100_000]) {
    const verdict = await beforeRequestOf({ capUsd: () => 1_000, modelOf: () => capModel })({ model: capModel.id, key: "s", label: "s", turn: 1, maxTurns: null, inFlight: [], spentUsd: 0, inputTokensMax: input, outputTokensAsked: GATEWAY_OUTPUT_MOST });
    assert.ok(Math.abs(verdict.holdUsd - worst(input, GATEWAY_OUTPUT_MOST)) < 1e-9, `held at its whole output: ${verdict.holdUsd}`);
    assert.ok(Math.abs(verdict.noUsageUsd - worst(input, GATEWAY_OUTPUT)) < 1e-9, `booked with no usage at 32,000 out: ${verdict.noUsageUsd}`);
  }
  // Its warn line, one per no-usage booking: ids and figures only.
  assert.match(noUsageLine({ run: "r1", session: "root", turn: 3, harness: "pi", model: MODEL, bookedUsd: 5.76, heldUsd: 11.52, rule: "lost:cut" }), /event=cap_no_usage run=r1 session=root turn=3 harness=pi model=particle-1 rule=lost:cut booked_usd=5\.76 held_usd=11\.52$/);
});

test("pi at a 64,000 ceiling: an uncapped run asks for 64,000, and its cut there is the model's output limit: completed, with result.cut", async (t) => {
  const { api, endpoint } = await cutGateway(t);
  const run = await ended(api, "limit-cut-64k");
  assert.equal(endpoint.bodies[0]?.max_output_tokens, GATEWAY_OUTPUT_MOST, "uncapped: the request asks for the ceiling");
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
