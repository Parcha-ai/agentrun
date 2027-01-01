// Moving pi from 1.8.0 to 1.11.0 changes no price a model gateway's run is held or booked at. pi-ai 1.11.0 lists another
// price for some of these models and drops others, so serve keeps 1.8.0's (local-models.ts PRICE_OVERRIDES,
// EARLIER_PRICES, GATEWAY_PRICE_IDS, GATEWAY_KEPT). The figures here are what serve gave each one on pi-ai 1.8.0, USD per
// million tokens; Kimi K2.6's is the one it had through 1.11.0, which 1.12.0 moved. The bare Gemini Flash,
// Robotics ER 2 and 2.5 Pro ids use Google's January 2027 prices. Update figures here for deliberate changes. No network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { catalogPrice, catalogPrices, catalogThinking, gatewayOutputCeiling, MODEL_PROVIDER, runModels } from "../dist/model.js";

const price = (input, output, cacheRead, cacheWrite, tier) => ({ input, output, cacheRead, cacheWrite, ...(tier ? { tiers: [tier] } : {}) });
const above = (inputTokensAbove, input, output, cacheRead, cacheWrite) => ({ inputTokensAbove, input, output, cacheRead, cacheWrite });
const VERTEX_FLASH = price(1.65, 8.25, 0.165, 0);
const ROBOTICS_ER_2 = price(2, 10, 0.2, 0);
// The Gemini API answers 2.5 Pro with 3.8 Flash, at its rates.
const GEMINI_PRO = price(1.5, 7.5, 0.15, 0);
const DEEPSEEK_FLASH = price(0.3, 1.2, 0.006, 0);
const DEEPSEEK_PRO = price(1.925, 3.828, 0.165, 0);
const INKLING = price(1, 4.05, 0.17, 0);
const SOL = price(5, 30, 0.5, 5, above(272_000, 10, 45, 1, 10));
const SONNET_4_5 = price(3, 15, 0.3, 3.75, above(200_000, 6, 22.5, 0.6, 7.5));
const BEDROCK_SOL = price(4.4, 22, 0.44, 5.5, above(272_000, 8.8, 33, 0.88, 11));

const GATEWAY = {
  "gemini-3.6-flash": VERTEX_FLASH, "google/gemini-3.6-flash": price(0.75, 3.75, 0.075, 0.041667), "gemini-3.7-flash": VERTEX_FLASH, "google/gemini-3.7-flash": price(0.75, 3.75, 0.075, 0.041667),
  "gemini-3.8-flash": VERTEX_FLASH, "google/gemini-3.8-flash": price(0.825, 4.125, 0.0825, 0.041667), "gemini-2.5-pro": GEMINI_PRO, "gemini-robotics-er-2-preview": ROBOTICS_ER_2,
  "google/gemini-4-carbon": price(4, 20, 0.2, 0.375), "google/gemini-4-neon": price(3, 15, 0.15, 0.083333), "google/gemini-4-hydrogen": price(1.5, 7.5, 0.075, 0.083333),
  "deepseek-v4.1-flash": DEEPSEEK_FLASH, "fireworks/deepseek-v4.1-flash": DEEPSEEK_FLASH, "baseten/deepseek-v4.1-flash": DEEPSEEK_FLASH,
  "deepseek-v4-pro": DEEPSEEK_PRO, "fireworks/deepseek-v4-pro": DEEPSEEK_PRO,
  "gpt-5.6-sol": SOL, "gpt-5-mini": price(0.25, 2, 0.025, 0), "o4-mini": price(1.1, 4.4, 0.275, 0),
  "glm-5.1": price(1.4, 4.4, 0.26, 0), "z-ai/glm-5.1": price(1.4, 4.4, 0.26, 0), "fireworks/glm-5.2": price(1.4, 4.4, 0.26, 0),
  "claude-sonnet-4.5": SONNET_4_5, "inkling": INKLING, "fireworks/inkling": INKLING, "muse-spark-1.3-contributor": price(0.1, 0.2, 0.002, 0),
  "moonshotai/kimi-k2.6": price(0.95, 4, 0.16, 0),
};

test("Google and Vertex list their own Gemini Flash, Robotics ER 2 and Pro prices", async () => {
  const catalog = await catalogPrices();
  const own = (provider, id) => catalog.get(id)?.find((entry) => entry.provider === provider)?.cost;
  for (const id of ["gemini-3.6-flash", "gemini-3.7-flash", "gemini-3.8-flash"]) {
    assert.deepEqual(own("google", id), price(1.5, 7.5, 0.15, 0), id);
    assert.deepEqual(own("google-vertex", id), VERTEX_FLASH, id);
    assert.deepEqual(own("openrouter", `google/${id}`), GATEWAY[`google/${id}`], id);
  }
  for (const provider of ["google", "google-vertex"]) {
    assert.deepEqual(own(provider, "gemini-robotics-er-2-preview"), ROBOTICS_ER_2, provider);
  }
  assert.deepEqual(own("google", "gemini-2.5-pro"), GEMINI_PRO);
});

test("each gateway model has its expected price, in every form a run or a host names it", async () => {
  const catalog = await catalogPrices();
  for (const form of [(id) => [`${MODEL_PROVIDER}/${id}`, MODEL_PROVIDER], (id) => [`${MODEL_PROVIDER}/${id}`, undefined], (id) => [id, undefined]]) {
    assert.deepEqual(Object.fromEntries(Object.keys(GATEWAY).map((id) => [id, catalogPrice(catalog, ...form(id))])), GATEWAY);
  }
  assert.equal(catalogPrice(catalog, "gpt-5-5", undefined), undefined, "a dashed gpt-5-5 had no price, and gains none");
});

test("a gateway model pi 1.11.0 dropped keeps its output ceiling and thinking levels, and a run on it is priced", async () => {
  const catalog = await catalogPrices();
  for (const id of ["o4-mini", "muse-spark-1.3-contributor", "gpt-5-mini", "claude-sonnet-4.5", "fireworks/glm-5.2"]) {
    assert.equal(gatewayOutputCeiling(catalog, id, MODEL_PROVIDER), 64_000, id);
    const { model, models, unpriced } = await runModels({ AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1" }, `${MODEL_PROVIDER}/${id}`);
    assert.deepEqual([[...unpriced], models.getModel(model.provider, model.modelId).cost], [[], GATEWAY[id]], id);
  }
  assert.deepEqual(catalogThinking(catalog, "o4-mini", MODEL_PROVIDER), { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null });
  assert.deepEqual(catalogThinking(catalog, "muse-spark-1.3-contributor", MODEL_PROVIDER), { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null });
});

test("GPT-5.6 Sol on Amazon Bedrock and DeepSeek V4.1 Flash and V4 Pro on OpenRouter keep their pi 1.8.0 prices", async () => {
  const catalog = await catalogPrices();
  const own = (provider, id) => catalog.get(id)?.find((entry) => entry.provider === provider)?.cost;
  assert.deepEqual(own("amazon-bedrock", "openai.gpt-5.6-sol"), BEDROCK_SOL);
  assert.deepEqual(own("amazon-bedrock", "us.openai.gpt-5.6-sol"), BEDROCK_SOL);
  assert.deepEqual(own("amazon-bedrock", "global.openai.gpt-5.6-sol"), price(4, 20, 0.4, 5, above(272_000, 8, 30, 0.8, 10)));
  assert.deepEqual(own("openrouter", "deepseek/deepseek-v4.1-flash"), price(0.051, 0.48, 0.018, 0));
  assert.deepEqual(own("openrouter", "deepseek/deepseek-v4-pro"), price(0.888188, 1.5082, 0.2, 0));
});
