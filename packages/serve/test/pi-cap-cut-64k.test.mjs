// A gateway model's output ceiling is its catalog's most output, at most 64,000 (model.ts gatewayOutputCeiling): Particle-1,
// which the catalog lists at 131,072, asks 64,000 where every gateway model asked 32,000. The cap's cut still stops a capped
// run on it, as on a 32,000-token model (pi-cap-cut.test.mjs): an answer cut at the output its cap left it fails the run
// with `details.reason` `cap_cut`, never completed with result.cut. That includes a cap the old ceiling would have left
// whole (48,000 tokens bought: above 32,000, under 64,000). pi through a gateway (a Responses endpoint on loopback whose
// every answer stops at its length), priced on output only, so the cap buys a known output.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, follow, responsesEndpoint, serve, withEnv } from "./support.mjs";

const { CUT_BY_CAP } = await import("../dist/runner/loop-contract.js");
const { catalogOutput, catalogPrices, GATEWAY_OUTPUT, GATEWAY_OUTPUT_MOST, gatewayOutputCeiling } = await import("../dist/model.js");
const { routedLimits } = await import("../dist/adapters.js");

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

test("pi at a 64,000 ceiling: a cap that buys 48,000 tokens, which the old 32,000 ceiling sent whole, now cuts the answer and fails cap_cut", async (t) => {
  const { api, endpoint } = await cutGateway(t);
  const run = await ended(api, "cap-cut-48k", { max_cost_usd: 0.048 });
  const sent = endpoint.bodies[0]?.max_output_tokens;
  assert.ok(sent > GATEWAY_OUTPUT && sent < GATEWAY_OUTPUT_MOST, `sent between the old ceiling and the new: max_output_tokens ${sent}`);
  assert.equal(run.result?.cut, undefined, JSON.stringify(run.result));
  assert.deepEqual([run.status, run.error?.code, run.error?.details], ["failed", "run_failed", { reason: "cap_cut" }], JSON.stringify(run.error));
  assert.match(run.error.message, CUT_BY_CAP);
});

test("pi at a 64,000 ceiling: an uncapped run asks for 64,000, and its cut there is the model's output limit: completed, with result.cut", async (t) => {
  const { api, endpoint } = await cutGateway(t);
  const run = await ended(api, "limit-cut-64k");
  assert.equal(endpoint.bodies[0]?.max_output_tokens, GATEWAY_OUTPUT_MOST, "uncapped: the request asks for the ceiling");
  assert.equal(run.status, "completed", JSON.stringify(run.error));
  assert.equal(run.result?.cut?.reason, "output_limit", JSON.stringify(run.result));
});
