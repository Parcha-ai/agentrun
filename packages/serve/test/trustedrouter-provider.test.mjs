// TrustedRouter on Pi: its catalog (serve's OpenRouter entries that TrustedRouter serves, at TrustedRouter's price), the
// requests pi-ai sends it, and the key that selects it. Every request here goes to a fake fetch: none reaches TrustedRouter.
import assert from "node:assert/strict";
import { test } from "node:test";
import { catalogPrice, catalogPrices, harnessRuns, hostModel, MODEL_KEYS, modelKeys, PROVIDER_KEYS, providerModels, unpricedModels } from "../dist/model.js";
import { pickerCandidates } from "../dist/model-form.js";
import { SECRET_NAMES } from "../dist/secrets.js";
import { TRUSTEDROUTER_MODELS } from "../dist/trustedrouter-models.js";

const KEY = `not-a-secret-${"trustedrouter"}`;
const ROUTER = `not-a-secret-${"openrouter"}`;
const env = { TRUSTEDROUTER_API_KEY: KEY };
const user = { role: "user", content: "Read a.txt.", timestamp: 0 };
const tools = [{ name: "read_file", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }];
const sse = (events) => new Response(events.map((event) => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
const chunk = (model, delta, finish_reason = null) => ({ id: "chat-test", object: "chat.completion.chunk", model, choices: [{ index: 0, delta, finish_reason }] });

test("TrustedRouter's catalog is serve's OpenRouter entries it serves, on TrustedRouter's API at its own price", async () => {
  const models = await providerModels(env);
  const listed = models.getModels("trustedrouter");
  assert.ok(listed.length > 100, `${listed.length} models`);
  assert.deepEqual(listed.map((model) => model.id).sort(), Object.keys(TRUSTEDROUTER_MODELS).sort(), "each snapshot row is listed, and nothing else");
  for (const model of listed) {
    const openrouter = models.getModel("openrouter", model.id);
    assert.ok(openrouter, `${model.id} is an OpenRouter id serve lists`);
    assert.equal(model.provider, "trustedrouter");
    assert.equal(model.api, openrouter.api, `${model.id} keeps OpenRouter's wire`);
    assert.equal(model.baseUrl, model.api === "anthropic-messages" ? "https://api.trustedrouter.com" : "https://api.trustedrouter.com/v1", model.id);
    assert.deepEqual(model.cost, TRUSTEDROUTER_MODELS[model.id].cost, `${model.id} is priced at TrustedRouter's price`);
    assert.equal(model.contextWindow, TRUSTEDROUTER_MODELS[model.id].contextWindow, model.id);
  }
  const terra = models.getModel("trustedrouter", "openai/gpt-6.1-terra");
  assert.ok(terra.cost.input >= models.getModel("openrouter", "openai/gpt-6.1-terra").cost.input, "never held below OpenRouter's list price for the same model");
  assert.deepEqual(catalogPrice(await catalogPrices(), "trustedrouter/openai/gpt-6.1-terra", "trustedrouter"), terra.cost);
  assert.deepEqual(await unpricedModels(env, "trustedrouter/openai/gpt-6.1-terra"), []);
  // An added OpenRouter model (local-models.ts ADDED_MODELS) is TrustedRouter's too where TrustedRouter serves it.
  assert.ok(models.getModel("trustedrouter", "openai/gpt-6.2-sol"), "GPT-6.2 Sol, which pi-ai's catalog does not list yet");
});

test("a Chat Completions model goes to TrustedRouter's /v1/chat/completions as OpenRouter's would, on the TrustedRouter key", async () => {
  const models = await providerModels(env);
  const model = models.getModel("trustedrouter", "openai/gpt-6.1-terra");
  const requests = [];
  const fetch = async (url, init) => {
    requests.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) });
    return sse([chunk(model.id, { content: "Done." }), chunk(model.id, {}, "stop"), { choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }, "[DONE]"]);
  };
  const answer = await models.completeSimple(model, { messages: [user], tools }, { fetch, reasoning: "high", sessionId: "conversation-one" });
  assert.equal(answer.stopReason, "stop", answer.errorMessage);
  const [request] = requests;
  assert.equal(request.url, "https://api.trustedrouter.com/v1/chat/completions");
  assert.equal(request.headers.get("authorization"), `Bearer ${KEY}`);
  assert.equal(request.headers.get("x-session-id"), "conversation-one", "OpenRouter's session affinity header");
  assert.equal(request.body.model, "openai/gpt-6.1-terra", "OpenRouter's id, whole");
  assert.deepEqual(request.body.reasoning, { effort: "high" }, "OpenRouter's reasoning object");
  assert.notEqual(answer.usage.cost.totalFromProvider, true, "priced from the catalog, never read as billed");
  assert.ok(answer.usage.cost.total > 0);
});

