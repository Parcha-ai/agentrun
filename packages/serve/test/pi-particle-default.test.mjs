// pi's default model is Particle-1 wherever a model key here reaches it: Particle's own key (`particle/particle-1`), else
// OpenRouter's (`openrouter/particle-ai/particle-1`), ahead of Anthropic's and OpenAI's. Where no key reaches it, pi keeps
// its key's default; the host's own AGENT_MODEL still wins, behind a gateway too; every other harness keeps its own.
// Each route is priced at Particle's list price: a capped launch is let through, the hold and the booking take the list
// price, and the request goes to the provider the model names. No network: upstreams are fetches standing in for
// api.particle.ai and openrouter.ai, the gateway a stand-in on loopback, and every key a dummy.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { hostModel, MODEL_PROVIDER, modelSource, unpricedModels } from "../dist/model.js";
import { PARTICLE_1_PRICE } from "../dist/local-models.js";
import { blockersOf } from "../dist/runnable.js";
import { routeOf } from "../dist/runner/model-route.js";
import { capModelOf } from "../dist/runner/adapter-run-spec.js";
import { openTierProxies } from "../dist/runner/adapters/pi.js";
import { sessionProvider } from "../dist/port-models.js";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { freePort } from "./fixtures/ports.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";

/** Each model key, a dummy: built, so no key-shaped literal sits in the source the export scans. */
const KEYS = { ANTHROPIC_API_KEY: `not-a-secret-${"anthropic"}`, OPENAI_API_KEY: `not-a-secret-${"openai"}`, PARTICLE_API_KEY: `not-a-secret-${"particle"}`, OPENROUTER_API_KEY: `not-a-secret-${"openrouter"}` };
const keyed = (...ids) => Object.fromEntries(ids.map((id) => [`${id.toUpperCase()}_API_KEY`, KEYS[`${id.toUpperCase()}_API_KEY`]]));
/** Every variable that names a model source, unset for a test that sets only its own. */
const SOURCES = [...Object.keys(KEYS), "ANTHROPIC_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_CODEX", "AGENT_MODEL_BASE_URL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_GATEWAY_IDS"];
const GATEWAY = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1" };
const DIRECT = "particle/particle-1";
const ROUTER = "openrouter/particle-ai/particle-1";

/** pi's default by the keys held: before this change, the first key row's model (Anthropic's, OpenAI's, Particle's, then
 *  OpenRouter's GPT-6.1 Terra). */
const PI_DEFAULTS = [
  [["particle"], DIRECT],
  [["anthropic", "particle"], DIRECT],
  [["openai", "particle"], DIRECT],
  [["anthropic", "openai", "particle"], DIRECT],
  [["particle", "openrouter"], DIRECT],
  [["anthropic", "openai", "particle", "openrouter"], DIRECT],
  [["openrouter"], ROUTER],
  [["anthropic", "openrouter"], ROUTER],
  [["openai", "openrouter"], ROUTER],
  [["anthropic", "openai", "openrouter"], ROUTER],
  // No key that reaches Particle-1: the key's own default, as before.
  [["anthropic"], "anthropic/claude-sonnet-5-5"],
  [["openai"], "openai/gpt-6.1-terra"],
  [["anthropic", "openai"], "anthropic/claude-sonnet-5-5"],
];

test("pi's default is Particle-1 wherever a key here reaches it: Particle's own key first, then OpenRouter's, ahead of Anthropic's and OpenAI's", () => {
  for (const [ids, expected] of PI_DEFAULTS) {
    assert.equal(hostModel(keyed(...ids)), expected, `pi on ${ids.join(" + ")}`);
    assert.equal(hostModel(keyed(...ids), "default", "pi"), expected, `pi named, on ${ids.join(" + ")}`);
    assert.equal(modelSource(keyed(...ids)).default, expected, `capabilities' models.default on ${ids.join(" + ")}`);
  }
  assert.equal(hostModel({}), undefined, "no key: no default");
});

test("the host's own model still wins over Particle-1 on pi: AGENT_MODEL, and a tier's own", () => {
  const all = keyed("anthropic", "openai", "particle", "openrouter");
  assert.equal(hostModel({ ...all, AGENT_MODEL: "openai/gpt-6.1-sol" }), "openai/gpt-6.1-sol");
  assert.equal(hostModel({ ...all, AGENT_MODEL_FAST: "anthropic/claude-haiku-5-5" }, "fast"), "anthropic/claude-haiku-5-5");
  assert.equal(hostModel(all, "fast"), DIRECT, "a tier with no model of its own takes pi's default");
});

