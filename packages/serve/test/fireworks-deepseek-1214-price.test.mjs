// DeepSeek V4.1 Flash 1214 on Fireworks costs $0.15 input, $0.003 cached input and $0.60 output a million tokens
// (https://docs.fireworks.ai/serverless/pricing, read 2026-12-21), a cache write billed as input. pi-ai 1.11.0
// lists that write at $0 and the model as accounts/fireworks/models/deepseek-v4p1-flash-1214 alone, so serve sets both
// (local-models.ts PRICE_OVERRIDES, GATEWAY_PRICE_IDS); without them a capped run on a gateway's
// fireworks/deepseek-v4.1-flash-1214 is refused for having no price. No network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { priceOf } from "../dist/adapters.js";
import { catalogPrice, catalogPrices, MODEL_PROVIDER, runModels, unpricedModels } from "../dist/model.js";

/** Fireworks' figures, written out here, not read from serve, so a catalog that drifts fails. */
const PRICE = { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0.15 };
const ID = "fireworks/deepseek-v4.1-flash-1214";
const ON_GATEWAY = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1" };

test("the gateway's fireworks/deepseek-v4.1-flash-1214, bare or under agent-model/, is priced at Fireworks' list", async () => {
  const catalog = await catalogPrices();
  for (const [id, named] of [[`${MODEL_PROVIDER}/${ID}`, MODEL_PROVIDER], [`${MODEL_PROVIDER}/${ID}`, undefined], [ID, undefined]]) {
    assert.deepEqual(catalogPrice(catalog, id, named), PRICE, `${id} (${named ?? "no provider named"})`);
  }
  const { models, model, unpriced } = await runModels(ON_GATEWAY, `${MODEL_PROVIDER}/${ID}`);
  assert.deepEqual(models.getModel(model.provider, model.modelId)?.cost, PRICE, "the run's model");
  assert.deepEqual([...unpriced], []);
  assert.deepEqual(await unpricedModels(ON_GATEWAY, `${MODEL_PROVIDER}/${ID}`), [], "the launch check has its price");
});

test("a request on it is priced as the gateway bills it, its uncached prompt counted as cache writes", async () => {
  const { models, model, unpriced } = await runModels(ON_GATEWAY, `${MODEL_PROVIDER}/${ID}`);
  const price = priceOf({ model, models, unpriced });
  // 100,000 prompt tokens, 60,000 read from the cache and the other 40,000 reported as cache writes, and 2,000 out:
  // 40,000 x $0.15 + 60,000 x $0.003 + 2,000 x $0.60 a million = $0.00738.
  const cost = price(model.modelId, { input: 0, cacheWrite: 40_000, cacheRead: 60_000, output: 2_000 });
  assert.ok(Math.abs(cost - 0.00738) < 1e-9, `${cost}`);
});

test("the gateway's deepseek-v4.1-flash-1214, which names no provider, is held at the dearest one's list", async () => {
  // https://www.baseten.co/pricing/, read 2026-12-23. A gateway may answer the bare id from any of its providers.
  const dearest = { input: 0.25, output: 1, cacheRead: 0.005, cacheWrite: 0 };
  const catalog = await catalogPrices();
  for (const id of ["deepseek-v4.1-flash-1214", "baseten/deepseek-v4.1-flash-1214"]) {
    assert.deepEqual(catalogPrice(catalog, `${MODEL_PROVIDER}/${id}`, MODEL_PROVIDER), dearest, id);
    assert.deepEqual(await unpricedModels(ON_GATEWAY, `${MODEL_PROVIDER}/${id}`), [], id);
  }
});

test("the gateway's DeepSeek V4.1 Flash is priced at Fireworks' list, not at the lower price other providers list the same id at", async () => {
  const catalog = await catalogPrices();
  // https://docs.fireworks.ai/serverless/pricing, read 2026-12-23.
  const price = { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 };
  for (const id of ["fireworks/deepseek-v4.1-flash", "deepseek-v4.1-flash", "baseten/deepseek-v4.1-flash", "particle/deepseek-v4.1-flash"]) {
    assert.deepEqual(catalogPrice(catalog, `${MODEL_PROVIDER}/${id}`, MODEL_PROVIDER), price, id);
  }
  assert.deepEqual(catalogPrice(catalog, `${MODEL_PROVIDER}/fireworks/inkling-2-small`, MODEL_PROVIDER), { input: 0.3, output: 1, cacheRead: 0.03, cacheWrite: 0 });
});
