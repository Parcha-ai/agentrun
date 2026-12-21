// A gateway model's output ceiling is never more than what serves it takes: a listed maximum under 32,000 is asked as it
// is, and the cap holds the request at it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, follow, responsesEndpoint, serve, withEnv } from "./support.mjs";

const { catalogPrices, GATEWAY_OUTPUT, GATEWAY_OUTPUT_MOST, gatewayOutputCeiling, providerModels } = await import("../dist/model.js");
const { messagesFetch, routeOf } = await import("../dist/runner/model-route.js");
const { capModelOf, PI_WIRES } = await import("../dist/runner/adapter-run-spec.js");
const { claudeOf, loweredCeiling } = await import("../dist/adapters.js");
const { beforeRequestOf, pricingOf } = await import("@parcha/agentrun-kernel/kernel/cap");

const QWEN = 16_384;
const GATEWAY_VARS = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_PRICE", "AGENT_MODEL_API_KEY"];
const gatewayEnv = (url, model) => ({ AGENT_MODEL_BASE_URL: url, AGENT_MODEL_API_KEY: `not-a-secret-${"gateway"}`, AGENT_MODEL: model, AGENT_MODEL_PRICE: "1,2" });
const listing = (maxTokens) => new Map([["m", [{ provider: "a", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, maxTokens }]]]);

test("a listed maximum is the ceiling, at most 64,000; none listed is 32,000", () => {
  assert.equal(gatewayOutputCeiling(listing(8_192), "m", undefined), 8_192);
  assert.equal(gatewayOutputCeiling(listing(48_000), "m", undefined), 48_000);
  assert.equal(gatewayOutputCeiling(listing(128_000), "m", undefined), GATEWAY_OUTPUT_MOST);
  assert.equal(gatewayOutputCeiling(listing(8_192), "unlisted", undefined), GATEWAY_OUTPUT);
});

test("Qwen3.8 27B is asked no more than 16,384 in every id form, whichever provider behind the gateway answers", async () => {
  const catalog = await catalogPrices();
  for (const id of ["qwen3.8-27b", "qwen-3.8-27b", "cerebras/qwen-3.8-27b", "qwen/qwen3.8-27b", "groq/qwen/qwen3.8-27b", "agent-model/qwen3.8-27b", "agent-model/cerebras/qwen-3.8-27b"]) {
    assert.equal(gatewayOutputCeiling(catalog, id, undefined), QWEN, id);
  }
  assert.equal(gatewayOutputCeiling(catalog, "qwen-3.8-27b", "cerebras"), QWEN, "a ref that names Cerebras still goes through the gateway");
});

test("a token plan's own output limit does not cut the model on the gateway", async () => {
  const catalog = await catalogPrices();
  assert.equal(gatewayOutputCeiling(catalog, "kimi-k2.7-code", undefined), GATEWAY_OUTPUT);
  assert.equal(gatewayOutputCeiling(catalog, "fireworks/kimi-k2.7-code", undefined), GATEWAY_OUTPUT);
});

test("the cap holds a Qwen request at 16,384 output tokens", async () => {
  const capModel = capModelOf(await routeOf(undefined, { ...process.env, ...gatewayEnv("http://127.0.0.1:9/v1", "cerebras/qwen-3.8-27b") }, "default", PI_WIRES));
  assert.deepEqual([capModel.outputCeiling, capModel.baseCeiling], [QWEN, undefined]);
  const verdict = await beforeRequestOf({ capUsd: () => 1_000, modelOf: () => capModel })({ model: capModel.id, key: "s", label: "s", turn: 1, maxTurns: null, inFlight: [], spentUsd: 0, inputTokensMax: 1_000, outputTokensAsked: GATEWAY_OUTPUT });
  assert.ok(Math.abs(verdict.holdUsd - pricingOf(capModel.price)(1_000, QWEN)) < 1e-9, String(verdict.holdUsd));
});

test("pi on the gateway asks Qwen for 16,384 output tokens, with no thinking budget beside it", async (t) => {
  const endpoint = await responsesEndpoint(t, "Done.", 10);
  withEnv(t, gatewayEnv(endpoint.url, "qwen3.8-27b"), GATEWAY_VARS);
  const { api } = await serve(t, { faux: undefined });
  assert.equal((await api("POST", "/agents", agent("qwen-ceiling"))).status, 201);
  const started = await api("POST", "/agents/qwen-ceiling/runs", { input: { content: "Write the report." } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 60_000 });
  assert.ok(endpoint.bodies.length > 0);
  for (const body of endpoint.bodies) {
    assert.equal(body.max_output_tokens, QWEN);
    assert.equal(body.thinking, undefined);
    assert.equal(body.reasoning?.max_tokens, undefined);
  }
});

test("a Messages caller that asks a gateway model for more than its ceiling is held to it; another provider's ask is sent as it is", async () => {
  const sent = [];
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
  const models = { streamSimple: (_model, _context, options) => (async function* () {
    sent.push(options.maxTokens);
    yield { type: "done", reason: "stop", message: { content: [{ type: "text", text: "hi" }], usage, stopReason: "stop" } };
  })() };
  const base = (await providerModels({ OPENROUTER_API_KEY: `not-a-secret-${"route"}` })).getModel("openrouter", "deepseek/deepseek-chat");
  for (const [provider, max_tokens] of [["agent-model", 32_000], ["agent-model", 512], ["openrouter", 32_000]]) {
    const fetch = messagesFetch(models, { ...base, provider, maxTokens: QWEN });
    await (await fetch("https://model-route.invalid/v1/messages", { method: "POST", body: JSON.stringify({ model: "route", max_tokens, stream: true, messages: [{ role: "user", content: "Say hi." }] }) })).text();
  }
  assert.deepEqual(sent, [QWEN, 512, 32_000]);
});

test("Claude Code on the gateway is given a ceiling under 32,000 to hold each request to, and none otherwise", async (t) => {
  withEnv(t, gatewayEnv("http://127.0.0.1:9/v1", "qwen3.8-27b"), GATEWAY_VARS);
  const given = [];
  const claude = async () => ({ CLAUDE_AGENT_SDK_VERSION: "0", CLAUDE_AGENT_SDK_INSTALL: "install", claudeAgentPlatform: () => "linux-x64", verifyClaudeAgentCliAsync: async () => {}, claudeAgentAdapter: (options) => (given.push(options), {}) });
  const needs = (modelId, maxTokens) => ({ model: { provider: "agent-model", modelId }, models: { getModel: () => ({ maxTokens }) } });
  for (const [modelId, maxTokens] of [["qwen3.8-27b", QWEN], ["claude-opus-5-5", GATEWAY_OUTPUT_MOST]]) await claudeOf(process.env, needs(modelId, maxTokens), claude, async () => ({ sdk: {}, sdkVersion: "0", mcp: {} }));
  assert.deepEqual(given.map((options) => options.maxOutputTokens), [QWEN, undefined]);
  assert.deepEqual(loweredCeiling({ ...needs("qwen3.8-27b", QWEN), model: { provider: "openrouter", modelId: "qwen/qwen3.8-27b" } }), {}, "not the gateway's");
});
