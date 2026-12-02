// An agent on pi that names no model runs on Particle-1 wherever a model key here reaches it: Particle's own key
// (`particle/particle-1`), else OpenRouter's (`openrouter/particle-ai/particle-1`), ahead of Anthropic's and OpenAI's.
// Where no key reaches it, pi keeps its key's default; the host's own AGENT_MODEL still wins; every other harness keeps
// its own. A workflow's model nodes and the server's own default (capabilities' `models.default`), which name no agent's
// harness, keep the key order they had on every key set. Behind serve's gateway no key moves pi: AGENT_MODEL_PI does,
// as AGENT_MODEL_CODEX moves codex, and only pi agents read it. Each route is priced at Particle's list price: a capped
// launch is let through, the hold and the booking take the list price, and the request goes to the provider the model
// names. No network: upstreams are fetches standing in for api.particle.ai and openrouter.ai, the gateway a stand-in on
// loopback, and every key a dummy.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { hostModel, MODEL_PROVIDER, modelSource, runModelRef, unpricedModels } from "../dist/model.js";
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
const SOURCES = [...Object.keys(KEYS), "ANTHROPIC_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_CODEX", "AGENT_MODEL_PI", "AGENT_MODEL_BASE_URL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_GATEWAY_IDS"];
const GATEWAY = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1" };
const DIRECT = "particle/particle-1";
const ROUTER = "openrouter/particle-ai/particle-1";
const SONNET = "anthropic/claude-sonnet-5-5";
const TERRA = "openai/gpt-6.1-terra";

/** Every set of the four keys, the empty one included. */
const KEY_SETS = Array.from({ length: 16 }, (_, bits) => ["anthropic", "openai", "particle", "openrouter"].filter((_, i) => bits & (1 << i)));
const named = (ids) => ids.join(" + ") || "no key";

/** The default before this change, which a workflow and the server's own default keep: the first key row's model
 *  (Anthropic's, OpenAI's, Particle's, then OpenRouter's GPT-6.1 Terra). */
function serverDefault(ids) {
  const has = (id) => ids.includes(id);
  return has("anthropic") ? SONNET : has("openai") ? TERRA : has("particle") ? DIRECT : has("openrouter") ? "openrouter/openai/gpt-6.1-terra" : undefined;
}

/** A pi agent's default: Particle-1 on Particle's key, else on OpenRouter's, else the server's. */
const piDefault = (ids) => (ids.includes("particle") ? DIRECT : ids.includes("openrouter") ? ROUTER : serverDefault(ids));

/** Every other harness's default by the keys held, by the rule before this change, which this change keeps: claude-agent
 *  takes Anthropic's key's model, else OpenRouter's Claude; codex and opencode take GPT-6.1 Terra on OpenAI's key or
 *  OpenRouter's; cursor and goose take none from a key. The same behind the gateway, where each key is a placeholder. */
function otherDefault(ids, harness) {
  const has = (id) => ids.includes(id);
  if (harness === "claude-agent") return has("anthropic") ? SONNET : has("openrouter") ? "anthropic/claude-sonnet-5.5" : undefined;
  if (harness === "codex" || harness === "opencode") return has("openai") || has("openrouter") ? TERRA : undefined;
  return undefined;
}

/** A workflow of one model node, on the default tier. */
const FLOW = { v: 2, name: "answer", schemas: { In: { type: "object", required: ["q"], properties: { q: { type: "string" } } }, Answer: { type: "object", required: ["answer"], properties: { answer: { type: "string" } } } }, input: { schemaId: "In" }, output: { schemaId: "Answer", path: "answer" }, root: { node: "chain", steps: [{ node: "extract", label: "answer", instructions: "Answer.", out: "Answer", as: "answer" }] } };
const refOf = (model) => (model ? `${model.provider}/${model.modelId}` : undefined);

test("on every key set a pi agent's default is Particle-1 where a key reaches it; a workflow's, the server's (models.default) and every other harness's stay where they were", () => {
  for (const ids of KEY_SETS) {
    const env = keyed(...ids);
    assert.equal(hostModel(env, "default", "pi"), piDefault(ids), `a pi agent on ${named(ids)}`);
    assert.equal(hostModel(env), serverDefault(ids), `a workflow, no agent's harness, on ${named(ids)}`);
    assert.equal(modelSource(env).default, serverDefault(ids) ?? null, `capabilities' models.default on ${named(ids)}`);
    for (const harness of ["claude-agent", "codex", "opencode", "cursor", "goose"]) assert.equal(hostModel(env, "default", harness), otherDefault(ids, harness), `${harness} on ${named(ids)}`);
  }
});

