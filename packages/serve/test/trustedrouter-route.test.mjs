// claude-agent, codex and opencode with TrustedRouter as the only model source (TRUSTEDROUTER_API_KEY, no Anthropic, OpenAI
// or OpenRouter key): each runs, its requests go to TrustedRouter's API (its Messages endpoint, its Responses API) with the
// key as a bearer token, claude-agent with Anthropic's own id on the wire and codex with the model's whole id, each priced
// at TrustedRouter's catalog entry and charged to TrustedRouter. The harness's own settings still win, and so does
// OpenRouter's key where both routers' are set. No request is sent: these read the routes providerFor gives.
import assert from "node:assert/strict";
import { test } from "node:test";
import { harnessRuns, hostModel, MODEL_KEYS } from "../dist/model.js";
import { routeChargedBy } from "../dist/model-charger.js";
import { HarnessUnavailable, modelOn, providerFor, routerOnly, viaOpenRouter } from "../dist/provider.js";
import { askRouteOf } from "../dist/runner/sdk-ask.js";

const KEY = `not-a-secret-${"trustedrouter"}`;
const ONLY = { TRUSTEDROUTER_API_KEY: KEY };
const view = (provider) => ({ origin: provider.origin, auth: provider.auth, key: provider.credential(), model: provider.modelId, priced: provider.priceModel });

test("tr-1: with only TRUSTEDROUTER_API_KEY, claude-agent goes to TrustedRouter's Messages endpoint: a bearer key, Anthropic's own id, TrustedRouter's price", async () => {
  const trustedrouter = { origin: "https://api.trustedrouter.com", auth: "bearer", key: KEY, model: "claude-sonnet-5-5", priced: { provider: "trustedrouter", modelId: "anthropic/claude-sonnet-5.5" } };
  for (const modelId of ["claude-sonnet-5.5", "claude-sonnet-5-5"]) assert.deepEqual(view(providerFor("anthropic-messages", ONLY, { provider: "anthropic", modelId }, "claude-agent")), trustedrouter, modelId);
  assert.deepEqual(await modelOn("anthropic-messages", ONLY, undefined, "claude-agent"), { model: { provider: "anthropic", modelId: "claude-sonnet-5.5" } }, "TrustedRouter's default for claude-agent");
  // pi's name for it runs on claude-agent too.
  const pis = await modelOn("anthropic-messages", ONLY, "trustedrouter/anthropic/claude-sonnet-5.5", "claude-agent");
  assert.deepEqual(pis, { model: { provider: "trustedrouter", modelId: "anthropic/claude-sonnet-5.5" } });
  assert.deepEqual(view(providerFor("anthropic-messages", ONLY, pis.model, "claude-agent")), trustedrouter);
  assert.equal(harnessRuns(ONLY, "trustedrouter/anthropic/claude-sonnet-5.5", "claude-agent"), true);
  assert.equal(routeChargedBy(providerFor("anthropic-messages", ONLY, pis.model, "claude-agent"), "anthropic/claude-sonnet-5.5"), "trustedrouter");
});

test("tr-2: with only TRUSTEDROUTER_API_KEY, codex and opencode go to TrustedRouter's Responses API: the model's whole id, TrustedRouter's price, no OpenAI key", async () => {
  for (const harness of ["codex", "opencode"]) {
    const trustedrouter = { origin: "https://api.trustedrouter.com", auth: "bearer", key: KEY, model: "openai/gpt-6.1-terra", priced: { provider: "trustedrouter", modelId: "openai/gpt-6.1-terra" } };
    assert.deepEqual(view(providerFor("openai-responses", ONLY, { provider: "openai", modelId: "gpt-6.1-terra" }, harness)), trustedrouter, harness);
    assert.deepEqual(view(providerFor("openai-responses", ONLY, { provider: "trustedrouter", modelId: "openai/gpt-6.1-terra" }, harness)), trustedrouter, harness);
    assert.deepEqual(await modelOn("openai-responses", ONLY, undefined, harness), { model: { provider: "openai", modelId: "gpt-6.1-terra" } }, harness);
    assert.equal(hostModel(ONLY, "default", harness), "openai/gpt-6.1-terra", harness);
  }
  assert.equal(routeChargedBy(providerFor("openai-responses", ONLY, { provider: "openai", modelId: "gpt-6.1-terra" }, "codex"), "openai/gpt-6.1-terra"), "trustedrouter");
});

test("tr-3: the harness's own settings win, then OpenRouter's key, then TrustedRouter's; a missing key is named", async () => {
  const own = `not-a-secret-${"own"}`;
  const router = `not-a-secret-${"openrouter"}`;
  assert.equal(providerFor("anthropic-messages", { ...ONLY, ANTHROPIC_API_KEY: own }, { provider: "anthropic", modelId: "claude-sonnet-5-5" }, "claude-agent").origin, "https://api.anthropic.com");
  assert.equal(providerFor("openai-responses", { ...ONLY, OPENAI_API_KEY: own }, { provider: "openai", modelId: "gpt-6.1-terra" }, "codex").origin, "https://api.openai.com");
  assert.equal(providerFor("openai-responses", { ...ONLY, OPENROUTER_API_KEY: router }, { provider: "openai", modelId: "gpt-6.1-terra" }, "codex").origin, "https://openrouter.ai/api");
  assert.equal(routerOnly("anthropic-messages", { ...ONLY, OPENROUTER_API_KEY: router })?.id, "openrouter");
  assert.equal(routerOnly("anthropic-messages", { ...ONLY, ANTHROPIC_BASE_URL: "https://gateway.example" }), undefined, "an endpoint the host names never gets a router's key");
  // A model named on TrustedRouter goes there, whatever else is set.
  assert.equal(providerFor("openai-responses", { ...ONLY, OPENAI_API_KEY: own }, { provider: "trustedrouter", modelId: "openai/gpt-6.1-terra" }, "codex").origin, "https://api.trustedrouter.com");
  assert.throws(() => providerFor("openai-responses", {}, { provider: "trustedrouter", modelId: "openai/gpt-6.1-terra" }, "codex"), (error) => error instanceof HarnessUnavailable && /through TrustedRouter, which needs TRUSTEDROUTER_API_KEY/.test(error.message) && error.keys?.includes("TRUSTEDROUTER_API_KEY"));
  assert.throws(() => providerFor("anthropic-messages", {}, { provider: "anthropic", modelId: "claude-sonnet-5-5" }, "claude-agent"), (error) => error instanceof HarnessUnavailable && error.keys?.includes("TRUSTEDROUTER_API_KEY"));
});

