// A gateway model's output ceiling is never more than what serves it takes: a listed maximum under 32,000 is asked as it
// is, and the cap holds the request at it.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { agent, follow, responsesEndpoint, scratch, serve, withEnv } from "./support.mjs";

const { catalogPrices, GATEWAY_OUTPUT, GATEWAY_OUTPUT_MOST, gatewayOutputCeiling, providerModels } = await import("../dist/model.js");
const { messagesFetch, routeOf } = await import("../dist/runner/model-route.js");
const { capModelOf, PI_WIRES } = await import("../dist/runner/adapter-run-spec.js");
const { claudeOf, loweredCeiling } = await import("../dist/adapters.js");
const { harnessOf, HARNESS_MODULES_ENV } = await import("../dist/harness-table.js");
const { openTierProxies } = await import("../dist/runner/adapters/pi.js");
const { modelPortFor } = await import("@parcha/agentrun-kernel");
const { memorySessionStore } = await import("@parcha/agentrun-kernel/testing");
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

test("Gemini 4 Argon and Carbon keep 32,768 in every id form", async () => {
  const catalog = await catalogPrices();
  for (const id of ["gemini-4-argon", "google/gemini-4-argon", "agent-model/gemini-4-argon", "gemini-4-carbon", "google/gemini-4-carbon", "agent-model/google/gemini-4-carbon"]) {
    assert.equal(gatewayOutputCeiling(catalog, id, undefined), 32_768, id);
  }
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

test("a harness run from the table (Goose's way) is given a ceiling under 32,000 for its adapter's proxy", async (t) => {
  const path = join(await scratch(t), "acme.mjs");
  writeFileSync(path, `export const entries = (_builtins, kit) => ({ acme: kit.adapterEntry({
  id: "acme", label: "Acme", wire: "anthropic-messages", steer: false, rerunsStarted: false, recoversCutAnswers: 0,
  runMib: 64, thinking: ["high"], ownModel: false,
  install: { npmLine: "acme install", spec: "acme@1.0.0", codes: { install: "ACME_MISSING", pins: "ACME_PINS" } },
  nativeTools: {}, policy: () => ({ route: () => undefined }),
}, (launch) => ({ id: "acme", launched: launch.maxOutputTokens })) });\n`);
  const env = { ...process.env, ...gatewayEnv("http://127.0.0.1:9/v1", "agent-model/qwen3.8-27b"), [HARNESS_MODULES_ENV]: JSON.stringify([path]) };
  const adapter = await harnessOf(env, "acme").adapter(env, { model: { provider: "agent-model", modelId: "qwen3.8-27b" }, models: { getModel: () => ({ maxTokens: QWEN }) } });
  assert.equal(adapter.launched, QWEN);
});

for (const small of ["qwen3.8-27b", "gpt-4o", "gpt-4o-mini"]) {
  test(`a tier's request is held to its own model's ceiling, not the session's: ${small} beside Claude`, async (t) => {
    const endpoint = await responsesEndpoint(t, "Done.", 10);
    const env = { ...process.env, ...gatewayEnv(endpoint.url, "claude-sonnet-5-5"), AGENT_MODEL_FAST: small, AGENT_MODEL_FAST_PRICE: "1,2", AGENT_MODEL_STRONG: "claude-opus-5-5", AGENT_MODEL_STRONG_PRICE: "3,4" };
    const tiers = new Map();
    for (const tier of ["fast", "strong"]) tiers.set(tier, await routeOf(undefined, env, tier, PI_WIRES));
    const capModels = new Map([...tiers.values()].map((route) => [route.model, capModelOf(route)]));
    const held = [];
    const beforeRequest = beforeRequestOf({ capUsd: () => 1_000, modelOf: (id) => capModels.get(id) });
    const booking = await modelPortFor(await (await memorySessionStore()).open("s1"), {
      key: "s1",
      beforeRequest: async (request) => {
        const verdict = await beforeRequest(request);
        held.push([request.model, verdict.holdUsd, request.inputTokensMax]);
        return verdict;
      },
    });
    const proxies = await openTierProxies(tiers, booking.models, (text) => text);
    t.after(() => proxies.close());
    for (const tier of ["fast", "strong"]) {
      const port = proxies.port("node", tier);
      // Each tier's proxy speaks its own model's wire: Claude's is Messages, the others' Responses.
      const messages = port.api === "anthropic-messages";
      assert.equal(messages, tier === "strong", `${port.model}'s wire is ${port.api}`);
      const answer = await fetch(`${port.url}${messages ? "/v1/messages" : "/v1/responses"}`, {
        method: "POST",
        headers: { authorization: `Bearer ${port.key}`, "content-type": "application/json", ...(messages ? { "anthropic-version": "2023-06-01" } : {}) },
        body: JSON.stringify(messages
          ? { model: port.model, max_tokens: GATEWAY_OUTPUT, stream: true, messages: [{ role: "user", content: "Say hi." }] }
          : { model: port.model, max_output_tokens: GATEWAY_OUTPUT, stream: true, store: false, input: [{ role: "user", content: [{ type: "input_text", text: "Say hi." }] }] }),
      });
      assert.equal(answer.status, 200, `${tier} ${port.model} ${port.api} ${port.key === undefined}: ${await answer.text()}`);
    }
    assert.deepEqual(endpoint.bodies.map((body) => [body.model, body.max_output_tokens ?? body.max_tokens]), [[small, QWEN], ["claude-opus-5-5", GATEWAY_OUTPUT]]);
    for (const [[model, holdUsd, input], output] of [[held[0], QWEN], [held[1], GATEWAY_OUTPUT]]) {
      assert.ok(Math.abs(holdUsd - pricingOf(capModels.get(model).price)(input, output)) < 1e-9, `${model}: ${holdUsd}`);
    }
  });
}