test("behind the gateway no key moves any default: pi, a workflow and every other harness keep the key order on every key set", () => {
  for (const ids of KEY_SETS) {
    const env = { ...GATEWAY, ...keyed(...ids) };
    assert.equal(hostModel(env, "default", "pi"), serverDefault(ids), `a pi agent behind the gateway on ${named(ids)}`);
    assert.equal(hostModel(env), serverDefault(ids), `a workflow behind the gateway on ${named(ids)}`);
    for (const harness of ["claude-agent", "codex", "opencode", "cursor", "goose"]) assert.equal(hostModel(env, "default", harness), otherDefault(ids, harness), `${harness} behind the gateway on ${named(ids)}`);
  }
});

test("a run's start pins Particle-1 for a pi agent, one that names no harness included, and a workflow's own model as before, on every key set", async () => {
  for (const ids of KEY_SETS.filter((ids) => ids.length)) {
    const env = keyed(...ids);
    assert.equal(refOf(await runModelRef(env, { kind: "agentic", body: { instructions: "Answer." } })), piDefault(ids), `an agent that names no harness on ${named(ids)}`);
    assert.equal(refOf(await runModelRef(env, { kind: "agentic", body: { instructions: "Answer.", harness: "pi" } })), piDefault(ids), `a pi agent on ${named(ids)}`);
    assert.equal(refOf(await runModelRef(env, { kind: "workflow", body: { workflow: FLOW } })), serverDefault(ids), `a workflow on ${named(ids)}`);
  }
});

test("the host's own model still wins over Particle-1 on pi: AGENT_MODEL, and a tier's own; a workflow's tier keeps the key order", () => {
  const all = keyed("anthropic", "openai", "particle", "openrouter");
  assert.equal(hostModel({ ...all, AGENT_MODEL: "openai/gpt-6.1-sol" }, "default", "pi"), "openai/gpt-6.1-sol");
  assert.equal(hostModel({ ...all, AGENT_MODEL_FAST: "anthropic/claude-haiku-5-5" }, "fast", "pi"), "anthropic/claude-haiku-5-5");
  assert.equal(hostModel(all, "fast"), SONNET, "a workflow's fast tier with no model of its own");
});

test("AGENT_MODEL_PI names a pi agent's default ahead of AGENT_MODEL and every key, behind the gateway too; codex, a workflow and models.default never read it", async () => {
  const all = keyed("anthropic", "openai", "particle", "openrouter");
  const direct = { ...all, AGENT_MODEL_PI: "openai/gpt-6.1-sol" };
  assert.equal(hostModel(direct, "default", "pi"), "openai/gpt-6.1-sol");
  assert.equal(hostModel({ ...direct, AGENT_MODEL: TERRA }, "default", "pi"), "openai/gpt-6.1-sol", "ahead of AGENT_MODEL");
  assert.equal(hostModel(direct, "default", "codex"), TERRA);
  assert.equal(hostModel(direct), SONNET, "a workflow");
  assert.equal(modelSource(direct).default, SONNET);
  const gateway = { ...GATEWAY, AGENT_MODEL: "gpt-6.1-terra", AGENT_MODEL_PI: "particle-1" };
  assert.equal(hostModel(gateway, "default", "pi"), "particle-1");
  assert.equal(hostModel(gateway, "default", "codex"), "gpt-6.1-terra");
  assert.equal(hostModel(gateway), "gpt-6.1-terra", "a workflow behind the gateway");
  assert.equal(modelSource(gateway).default, `${MODEL_PROVIDER}/gpt-6.1-terra`);
  assert.deepEqual(await runModelRef(gateway, { kind: "agentic", body: { instructions: "Answer." } }), { provider: MODEL_PROVIDER, modelId: "particle-1" });
  assert.deepEqual(await runModelRef(gateway, { kind: "workflow", body: { workflow: FLOW } }), { provider: MODEL_PROVIDER, modelId: "gpt-6.1-terra" });
});