test("tr-4: TrustedRouter's key row names every harness its key runs, as OpenRouter's does", () => {
  const row = MODEL_KEYS.find((one) => one.id === "trustedrouter");
  assert.deepEqual(row.harnesses, ["pi", "claude-agent", "codex", "opencode"]);
  assert.deepEqual(row.byVendor, { anthropic: "anthropic/claude-sonnet-5.5", openai: "openai/gpt-6.1-terra" });
});

test("tr-5: a model TrustedRouter does not serve is refused on its route, by name, where OpenRouter's route still takes it", async () => {
  for (const [wire, harness, ref] of [["openai-responses", "codex", "openai/gpt-4o-2024-08-06"], ["anthropic-messages", "claude-agent", "anthropic/claude-sonnet-4-5"]]) {
    const refused = await modelOn(wire, ONLY, ref, harness);
    assert.ok("why" in refused, `${ref}: ${JSON.stringify(refused)}`);
    assert.match(refused.why, /through TrustedRouter, which does not serve it/, ref);
    assert.equal(refused.needs, "model", ref);
  }
  assert.ok("why" in (await modelOn("openai-responses", ONLY, "trustedrouter/openai/gpt-4o-2024-08-06", "codex")), "named on TrustedRouter, it is not in its catalog");
  assert.ok("model" in (await modelOn("openai-responses", { ...ONLY, OPENROUTER_API_KEY: `not-a-secret-${"openrouter"}` }, "openai/gpt-4o-2024-08-06", "codex")), "OpenRouter's key, taken first, is OpenRouter's to judge");
});

test("tr-6: each router's key goes to its own route alone, with both set", () => {
  const router = `not-a-secret-${"openrouter"}`;
  const both = { ...ONLY, OPENROUTER_API_KEY: router };
  const on = (provider, wire, modelId, harness) => providerFor(wire, both, { provider, modelId }, harness);
  for (const [wire, modelId, harness] of [["openai-responses", "openai/gpt-6.1-terra", "codex"], ["anthropic-messages", "anthropic/claude-sonnet-5.5", "claude-agent"]]) {
    const trusted = on("trustedrouter", wire, modelId, harness);
    assert.deepEqual([trusted.origin, trusted.credential()], ["https://api.trustedrouter.com", KEY], `${harness} on TrustedRouter`);
    const open = on("openrouter", wire, modelId, harness);
    assert.deepEqual([open.origin, open.credential()], ["https://openrouter.ai/api", router], `${harness} on OpenRouter`);
  }
});

test("tr-7: Gemini's API never goes through TrustedRouter, which does not serve it; OpenRouter's route there is unchanged", () => {
  assert.equal(routerOnly("gemini-generate", ONLY), undefined);
  assert.equal(viaOpenRouter("gemini-generate", ONLY), false);
  assert.equal(routerOnly("gemini-generate", { OPENROUTER_API_KEY: `not-a-secret-${"openrouter"}` })?.id, "openrouter");
  assert.equal(viaOpenRouter("gemini-generate", { AGENT_MODEL_BASE_URL: undefined, ...ONLY }, "trustedrouter/google/gemini-4-neon"), false, "a Gemini model named on TrustedRouter is not sent there");
});

test("tr-8: a harness's own web search is off through TrustedRouter, as through OpenRouter", () => {
  assert.equal(viaOpenRouter("openai-responses", ONLY), true, "the vendor reached only through TrustedRouter");
  assert.equal(viaOpenRouter("anthropic-messages", ONLY), true);
  assert.equal(viaOpenRouter("openai-responses", { OPENAI_API_KEY: `not-a-secret-${"own"}`, ...ONLY }, "trustedrouter/openai/gpt-6.1-terra"), true, "a model named on it");
  assert.equal(viaOpenRouter("openai-responses", { OPENAI_API_KEY: `not-a-secret-${"own"}`, ...ONLY }, "openai/gpt-6.1-terra"), false, "OpenAI's own key wins");
});

test("tr-9: an SDK run's learning ask through TrustedRouter is priced and charged as TrustedRouter's, on its key", async () => {
  const priced = [];
  const routeOf = (model) => {
    priced.push(model);
    return { model, provider: { api: "openai-responses", origin: "https://trustedrouter.invalid", credential: () => KEY }, cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1 }, chargedBy: "trustedrouter" };
  };
  const claude = await askRouteOf("anthropic/claude-sonnet-5-5", ONLY, routeOf);
  assert.deepEqual([claude.model, claude.provider.origin, claude.provider.credential(), claude.chargedBy], ["claude-sonnet-5-5", "https://api.trustedrouter.com", KEY, "trustedrouter"]);
  await askRouteOf("openai/gpt-6.1-terra", ONLY, routeOf);
  assert.deepEqual(priced, ["trustedrouter/anthropic/claude-sonnet-5.5", "trustedrouter/openai/gpt-6.1-terra"]);
});
