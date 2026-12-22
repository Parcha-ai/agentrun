// The model gateway serves Claude Opus 5.6 and Claude Sonnet 5.6 (claude-opus-5-6, claude-sonnet-5-6, released
// 2026-12-21), which pi-ai 1.8.0's catalog does not list, and serve prices a gateway model from its catalog (model.ts
// gatewayPrices, local-models.ts ADDED_MODELS). So each has Anthropic's price, named bare or under the gateway's prefix
// (agent-model/), and a capped run on one is let through the launch check (unpricedModels) instead of refused with "has
// no price here". The Model picker offers both beside 5.5. No network: runModels only builds the models, with dummy keys.
import assert from "node:assert/strict";
import { test } from "node:test";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { isUnreleased, withLocalModels } from "../dist/local-models.js";
import { pickerCandidates } from "../dist/model-form.js";
import { MODEL_KEYS, MODEL_PROVIDER, runModels, unpricedModels } from "../dist/model.js";

const GATEWAY = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1" };
/** Anthropic's prices, USD per million tokens: input, output, cache reads and 5-minute cache writes
 *  (https://platform.claude.com/docs/en/about-claude/pricing, read 2026-12-21). Sonnet 5.6 reads its cache at $0.10,
 *  0.05x input. */
const PRICES = {
  "claude-opus-5-6": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  "claude-sonnet-5-6": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
};
/** Each 5.6 model's 5.5 sibling on Anthropic's provider, whose wire and thinking levels it takes. */
const SIBLING = { "claude-opus-5-6": "claude-opus-5-5", "claude-sonnet-5-6": "claude-sonnet-5-5" };

test("Claude Opus 5.6 and Sonnet 5.6 through the gateway, bare and under agent-model/, are priced at Anthropic's list price, and nothing calls them unpriced", async () => {
  for (const [id, price] of Object.entries(PRICES)) {
    for (const { env, ref } of [{ env: { AGENT_MODEL: id }, ref: undefined }, { env: {}, ref: `${MODEL_PROVIDER}/${id}` }]) {
      const what = ref ?? id;
      const { models, model, unpriced } = await runModels({ ...GATEWAY, ...env }, ref);
      assert.equal(model.modelId, id, `${what}: the gateway's id, never the route prefix`);
      assert.deepEqual(models.getModel(model.provider, model.modelId)?.cost, price, what);
      assert.deepEqual([...unpriced], [], `${what}: priced`);
      assert.deepEqual(await unpricedModels({ ...GATEWAY, ...env }, ref), [], `${what}: the launch check has its price`);
    }
  }
});

/** OpenRouter's name of an Anthropic id: its last two numbers joined by a dot. */
const dotted = (id) => `anthropic/${id.replace(/-(\d+)-(\d+)$/, "-$1.$2")}`;

test("on Anthropic's provider and OpenRouter's, each 5.6 model has Anthropic's price and limits and takes its 5.5 sibling's wire and thinking levels", () => {
  const models = withLocalModels(builtinModels());
  const shape = (m) => [m?.api, m?.baseUrl, m?.reasoning, m?.input, m?.thinkingLevelMap, m?.compat];
  for (const [id, price] of Object.entries(PRICES)) {
    for (const [provider, own, sibling] of [["anthropic", id, SIBLING[id]], ["openrouter", dotted(id), dotted(SIBLING[id])]]) {
      const base = models.getModel(provider, sibling);
      assert.ok(base, `${provider} lists ${sibling}`);
      const entry = models.getModel(provider, own);
      assert.ok(entry, `${provider}/${own} is listed`);
      assert.deepEqual(entry.cost, price, `${provider}/${own}: Anthropic's price`);
      assert.deepEqual(shape(entry), shape(base), `${provider}/${own}: ${sibling}'s wire`);
      assert.deepEqual([entry.contextWindow, entry.maxTokens], [1_000_000, 128_000], `${provider}/${own}: Anthropic's limits`);
    }
  }
});

test("Claude Opus 5.6 and Sonnet 5.6 are offered in the Model picker beside 5.5, wherever an Anthropic model is", async () => {
  for (const id of Object.keys(PRICES)) assert.equal(isUnreleased("anthropic", id), false, `anthropic/${id} is released`);
  const keys = Object.fromEntries(MODEL_KEYS.map((row) => [row.field, "not-a-secret"]));
  for (const harness of ["pi", "claude-agent"]) {
    const offered = await pickerCandidates(keys, harness);
    for (const id of [...Object.keys(PRICES), ...Object.values(SIBLING)]) {
      assert.ok(offered.some((ref) => ref.endsWith(`/${id}`)), `${harness}: ${id} in the picker: ${offered.join(", ")}`);
    }
  }
});