test("the hosted shape: behind the gateway with AGENT_MODEL=claude-sonnet-5-5, AGENT_MODEL_PI=particle-1 gives pi Particle-1, priced; claude-agent, codex, a workflow and models.default are what they were without it", async () => {
  const hosted = { ...GATEWAY, AGENT_MODEL: "claude-sonnet-5-5", ANTHROPIC_BASE_URL: "http://127.0.0.1:9", ANTHROPIC_API_KEY: KEYS.ANTHROPIC_API_KEY };
  const withPi = { ...hosted, AGENT_MODEL_PI: "particle-1" };
  assert.equal(hostModel(hosted, "default", "pi"), "claude-sonnet-5-5", "without it pi takes AGENT_MODEL");
  assert.equal(hostModel(withPi, "default", "pi"), "particle-1");
  assert.deepEqual(await runModelRef(withPi, { kind: "agentic", body: { instructions: "Answer." } }), { provider: MODEL_PROVIDER, modelId: "particle-1" });
  assert.deepEqual(await unpricedModels(withPi, undefined, ["default"], "pi"), [], "pi's Particle-1 is priced");
  const blockers = await blockersOf(withPi, { kind: "agentic", instructions: "Answer.", harness: "pi" }, {}, { capped: true, offers: [{ id: "pi", available: true }] });
  assert.deepEqual(blockers.filter((b) => b.model), [], `a capped pi launch is not refused on its model: ${JSON.stringify(blockers)}`);
  assert.deepEqual(["claude-agent", "codex"].map((h) => hostModel(withPi, "default", h)), [SONNET, "claude-sonnet-5-5"]);
  for (const harness of ["claude-agent", "codex"]) {
    assert.equal(hostModel(withPi, "default", harness), hostModel(hosted, "default", harness), harness);
    assert.deepEqual(await unpricedModels(withPi, undefined, ["default"], harness), await unpricedModels(hosted, undefined, ["default"], harness), `${harness}'s pricing`);
  }
  assert.equal(hostModel(withPi), "claude-sonnet-5-5", "a workflow");
  assert.deepEqual(await runModelRef(withPi, { kind: "workflow", body: { workflow: FLOW } }), { provider: MODEL_PROVIDER, modelId: "claude-sonnet-5-5" });
  assert.equal(modelSource(withPi).default, `${MODEL_PROVIDER}/claude-sonnet-5-5`);
});

test("capabilities name Particle-1 as pi's default_model, claude-agent keeps Anthropic's, and models.default stays where it was, on Particle's key and on OpenRouter's", { timeout: 60_000 }, async (t) => {
  for (const ids of [["anthropic", "openai", "particle"], ["anthropic", "openrouter"], ["openrouter"]]) {
    await t.test(named(ids), async (t) => {
      withEnv(t, keyed(...ids), SOURCES);
      const { api } = await serve(t, { faux: undefined });
      const caps = (await api("GET", "/capabilities")).body;
      const of = (id) => caps.harnesses.find((h) => h.id === id);
      assert.equal(of("pi").default_model, piDefault(ids));
      assert.ok(of("pi").ready_models.includes(piDefault(ids)), `the picker lists ${piDefault(ids)} as ready: ${JSON.stringify(of("pi").ready_models)}`);
      assert.equal(of("claude-agent").default_model, otherDefault(ids, "claude-agent"));
      assert.equal(caps.models.default, serverDefault(ids));
    });
  }
});

// Each route a pi agent's default takes, and the gateway's two forms. USD by hand from PARTICLE_1_PRICE ($0.25 input,
// $1 output, $0.03 cache read per million): booked = input, output and cache reads each at its rate; held = the whole
// input uncached at the dearer of input and cache write, and the output.
const USED = { input: 200_000, output: 10_000, cacheRead: 50_000, cacheWrite: 0 };
const BOOKED = 0.2 * 0.25 + 0.01 * 1 + 0.05 * 0.03;
const HELD = 0.25 * 0.25 + 0.01 * 1;
const ROUTES = [
  { what: "Particle's key", env: keyed("anthropic", "openai", "particle"), ref: undefined, named: DIRECT },
  { what: "OpenRouter's key", env: keyed("anthropic", "openai", "openrouter"), ref: undefined, named: ROUTER },
  { what: "the gateway's AGENT_MODEL_PI", env: { ...GATEWAY, AGENT_MODEL: "gpt-6.1-terra", AGENT_MODEL_PI: "particle-1" }, ref: undefined, named: `${MODEL_PROVIDER}/particle-1` },
  { what: "the hosted shape's AGENT_MODEL_PI, AGENT_MODEL a Claude", env: { ...GATEWAY, AGENT_MODEL: "claude-sonnet-5-5", AGENT_MODEL_PI: "particle-1" }, ref: undefined, named: `${MODEL_PROVIDER}/particle-1` },
  { what: "the gateway's agent-model/particle-1", env: GATEWAY, ref: `${MODEL_PROVIDER}/particle-1`, named: `${MODEL_PROVIDER}/${MODEL_PROVIDER}/particle-1` },
];

