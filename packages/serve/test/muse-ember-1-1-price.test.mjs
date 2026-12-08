// Meta's Muse Ember 1.1 costs $0.07 input, $0.002 cached input and $0.35 output a million tokens, over its whole 1M
// context, with no long-context tier (https://dev.meta.ai/products/meta-model-api/, read 2026-12-08). pi-ai 1.8.0 lists
// only Muse Ember 1.0 (with a tier above 200K), so serve adds 1.1 itself (local-models.ts ADDED_MODELS), and a capped
// run on it, on Meta's key or bare through the model gateway, has its price. No network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { priceOf } from "../dist/adapters.js";
import { ADDED_MODELS } from "../dist/local-models.js";
import { catalogPrice, catalogPrices, MODEL_PROVIDER, runModels, unpricedModels } from "../dist/model.js";

/** Meta's figures, written out here, not read from serve, so a catalog that drifts fails. No `tiers`: 1.0's 200K tier
 *  is not 1.1's. */
const MUSE_EMBER_1_1 = { input: 0.07, output: 0.35, cacheRead: 0.002, cacheWrite: 0 };
const ON_GATEWAY = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1" };
const META_KEY = { META_API_KEY: `not-a-secret-${"meta"}` };

test("muse-ember-1.1 on Meta's key is listed at Meta's price, on 1.0's wire, with its 1M context", async () => {
  const { models, model, unpriced } = await runModels(META_KEY, "meta/muse-ember-1.1");
  assert.equal(`${model.provider}/${model.modelId}`, "meta/muse-ember-1.1");
  const full = models.getModel("meta", "muse-ember-1.1");
  const like = models.getModel("meta", "muse-ember-1.0");
  assert.ok(full, "listed");
  assert.deepEqual(full.cost, MUSE_EMBER_1_1);
  assert.deepEqual([full.api, full.baseUrl, full.reasoning, full.thinkingLevelMap], [like.api, like.baseUrl, like.reasoning, like.thinkingLevelMap]);
  assert.deepEqual([full.name, full.contextWindow, full.maxTokens, full.input], ["Muse Ember 1.1", 1_048_576, like.maxTokens, ["text", "image"]]);
  assert.deepEqual([...unpriced], []);
  assert.deepEqual(await unpricedModels(META_KEY, "meta/muse-ember-1.1"), [], "the launch check has its price");
});

test("the gateway's bare muse-ember-1.1, and under agent-model/, resolves to Meta's row and nothing calls it unpriced", async () => {
  const catalog = await catalogPrices();
  assert.deepEqual(catalog.get("muse-ember-1.1")?.map((entry) => entry.provider), ["meta"], "one row, Meta's");
  assert.deepEqual(catalogPrice(catalog, "muse-ember-1.1", undefined), MUSE_EMBER_1_1);
  assert.deepEqual(catalogPrice(catalog, `${MODEL_PROVIDER}/muse-ember-1.1`, undefined), MUSE_EMBER_1_1);
  for (const [env, ref] of [[{ AGENT_MODEL: "muse-ember-1.1" }, undefined], [{}, `${MODEL_PROVIDER}/muse-ember-1.1`]]) {
    const what = ref ?? "muse-ember-1.1";
    const { models, model, unpriced } = await runModels({ ...ON_GATEWAY, ...env }, ref);
    assert.equal(model.modelId, "muse-ember-1.1", `${what}: the gateway's id, never the route prefix`);
    assert.deepEqual(models.getModel(model.provider, model.modelId)?.cost, MUSE_EMBER_1_1, what);
    assert.deepEqual([...unpriced], [], `${what}: priced`);
    assert.deepEqual(await unpricedModels({ ...ON_GATEWAY, ...env }, ref), [], `${what}: the launch check has its price`);
  }
});

test("a 300K-token prompt on muse-ember-1.1 is priced at the base rates: no tier, unlike 1.0's above 200K", async () => {
  const { models, model, unpriced } = await runModels({ ...ON_GATEWAY, AGENT_MODEL: "muse-ember-1.1" });
  const price = priceOf({ model, models, unpriced });
  // 20K new, 280K cached, 4K out: 20,000 x $0.07 + 280,000 x $0.002 + 4,000 x $0.35 a million = $0.00336.
  const long = price("muse-ember-1.1", { input: 20_000, cacheRead: 280_000, output: 4_000 });
  assert.ok(Math.abs(long - (20_000 * 0.07 + 280_000 * 0.002 + 4_000 * 0.35) / 1e6) < 1e-12, `300K prompt: ${long}`);
});

test("pi-ai's own catalog lists none of serve's added models: once it lists one, its entry stands and serve's row is stale", () => {
  const listed = new Set(builtinModels().getModels().map((model) => `${model.provider}/${model.id}`));
  assert.deepEqual(ADDED_MODELS.map(({ provider, id }) => `${provider}/${id}`).filter((ref) => listed.has(ref)), []);
});