test("every other harness keeps its own default on every key set, Particle's and OpenRouter's included", () => {
  const cases = [
    [["anthropic", "openai", "particle", "openrouter"], { "claude-agent": "anthropic/claude-sonnet-5-5", codex: "openai/gpt-6.1-terra", opencode: "openai/gpt-6.1-terra" }],
    [["particle", "openrouter"], { "claude-agent": "anthropic/claude-sonnet-5.5", codex: "openai/gpt-6.1-terra", opencode: "openai/gpt-6.1-terra" }],
    [["openrouter"], { "claude-agent": "anthropic/claude-sonnet-5.5", codex: "openai/gpt-6.1-terra", opencode: "openai/gpt-6.1-terra" }],
    [["particle"], { "claude-agent": undefined, codex: undefined, opencode: undefined }],
  ];
  for (const [ids, harnesses] of cases) {
    for (const [harness, expected] of Object.entries(harnesses)) assert.equal(hostModel(keyed(...ids), "default", harness), expected, `${harness} on ${ids.join(" + ")}`);
  }
});

test("behind the gateway pi's default is the host's AGENT_MODEL, as the gateway names it; with none, a key held as a placeholder gives Particle-1 there too", () => {
  assert.equal(hostModel({ ...GATEWAY, AGENT_MODEL: "particle-1", ...keyed("anthropic") }), "particle-1");
  assert.equal(modelSource({ ...GATEWAY, AGENT_MODEL: "particle-1" }).default, `${MODEL_PROVIDER}/particle-1`);
  assert.equal(hostModel({ ...GATEWAY, AGENT_MODEL: "gpt-6.1-terra", ...keyed("particle") }), "gpt-6.1-terra", "the gateway's own model wins over a key's default");
  assert.equal(hostModel({ ...GATEWAY, ...keyed("anthropic", "particle") }), DIRECT);
  assert.equal(hostModel({ ...GATEWAY, ...keyed("anthropic", "openrouter") }), ROUTER);
  assert.equal(hostModel({ ...GATEWAY, ...keyed("anthropic") }), "anthropic/claude-sonnet-5-5");
});

test("capabilities name Particle-1 as pi's default_model, and claude-agent keeps Anthropic's, on Particle's key and on OpenRouter's", { timeout: 60_000 }, async (t) => {
  for (const [ids, pi, claude] of [[["anthropic", "openai", "particle"], DIRECT, "anthropic/claude-sonnet-5-5"], [["anthropic", "openrouter"], ROUTER, "anthropic/claude-sonnet-5-5"], [["openrouter"], ROUTER, "anthropic/claude-sonnet-5.5"]]) {
    await t.test(ids.join(" + "), async (t) => {
      withEnv(t, keyed(...ids), SOURCES);
      const { api } = await serve(t, { faux: undefined });
      const caps = (await api("GET", "/capabilities")).body;
      const of = (id) => caps.harnesses.find((h) => h.id === id);
      assert.equal(of("pi").default_model, pi);
      assert.ok(of("pi").ready_models.includes(pi), `the picker lists ${pi} as ready: ${JSON.stringify(of("pi").ready_models)}`);
      assert.equal(of("claude-agent").default_model, claude);
      assert.equal(caps.models.default, pi);
    });
  }
});

// Each route pi's default takes, and the gateway's two forms. USD by hand from PARTICLE_1_PRICE ($0.25 input, $1 output,
// $0.03 cache read per million): booked = input, output and cache reads each at its rate; held = the whole input uncached
// at the dearer of input and cache write, and the output.
const USED = { input: 200_000, output: 10_000, cacheRead: 50_000, cacheWrite: 0 };
const BOOKED = 0.2 * 0.25 + 0.01 * 1 + 0.05 * 0.03;
const HELD = 0.25 * 0.25 + 0.01 * 1;
const ROUTES = [
  { what: "Particle's key", env: keyed("anthropic", "openai", "particle"), ref: undefined, named: DIRECT },
  { what: "OpenRouter's key", env: keyed("anthropic", "openai", "openrouter"), ref: undefined, named: ROUTER },
  { what: "the gateway's AGENT_MODEL", env: { ...GATEWAY, AGENT_MODEL: "particle-1" }, ref: undefined, named: `${MODEL_PROVIDER}/particle-1` },
  { what: "the gateway's agent-model/particle-1", env: GATEWAY, ref: `${MODEL_PROVIDER}/particle-1`, named: `${MODEL_PROVIDER}/${MODEL_PROVIDER}/particle-1` },
];