/** The route a pi agent's run of `ref` takes on `env`, as the runner takes it: the model its start pinned. */
async function piRoute(env, ref, upstream) {
  const pinned = await runModelRef(env, { kind: "agentic", body: { instructions: "Answer.", ...(ref ? { model: ref } : {}) } });
  return routeOf({ pinned, ...(ref ? { ref } : {}) }, env, "default", undefined, upstream);
}

test("on every route a pi agent's default takes, and through the gateway, Particle-1 is priced: a capped launch is let through, the hold and the booking take its list price", async () => {
  const { pricingOf } = await import("../../run-adapters/dist/kernel/cap/index.js");
  const near = (actual, expected, what) => assert.ok(Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, expected ${expected}`);
  for (const { what, env, ref, named } of ROUTES) {
    assert.deepEqual(await unpricedModels(env, ref, ["default"], "pi"), [], `${what}: unpriced nowhere`);
    const blockers = await blockersOf(env, { kind: "agentic", instructions: "Answer.", harness: "pi", ...(ref ? { model: ref } : {}) }, {}, { capped: true, offers: [{ id: "pi", available: true }] });
    assert.deepEqual(blockers.filter((b) => b.model), [], `${what}: a capped launch is not refused on its model: ${JSON.stringify(blockers)}`);
    const route = await piRoute(env, ref);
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

test("a pi agent's default request goes to the provider its model names, with that provider's key, and is booked at the list price: Particle's API on Particle's key, OpenRouter's on OpenRouter's", async (t) => {
  for (const [what, env, named, url, model, key] of [
    ["Particle's key", keyed("anthropic", "openai", "particle"), DIRECT, "https://api.particle.ai/v1/chat/completions", "particle-1", KEYS.PARTICLE_API_KEY],
    ["OpenRouter's key", keyed("anthropic", "openai", "openrouter"), ROUTER, "https://openrouter.ai/api/v1/chat/completions", "particle-ai/particle-1", KEYS.OPENROUTER_API_KEY],
  ]) {
    await t.test(what, async (t) => {
      const upstream = recorder();
      const route = await piRoute(env, undefined, upstream.fetch);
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

test("a capped pi run on Particle-1 through the gateway is accepted and completes at a known cost: by AGENT_MODEL_PI, and as agent-model/particle-1", { timeout: 120_000 }, async (t) => {
  const GATEWAY_KEY = `not-a-secret-${"gateway"}`;
  for (const { what, env, ref } of ROUTES.filter((r) => r.env.AGENT_MODEL_BASE_URL)) {
    await t.test(what, async (t) => {
      const gw = await startFauxGateway({ port: await freePort() });
      t.after(() => gw.close());
      const own = Object.fromEntries(["AGENT_MODEL", "AGENT_MODEL_PI"].filter((name) => env[name]).map((name) => [name, env[name]]));
      withEnv(t, { AGENT_MODEL_BASE_URL: `${gw.url}/v1`, AGENT_MODEL_API_KEY: GATEWAY_KEY, ...own }, SOURCES);
      const { api } = await serve(t, { faux: undefined });
      if (!ref) {
        const caps = (await api("GET", "/capabilities")).body;
        assert.equal(caps.harnesses.find((h) => h.id === "pi").default_model, `${MODEL_PROVIDER}/particle-1`, `${what}: capabilities name it pi's`);
        assert.equal(caps.models.default, `${MODEL_PROVIDER}/${env.AGENT_MODEL}`, `${what}: the server's own default stays AGENT_MODEL`);
      }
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
