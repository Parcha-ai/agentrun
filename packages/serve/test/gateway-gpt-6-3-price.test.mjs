// GPT-6.3 Sol and Astra (local-models.ts ADDED_MODELS): pi-ai's catalog lists neither, so serve adds both, and a model
// gateway serving one has its price from the first request: a capped run on it is let through the launch check
// (unpricedModels, blockersOf) instead of refused with "has no price here". Astra is offered in the Model picker on
// OpenAI's key; Sol (not launched) is offered nowhere, and neither is on OpenRouter's key, which does not list them yet.
// No network: the gateway is a stand-in on loopback (fixtures/faux-gateway.mjs) and the keys are dummies.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODEL_PROVIDER, catalogPrices, catalogWindow, runModels, unpricedModels } from "../dist/model.js";
import { pickerCandidates } from "../dist/model-form.js";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { freePort } from "./fixtures/ports.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";

const GATEWAY = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1" };
const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];
/** The gateway's dummy key (no real key): built, so no key-shaped literal sits in the source the export scans. */
const GATEWAY_KEY = `not-a-secret-${"gateway"}`;
const KEYS = { OPENAI_API_KEY: `not-a-secret-${"openai"}`, OPENROUTER_API_KEY: `not-a-secret-${"router"}` };
/** Each model's GPT-6.2 sibling, whose wire and limits it takes. */
const SIBLING = { "gpt-6.3-sol": "gpt-6.2-sol", "gpt-6.3-astra": "gpt-6.2-astra" };
/** USD per million tokens, with the tier above 272k input tokens. Astra: OpenAI's published list (Standard, 30-minute
 *  cache write). Sol: GPT-6.2 Sol's list, as OpenAI has published none. */
const PRICES = {
  // TODO(model-watch): placeholder = gpt-6.2-sol rates; replace with the vendor's published list at launch
  "gpt-6.3-sol": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, tiers: [{ inputTokensAbove: 272000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }] },
  "gpt-6.3-astra": { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10, tiers: [{ inputTokensAbove: 272000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }] },
};
/** Each id as a run names it: bare (the host's AGENT_MODEL), and under the gateway's prefix (a revision's model). */
const FORMS = Object.keys(PRICES).flatMap((id) => [{ id, env: { AGENT_MODEL: id }, ref: undefined }, { id, env: {}, ref: `${MODEL_PROVIDER}/${id}` }]);

test("gpt-6.3-sol and gpt-6.3-astra through the gateway, bare and under agent-model/, are priced and nothing calls them unpriced", async () => {
  for (const { id, env, ref } of FORMS) {
    const what = ref ?? id;
    const { models, model, unpriced } = await runModels({ ...GATEWAY, ...env }, ref);
    assert.equal(model.modelId, id, `${what}: the gateway's id, never the route prefix`);
    assert.deepEqual(models.getModel(model.provider, model.modelId)?.cost, PRICES[id], what);
    assert.deepEqual([...unpriced], [], `${what}: priced`);
    assert.deepEqual(await unpricedModels({ ...GATEWAY, ...env }, ref), [], `${what}: the launch check has its price`);
  }
});

test("on OpenAI's key and OpenRouter's, gpt-6.3-sol and gpt-6.3-astra take their GPT-6.2 sibling's wire, limits and thinking levels, at their own price", async () => {
  const shape = (m) => [m?.api, m?.baseUrl, m?.reasoning, m?.input, m?.contextWindow, m?.maxTokens, m?.thinkingLevelMap, m?.compat];
  for (const [provider, prefix] of [["openai", ""], ["openrouter", "openai/"]]) {
    for (const id of Object.keys(PRICES)) {
      const { models, model, unpriced } = await runModels(KEYS, `${provider}/${prefix}${id}`);
      const entry = models.getModel(model.provider, model.modelId);
      assert.deepEqual([model.provider, model.modelId, [...unpriced]], [provider, `${prefix}${id}`, []]);
      assert.deepEqual(shape(entry), shape(models.getModel(provider, `${prefix}${SIBLING[id]}`)), `${provider}/${prefix}${id}`);
      assert.deepEqual(entry.cost, PRICES[id], `${provider}/${prefix}${id}`);
    }
  }
});

test("catalogWindow: gpt-6.3's OpenAI catalog window through the gateway, never past its price tier", async () => {
  const catalog = await catalogPrices();
  for (const [id, named] of [["gpt-6.3-sol", undefined], ["gpt-6.3-astra", "openai"], ["openai/gpt-6.3-sol", undefined], ["gpt-6-3-astra", undefined]]) assert.equal(catalogWindow(catalog, id, named), 272_000, id);
});

test("the Model picker offers gpt-6.3-astra on OpenAI's key only, and gpt-6.3-sol nowhere, beside their GPT-6.2 siblings", async () => {
  for (const [env, launched] of [[{ OPENAI_API_KEY: KEYS.OPENAI_API_KEY }, ["gpt-6.3-astra"]], [{ OPENROUTER_API_KEY: KEYS.OPENROUTER_API_KEY }, []]]) {
    for (const harness of ["pi", "codex", "opencode"]) {
      const offered = await pickerCandidates(env, harness);
      const what = `${Object.keys(env)[0]} on ${harness}`;
      assert.deepEqual(offered.filter((ref) => ref.includes("gpt-6.3")).map((ref) => ref.slice(ref.lastIndexOf("/") + 1)), launched, what);
      for (const sibling of Object.values(SIBLING)) assert.ok(offered.some((ref) => ref.endsWith(`openai/${sibling}`)), `${what}: ${sibling}`);
    }
  }
});

test("a capped pi run on gpt-6.3-sol or gpt-6.3-astra through the gateway is accepted and completes, bare and under agent-model/", { timeout: 120_000 }, async (t) => {
  for (const { id, env, ref } of FORMS) {
    const what = ref ?? id;
    await t.test(what, async (t) => {
      const gw = await startFauxGateway({ port: await freePort() });
      t.after(() => gw.close());
      withEnv(t, { AGENT_MODEL_BASE_URL: `${gw.url}/v1`, AGENT_MODEL_API_KEY: GATEWAY_KEY, ...env }, NAMES);
      const { api } = await serve(t, { faux: undefined });
      assert.equal((await api("POST", "/agents", agent("capped", ref ? { model: ref } : {}))).status, 201);
      const started = await api("POST", "/agents/capped/runs", { input: { content: "Say hi." }, max_cost_usd: 5 });
      assert.equal(started.status, 202, `${what}: ${JSON.stringify(started.body)}`);
      await follow(api, started.body.run_id, ["completed", "failed", "input_required"], { deadlineMs: 60_000 });
      const run = (await api("GET", `/runs/${started.body.run_id}`)).body;
      assert.equal(run.status, "completed", JSON.stringify(run.error ?? run.pending));
      const posts = gw.requests.filter((r) => r.method === "POST");
      assert.deepEqual([...new Set(posts.map((r) => r.body?.model))], [id], `${what}: the gateway was asked for ${id}`);
      assert.ok(run.cost.usd > 0, `${what}: its cost is known: ${JSON.stringify(run.cost)}`);
    });
  }
});
