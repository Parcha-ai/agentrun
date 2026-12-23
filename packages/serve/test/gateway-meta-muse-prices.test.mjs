// Meta's Muse Wonder 1.0, Muse Spark Open and Muse Glimmer 1.5, as a run on the model gateway names them, are priced at what
// their provider bills, USD per million tokens:
//  - Wonder 1.0 at Meta's list: $4 input, $0.20 cached input, $20 output, no cache-write charge and no long-context tier
//    (https://dev.meta.ai/docs/pricing-rate-limits, read 2026-12-23);
//  - Spark Open at Fireworks' serverless list: $1.25 / $0.15 / $4.25, a cache write billed as input
//    (https://docs.fireworks.ai/serverless/pricing, read 2026-12-23);
//  - Glimmer 1.5 at the price of every provider on OpenRouter: $0.30 / $0.04 / $1.20
//    (https://openrouter.ai/api/v1/models/meta/muse-glimmer-1.5/endpoints, read 2026-12-23).
// The figures are written out here, not read from serve, so a catalog that drifts fails. No network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { priceOf } from "../dist/adapters.js";
import { catalogPrice, catalogPrices, gatewayOutputCeiling, MODEL_PROVIDER, runModels, unpricedModels } from "../dist/model.js";

const ON_GATEWAY = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1" };
const WONDER = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 };
const SPARK_OPEN = { input: 1.25, output: 4.25, cacheRead: 0.15, cacheWrite: 1.25 };
const GLIMMER = { input: 0.3, output: 1.2, cacheRead: 0.04, cacheWrite: 0 };
const PRICES = {
  "muse-wonder-1.0": WONDER,
  "meta/muse-wonder-1.0": WONDER,
  "fireworks/muse-spark-open": SPARK_OPEN,
  "muse-glimmer-1.5": GLIMMER,
  "meta/muse-glimmer-1.5": GLIMMER,
};

test("each Muse route, bare or under the gateway's own name, is priced at its provider's bill", async () => {
  const catalog = await catalogPrices();
  for (const [id, price] of Object.entries(PRICES)) {
    for (const [named, as] of [[undefined, id], [undefined, `${MODEL_PROVIDER}/${id}`], [MODEL_PROVIDER, `${MODEL_PROVIDER}/${id}`]]) {
      assert.deepEqual(catalogPrice(catalog, as, named), price, `${as} (${named ?? "no provider named"})`);
    }
  }
});

test("a run on each Muse route has its price, so a capped run is not refused", async () => {
  for (const [id, price] of Object.entries(PRICES)) {
    const { models, model, unpriced } = await runModels(ON_GATEWAY, `${MODEL_PROVIDER}/${id}`);
    assert.deepEqual(models.getModel(model.provider, model.modelId)?.cost, price, id);
    assert.deepEqual([...unpriced], [], id);
    assert.deepEqual(await unpricedModels(ON_GATEWAY, `${MODEL_PROVIDER}/${id}`), [], `${id}: the launch check has its price`);
  }
});

test("Spark Open's uncached prompt, reported as cache writes, is booked at the input price", async () => {
  const { models, model, unpriced } = await runModels(ON_GATEWAY, `${MODEL_PROVIDER}/fireworks/muse-spark-open`);
  // 40,000 x $1.25 + 60,000 x $0.15 + 2,000 x $4.25 a million = $0.0675.
  const cost = priceOf({ model, models, unpriced })(model.modelId, { input: 0, cacheWrite: 40_000, cacheRead: 60_000, output: 2_000 });
  assert.ok(Math.abs(cost - 0.0675) < 1e-9, `${cost}`);
});

test("each Muse route may answer with the gateway's most output tokens, not the 32,000 of a model nothing lists", async () => {
  const catalog = await catalogPrices();
  for (const id of Object.keys(PRICES)) {
    assert.equal(gatewayOutputCeiling(catalog, id, undefined), 64_000, id);
    assert.equal(gatewayOutputCeiling(catalog, `${MODEL_PROVIDER}/${id}`, MODEL_PROVIDER), 64_000, `${MODEL_PROVIDER}/${id}`);
  }
});

test("Glimmer 1.5 on OpenRouter asks for no more output than its providers serve", async () => {
  const { models, model } = await runModels({ OPENROUTER_API_KEY: "k" }, "openrouter/meta/muse-glimmer-1.5");
  assert.equal(models.getModel(model.provider, model.modelId)?.maxTokens, 65_536);
});
