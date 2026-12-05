// The model gateway serves gemini-4-neon, gemini-4-carbon and gemini-4-hydrogen, which pi-ai 1.5.2's catalog does not
// list (it lists gemini-4-argon alone, at the promotional price that ended 2026-11-30), and serve prices a gateway model
// from its catalog (model.ts gatewayPrices, local-models.ts ADDED_MODELS and PRICE_OVERRIDES). So each Gemini 4 model
// has Google's price: the list price on google (and OpenRouter), Vertex's non-global price on google-vertex,
// and, named bare or under the gateway's prefix (agent-model/), the higher of the two, as a gateway's id names no
// provider. A capped run on one is let through the launch check (unpricedModels, blockersOf) instead of refused with
// "has no price here". No network: the gateway is a stand-in on loopback (fixtures/faux-gateway.mjs), the keys dummies.
import assert from "node:assert/strict";
import { test } from "node:test";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { withLocalModels } from "../dist/local-models.js";
import { MODEL_PROVIDER, runModels, unpricedModels } from "../dist/model.js";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { freePort } from "./fixtures/ports.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";

const GATEWAY = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1" };
const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY"];
/** The gateway's dummy key (no real key): built, so no key-shaped literal sits in the source the export scans. */
const GATEWAY_KEY = `not-a-secret-${"gateway"}`;
/** Google's prices, Standard tier, USD per million tokens: input, output (thinking included) and context cache reads;
 *  no prompt-size tiers and no cache-write charge (implicit caching only). `list` is AI Studio's and Vertex's `global`
 *  endpoint's (https://aistudio.google.com/docs/pricing); `vertex` is Vertex's on any other endpoint, 10% over it
 *  (https://cloud.google.com/vertex-ai/generative-ai/pricing, "Non-global"). Argon and Carbon from 2026-12-01. */
const PRICES = {
  "gemini-4-neon": { list: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 }, vertex: { input: 3.3, output: 16.5, cacheRead: 0.165, cacheWrite: 0 } },
  "gemini-4-argon": { list: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 }, vertex: { input: 4.4, output: 22, cacheRead: 0.22, cacheWrite: 0 } },
  "gemini-4-carbon": { list: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 }, vertex: { input: 4.4, output: 22, cacheRead: 0.22, cacheWrite: 0 } },
  "gemini-4-hydrogen": { list: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 }, vertex: { input: 1.65, output: 8.25, cacheRead: 0.0825, cacheWrite: 0 } },
};
/** The three pi-ai 1.5.2 does not list (Argon it lists, at a stale price serve overrides). */
const ADDED = ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"];
/** Each id as a run names it: bare (the host's AGENT_MODEL), and under the gateway's prefix (a revision's model). */
const FORMS = Object.keys(PRICES).flatMap((id) => [{ id, env: { AGENT_MODEL: id }, ref: undefined }, { id, env: {}, ref: `${MODEL_PROVIDER}/${id}` }]);

test("every Gemini 4 model through the gateway, bare and under agent-model/, is priced at Vertex's non-global price, the higher of its two, and nothing calls it unpriced", async () => {
  for (const { id, env, ref } of FORMS) {
    const what = ref ?? id;
    const { models, model, unpriced } = await runModels({ ...GATEWAY, ...env }, ref);
    const cost = models.getModel(model.provider, model.modelId)?.cost;
    assert.equal(model.modelId, id, `${what}: the gateway's id, never the route prefix`);
    assert.deepEqual(cost, PRICES[id].vertex, what);
    assert.deepEqual([...unpriced], [], `${what}: priced`);
    assert.deepEqual(await unpricedModels({ ...GATEWAY, ...env }, ref), [], `${what}: the launch check has its price`);
  }
});

test("on Google's providers each Gemini 4 model has Google's price (google the list price, google-vertex the non-global one), OpenRouter's the list price, and the added three take gemini-4-argon's wire and thinking levels with Google's 1M context and 64K output", () => {
  const models = withLocalModels(builtinModels());
  const shape = (m) => [m?.api, m?.baseUrl, m?.reasoning, m?.input, m?.thinkingLevelMap, m?.compat];
  for (const [provider, price] of [["google", "list"], ["google-vertex", "vertex"]]) {
    const argon = models.getModel(provider, "gemini-4-argon");
    assert.ok(argon, `${provider} lists gemini-4-argon`);
    for (const id of Object.keys(PRICES)) {
      const entry = models.getModel(provider, id);
      assert.ok(entry, `${provider}/${id} is listed`);
      assert.deepEqual(entry.cost, PRICES[id][price], `${provider}/${id}: Google's ${price} price`);
      if (!ADDED.includes(id)) continue;
      assert.deepEqual(shape(entry), shape(argon), `${provider}/${id}: argon's wire`);
      assert.deepEqual([entry.contextWindow, entry.maxTokens], [1_048_576, 65_536], `${provider}/${id}: Google's limits`);
    }
  }
  // OpenRouter bills Google's list price for each, and agy runs them there where no gateway is set.
  const orArgon = models.getModel("openrouter", "google/gemini-4-argon");
  for (const id of Object.keys(PRICES)) {
    const entry = models.getModel("openrouter", `google/${id}`);
    assert.deepEqual(entry?.cost, PRICES[id].list, `openrouter/google/${id}: Google's list price`);
    if (ADDED.includes(id)) assert.deepEqual(shape(entry), shape(orArgon), `openrouter/google/${id}: argon's wire`);
  }
});

test("a capped pi run on a Gemini 4 model through the gateway is accepted and completes with a known cost, bare and under agent-model/", { timeout: 180_000 }, async (t) => {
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