test("on every route pi's default takes, and through the gateway, Particle-1 is priced: a capped launch is let through, the hold and the booking take its list price", async () => {
  const { pricingOf } = await import("../../run-adapters/dist/kernel/cap/index.js");
  const near = (actual, expected, what) => assert.ok(Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, expected ${expected}`);
  for (const { what, env, ref, named } of ROUTES) {
    assert.deepEqual(await unpricedModels(env, ref), [], `${what}: unpriced nowhere`);
    const blockers = await blockersOf(env, { kind: "agentic", instructions: "Answer.", harness: "pi", ...(ref ? { model: ref } : {}) }, {}, { capped: true, offers: [{ id: "pi", available: true }] });
    assert.deepEqual(blockers.filter((b) => b.model), [], `${what}: a capped launch is not refused on its model: ${JSON.stringify(blockers)}`);
    const route = await routeOf(ref, env);
    assert.equal(route.named, named, `${what}: the model the route takes`);
    const capModel = capModelOf(route);
    assert.deepEqual(capModel.price, { ...PARTICLE_1_PRICE }, `${what}: the cap holds at the list price`);
    near(pricingOf(capModel.price)(USED.input + USED.cacheRead, USED.output), HELD, `${what} held`);
    near(route.price(route.model, USED), BOOKED, `${what} booked`);
  }
});

/** A fetch standing in for the upstream: each request recorded, each answered with one short streamed Chat Completions
 *  reply and its usage. */
function recorder() {
  const sent = [];
  const chunk = (fields) => `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "particle-1", ...fields })}\n\n`;
  const reply = () => chunk({ choices: [{ index: 0, delta: { role: "assistant", content: "Hi." }, finish_reason: null }] }) + chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })
    + chunk({ choices: [], usage: { prompt_tokens: USED.input + USED.cacheRead, completion_tokens: USED.output, total_tokens: USED.input + USED.cacheRead + USED.output, prompt_tokens_details: { cached_tokens: USED.cacheRead } } }) + "data: [DONE]\n\n";
  return {
    sent,
    fetch: async (input, init) => {
      sent.push({ url: String(input), headers: new Headers(init.headers), body: JSON.parse(init.body) });
      return new Response(reply(), { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  };
}

test("pi's default request goes to the provider its model names, with that provider's key, and is booked at the list price: Particle's API on Particle's key, OpenRouter's on OpenRouter's", async (t) => {
  for (const [what, env, named, url, model, key] of [
    ["Particle's key", keyed("anthropic", "openai", "particle"), DIRECT, "https://api.particle.ai/v1/chat/completions", "particle-1", KEYS.PARTICLE_API_KEY],
    ["OpenRouter's key", keyed("anthropic", "openai", "openrouter"), ROUTER, "https://openrouter.ai/api/v1/chat/completions", "particle-ai/particle-1", KEYS.OPENROUTER_API_KEY],
  ]) {
    await t.test(what, async (t) => {
      const upstream = recorder();
      const route = await routeOf(undefined, env, "default", undefined, upstream.fetch);
      // Before any request: a route on another provider's model (Anthropic's) would not go through the stand-in.
      assert.equal(route.named, named);
      const booked = [];
      const hooks = { beforeRequest: async () => ({ turn: 1 }), afterRequest: async (usage) => void booked.push(usage) };
      const tiers = await openTierProxies(new Map([["default", route]]), hooks, undefined, []);
      t.after(() => tiers.close());
      const port = tiers.port("test", "default");
      const models = createModels({});
      models.setProvider(sessionProvider(port.api, port, port.model, { provider: "test-session", keyName: "test-key", like: route.like, reasoning: false }));
      const answer = await models.completeSimple(models.getModel("test-session", port.model), { messages: [{ role: "user", content: "Say hi.", timestamp: 1 }] }, { maxTokens: 1024 });
      assert.equal(answer.stopReason, "stop", answer.errorMessage);
      assert.deepEqual(upstream.sent.map((r) => [r.url, r.body.model, r.headers.get("authorization")]), [[url, model, `Bearer ${key}`]]);
      assert.equal(booked.length, 1);
      assert.ok(Math.abs(route.price(route.model, booked[0]) - BOOKED) < 1e-9, `${what}: booked ${route.price(route.model, booked[0])}, expected ${BOOKED}: ${JSON.stringify(booked[0])}`);
    });
  }
});

test("a capped pi run on Particle-1 through the gateway is accepted and completes at a known cost, as AGENT_MODEL and as agent-model/particle-1", { timeout: 120_000 }, async (t) => {
  const GATEWAY_KEY = `not-a-secret-${"gateway"}`;
  for (const { what, env, ref } of ROUTES.filter((r) => r.env.AGENT_MODEL_BASE_URL)) {
    await t.test(what, async (t) => {
      const gw = await startFauxGateway({ port: await freePort() });
      t.after(() => gw.close());
      withEnv(t, { AGENT_MODEL_BASE_URL: `${gw.url}/v1`, AGENT_MODEL_API_KEY: GATEWAY_KEY, ...(env.AGENT_MODEL ? { AGENT_MODEL: env.AGENT_MODEL } : {}) }, SOURCES);
      const { api } = await serve(t, { faux: undefined });
      assert.equal((await api("POST", "/agents", agent("capped", ref ? { model: ref } : {}))).status, 201);
      const started = await api("POST", "/agents/capped/runs", { input: { content: "Say hi." }, max_cost_usd: 5 });
      assert.equal(started.status, 202, `${what}: ${JSON.stringify(started.body)}`);
      await follow(api, started.body.run_id, ["completed", "failed", "input_required"], { deadlineMs: 60_000 });
      const run = (await api("GET", `/runs/${started.body.run_id}`)).body;
      assert.equal(run.status, "completed", JSON.stringify(run.error ?? run.pending));
      const asked = [...new Set(gw.requests.filter((r) => r.method === "POST").map((r) => r.body?.model))];
      assert.deepEqual(asked, [ref ?? "particle-1"], `${what}: the gateway was asked for Particle-1`);
      assert.ok(run.cost.usd > 0, `${what}: its cost is known: ${JSON.stringify(run.cost)}`);
    });
  }
});
