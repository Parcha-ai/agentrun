// OpenRouter's free models that take tools but that pi-ai's catalog does not list (inclusionAI's Ling 3.2 Flash; pi-ai
// 1.8.0 lists Baidu's ERNIE 5.5 Flash preview itself) are among serve's own entries (local-models.ts ADDED_MODELS): they
// resolve, run and are priced at a known $0 wherever serve reads a model. Capabilities say which of the models a person may
// pick for a harness are free (harnesses[].free_models, with each one's context window): those whose catalog price is all
// zeros, read from the price and never from the id; OpenRouter's routers, whose catalog zeros are no price, are not.
import assert from "node:assert/strict";
import { test } from "node:test";
import { freeModel, ROUTERS } from "@parcha/agentrun-kernel/kernel/cap";
import { ADDED_MODELS, isFree, VERTEX_GEMINI_WRITES_FROM } from "../dist/local-models.js";
import { catalogPrice, catalogPrices, chooseModel, runModels, unpricedModels } from "../dist/model.js";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { serve, withEnv } from "./support.mjs";
import { offlineOpenRouter } from "./fixtures/offline-openrouter.mjs";

// Vertex bills a cache write on Gemini Helium, 4 Hydrogen and 4 Neon from VERTEX_GEMINI_WRITES_FROM. The added rows'
// prices are pinned before that date (node:test mocks Date); vertex-gemini-cache-writes.test.mjs checks both sides.
const BEFORE_WRITES = VERTEX_GEMINI_WRITES_FROM - 86_400_000;

// OpenRouter's public catalog, which a server started without --faux reads, is answered here, off the network.
const openrouter = offlineOpenRouter();

const FREE = "inclusionai/ling-3.2-flash:free";
const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const KEY = `not-a-secret-${"router"}`;

test("openrouter/inclusionai/ling-3.2-flash:free resolves on OpenRouter's key at $0: its sibling's wire, its own id, OpenRouter's context, tools taken natively", async () => {
  const { models, model } = await runModels({ OPENROUTER_API_KEY: KEY }, `openrouter/${FREE}`);
  assert.equal(`${model.provider}/${model.modelId}`, `openrouter/${FREE}`);
  const full = models.getModel("openrouter", FREE);
  const like = models.getModel("openrouter", "inclusionai/ling-3.1-flash");
  assert.ok(full, "listed");
  assert.deepEqual(full.cost, ZERO);
  assert.deepEqual([full.api, full.baseUrl, full.reasoning, full.compat], [like.api, like.baseUrl, like.reasoning, like.compat]);
  assert.deepEqual([full.contextWindow, full.maxTokens, full.input, full.toolsAs, full.type], [1_048_576, 262_144, ["text"], undefined, "chat"]);
  assert.equal(isFree(full), true);
});

test("an added model never takes its sibling's toolsAs: a stub sibling that takes its tools as text gives a native copy", async () => {
  const { withLocalModels } = await import("../dist/local-models.js");
  const sibling = { id: "inclusionai/ling-3.1-flash", provider: "openrouter", cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, toolsAs: "text" };
  const own = { id: "openrouter", getModels: () => [sibling] };
  let listed;
  withLocalModels({ getProvider: (id) => (id === "openrouter" ? own : undefined), setProvider: (provider) => void (listed = provider) });
  const copy = listed.getModels().find((m) => m.id === FREE);
  assert.deepEqual([copy.toolsAs, copy.cost], [undefined, ZERO]);
});

test("every added model is chosen on its provider's key and runs at its own price, the free ones at a known $0: a capped run on it has its price", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: BEFORE_WRITES });
  const keys = { OPENROUTER_API_KEY: KEY, OPENAI_API_KEY: `not-a-secret-${"openai"}`, GEMINI_API_KEY: `not-a-secret-${"gemini"}`, GOOGLE_CLOUD_API_KEY: `not-a-secret-${"vertex"}`, META_API_KEY: `not-a-secret-${"meta"}`, ANTHROPIC_API_KEY: `not-a-secret-${"anthropic"}`, FIREWORKS_API_KEY: `not-a-secret-${"fireworks"}` };
  for (const { provider, id, cost } of ADDED_MODELS) {
    const ref = `${provider}/${id}`;
    const chosen = await chooseModel(keys, ref, "default", "pi");
    assert.ok("model" in chosen, `${ref}: ${JSON.stringify(chosen)}`);
    const { models, unpriced } = await runModels(keys, ref);
    assert.deepEqual(models.getModel(provider, id)?.cost, id.endsWith(":free") ? ZERO : cost, ref);
    assert.deepEqual([...unpriced], [], ref);
    assert.deepEqual(await unpricedModels(keys, ref, ["default"], "pi"), [], ref);
  }
  assert.deepEqual(ADDED_MODELS.filter((m) => m.id.endsWith(":free")).map((m) => m.id), [FREE]);
  // Behind a gateway a $0 catalog entry is no price (catalogPrices: a plan's $0 never prices a metered model), as for
  // pi-ai's own free entries: AGENT_MODEL_PRICE=0,0 says it there.
  assert.equal(catalogPrice(await catalogPrices(), `openrouter/${FREE}`, "openrouter"), undefined);
});