test("a Claude model goes to TrustedRouter's /v1/messages, with OpenRouter's id and the key as x-api-key", async () => {
  const models = await providerModels(env);
  const model = models.getModel("trustedrouter", "anthropic/claude-sonnet-5.5");
  assert.equal(model.api, "anthropic-messages");
  assert.equal(model.compat.supportsMidConvoEffort, false, "no thinking.block_binding, whose beta headers TrustedRouter does not pass on");
  const requests = [];
  const fetch = async (url, init) => {
    requests.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) });
    const events = [
      ["message_start", { type: "message_start", message: { id: "msg_test", type: "message", role: "assistant", model: model.id, content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 1 } } }],
      ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Done." } }],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 10 } }],
      ["message_stop", { type: "message_stop" }],
    ];
    return new Response(events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  };
  const answer = await models.completeSimple(model, { messages: [user], tools }, { fetch, sessionId: "conversation-one" });
  assert.equal(answer.stopReason, "stop", answer.errorMessage);
  const [request] = requests;
  assert.equal(new URL(request.url).origin + new URL(request.url).pathname, "https://api.trustedrouter.com/v1/messages");
  assert.equal(request.headers.get("x-api-key"), KEY);
  assert.equal(request.headers.get("x-session-id"), "conversation-one");
  assert.equal(request.body.model, "anthropic/claude-sonnet-5.5");
  assert.equal(request.body.thinking?.block_binding, undefined);
});

test("a TrustedRouter key gives Pi its default and picker, after a direct provider's key and OpenRouter's", async () => {
  assert.deepEqual(MODEL_KEYS.map((row) => row.id), ["anthropic", "openai", "particle", "google", "xai", "deepseek", "openrouter", "trustedrouter"]);
  assert.equal(hostModel(env), "trustedrouter/openai/gpt-6.1-terra");
  assert.equal(hostModel({ ...env, OPENROUTER_API_KEY: ROUTER }), "openrouter/openai/gpt-6.1-terra", "OpenRouter's key, saved first, keeps its default");
  assert.equal(hostModel({ ...env, OPENAI_API_KEY: "not-a-secret" }), "openai/gpt-6.1-terra", "a direct key precedes a router's");
  assert.ok((await pickerCandidates(env, "pi")).includes("trustedrouter/anthropic/claude-sonnet-5.5"));
  assert.ok((await pickerCandidates(env, "pi")).includes("trustedrouter/openai/gpt-6.1-terra"));
  assert.ok(!(await pickerCandidates(env, "pi")).some((id) => id.startsWith("trustedrouter/particle")), "TrustedRouter does not serve Particle-1");
  assert.equal(harnessRuns(env, "trustedrouter/openai/gpt-6.1-terra", "pi"), true);
  assert.ok(SECRET_NAMES.includes("TRUSTEDROUTER_API_KEY"), "the launcher takes the key out of process environments");
  assert.deepEqual(PROVIDER_KEYS.trustedrouter, ["TRUSTEDROUTER_API_KEY"]);
  assert.deepEqual(modelKeys({ ...env, OPENROUTER_API_KEY: ROUTER }, "trustedrouter/openai/gpt-6.1-terra"), ["TRUSTEDROUTER_API_KEY"], "a run is handed its own provider's key alone");
});