test("a request on ling-3.2-flash:free goes to OpenRouter under its own id and its answer is booked at $0", async (t) => {
  const gw = await startFauxGateway({ usage: { input: 1_000_000, output: 1_000_000 } });
  t.after(() => gw.close());
  const sent = [];
  const fetch = async (url, init) => {
    sent.push({ url: String(url), body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    const { pathname, search } = new URL(url);
    return globalThis.fetch(`${gw.url}${pathname}${search}`, init);
  };
  const { models, model } = await runModels({ OPENROUTER_API_KEY: KEY }, `openrouter/${FREE}`);
  const full = models.getModel(model.provider, model.modelId);
  const answer = await models.getProvider(model.provider).streamSimple(full, { messages: [{ role: "user", content: "Say hi.", timestamp: Date.now() }] }, { apiKey: KEY, fetch }).result();
  assert.deepEqual([sent.length, sent[0].url, sent[0].body.model], [1, "https://openrouter.ai/api/v1/chat/completions", FREE]);
  assert.equal(answer.usage.cost.total, 0, JSON.stringify(answer.usage));
});

test("free is the price: all zeros, every tier too; a paid price, a tier above zero, or an OpenRouter router is not free", () => {
  assert.equal(isFree({ provider: "openrouter", id: "x/y", cost: ZERO }), true);
  assert.equal(isFree({ provider: "openrouter", id: "x/y:free", cost: { ...ZERO, output: 0.1 } }), false, "a :free id at a price is not free");
  assert.equal(isFree({ provider: "openrouter", id: "x/y", cost: { ...ZERO, tiers: [{ inputTokensAbove: 1, input: 1, output: 0, cacheRead: 0, cacheWrite: 0 }] } }), false);
  assert.equal(isFree({ provider: "openrouter", id: "x/y", cost: { ...ZERO, tiers: [{ inputTokensAbove: 200_000, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }] } }), true, "a tier's threshold is no price");
  for (const id of ["openrouter/auto", "openrouter/free", "auto", "typesafe/jev-router"]) assert.equal(isFree({ provider: "openrouter", id, cost: ZERO }), false, id);
});

test("the picker's free mark is the kernel's freeModel: for every catalog entry, isFree says what a run on it books at $0", () => {
  const tier = (inputTokensAbove, rates) => ({ inputTokensAbove, ...ZERO, ...rates });
  const rows = [
    ["all zeros", { provider: "openrouter", id: "x/y", cost: ZERO }, true],
    ["a :free id at a price", { provider: "openrouter", id: "x/y:free", cost: { ...ZERO, output: 0.1 } }, false],
    ["a priced tier", { provider: "openrouter", id: "x/y", cost: { ...ZERO, tiers: [tier(1, { input: 1 })] } }, false],
    ["a $0 tier past a threshold", { provider: "openrouter", id: "x/y", cost: { ...ZERO, tiers: [tier(200_000, {})] } }, true],
    ["no cost at all", { provider: "openrouter", id: "x/y" }, false],
    ["a null cost", { provider: "openrouter", id: "x/y", cost: null }, false],
    ["a router's id on another provider, at all zeros", { provider: "local", id: "auto", cost: ZERO }, false],
    ["a tier that leaves out its input", { provider: "openrouter", id: "x/y", cost: { ...ZERO, tiers: [{ inputTokensAbove: 1, output: 0, cacheRead: 0, cacheWrite: 0 }] } }, false],
    ["a tier that leaves out its output", { provider: "openrouter", id: "x/y", cost: { ...ZERO, tiers: [{ inputTokensAbove: 1, input: 0, cacheRead: 0, cacheWrite: 0 }] } }, false],
    ...[...ROUTERS].map((id) => [`the router ${id}`, { provider: "openrouter", id, cost: ZERO }, false]),
  ];
  const kernel = (entry) => freeModel({ id: entry.id, api: "openai-completions", price: entry.cost ?? null, outputCeiling: null });
  assert.deepEqual(
    rows.map(([what, entry]) => `${what}: isFree ${isFree(entry)}, freeModel ${kernel(entry)}`),
    rows.map(([what, , free]) => `${what}: isFree ${free}, freeModel ${free}`),
  );
});

const MODEL_VARS = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];
const capsOn = async (t, env) => {
  withEnv(t, env, MODEL_VARS);
  const { api } = await serve(t, { faux: undefined });
  return (await api("GET", "/capabilities")).body.harnesses;
};

test("on OpenRouter's key, pi's free models are listed with their context windows, each also pickable; no router, no paid model", async (t) => {
  const harnesses = await capsOn(t, { OPENROUTER_API_KEY: KEY });
  const pi = harnesses.find((h) => h.id === "pi");
  const free = new Map(pi.free_models.map((m) => [m.id, m.context_window]));
  assert.equal(free.get(`openrouter/${FREE}`), 1_048_576);
  assert.equal(free.get("openrouter/nvidia/nemotron-3-ultra-550b-a55b:free"), 1_000_000, "pi-ai's own free entry");
  for (const id of ["openrouter/openrouter/free", "openrouter/openrouter/auto", "openrouter/auto", "openrouter/anthropic/claude-sonnet-5.5", "openrouter/inclusionai/ling-3.1-flash"]) assert.ok(!free.has(id), id);
  for (const { id } of pi.free_models) assert.ok(pi.models.includes(id), `${id} is pickable`);
  assert.ok(pi.models.includes("openrouter/anthropic/claude-sonnet-5.5"), "the paid models stay");
  for (const h of harnesses.filter((h) => h.id !== "pi")) assert.deepEqual(h.free_models, [], h.id);
});

test("with no OpenRouter key no free model is offered", async (t) => {
  const harnesses = await capsOn(t, { ANTHROPIC_API_KEY: `not-a-secret-${"anthropic"}` });
  for (const h of harnesses) assert.deepEqual(h.free_models, [], h.id);
});

test("nothing above reached openrouter.ai: its catalog was answered here", () => {
  assert.deepEqual(openrouter.refused, []);
});
