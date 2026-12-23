// Qwen4 Max on Fireworks costs $1.50 input, $0.075 cached input and $4.50 output a million tokens, with no cache-write
// premium: a token written to the cache is billed as input. pi-ai 1.11.0 lists Fireworks' entry only as
// accounts/fireworks/models/qwen4-max, so the gateway's fireworks/qwen4-max was priced at opencode-go's bare qwen4-max
// ($1.875 cache write), and a run's figure read over the gateway's own bill. serve prices it at Fireworks' entry
// (local-models.ts GATEWAY_PRICE_IDS, PRICE_OVERRIDES). No network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { priceOf } from "../dist/adapters.js";
import { GATEWAY_PRICE_IDS } from "../dist/local-models.js";
import { catalogPrice, catalogPrices, catalogWindow, MODEL_PROVIDER, runModels, unpricedModels } from "../dist/model.js";

/** Fireworks' figures, written out here, not read from serve, so a catalog that drifts fails. */
const FIREWORKS_QWEN4_MAX = { input: 1.5, output: 4.5, cacheRead: 0.075, cacheWrite: 1.5 };
const ON_GATEWAY = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1" };

test("the gateway's fireworks/qwen4-max, bare or under agent-model/, is priced at Fireworks' entry", async () => {
  const catalog = await catalogPrices();
  assert.deepEqual(catalog.get("accounts/fireworks/models/qwen4-max")?.find((entry) => entry.provider === "fireworks")?.cost, FIREWORKS_QWEN4_MAX, "Fireworks' own entry");
  for (const [id, named] of [[`${MODEL_PROVIDER}/fireworks/qwen4-max`, MODEL_PROVIDER], [`${MODEL_PROVIDER}/fireworks/qwen4-max`, undefined], ["fireworks/qwen4-max", undefined]]) {
    assert.deepEqual(catalogPrice(catalog, id, named), FIREWORKS_QWEN4_MAX, `${id} (${named ?? "no provider named"})`);
  }
  const { models, model, unpriced } = await runModels(ON_GATEWAY, `${MODEL_PROVIDER}/fireworks/qwen4-max`);
  assert.deepEqual(models.getModel(model.provider, model.modelId)?.cost, FIREWORKS_QWEN4_MAX, "the run's model");
  assert.deepEqual([...unpriced], []);
  assert.deepEqual(await unpricedModels(ON_GATEWAY, `${MODEL_PROVIDER}/fireworks/qwen4-max`), [], "the launch check has its price");
});

test("a request on fireworks/qwen4-max is priced as the gateway bills it, its uncached prompt counted as cache writes", async () => {
  const { models, model, unpriced } = await runModels(ON_GATEWAY, `${MODEL_PROVIDER}/fireworks/qwen4-max`);
  const price = priceOf({ model, models, unpriced });
  // 100,000 prompt tokens, 60,000 read from the cache and the other 40,000 reported as cache writes, and 2,000 out:
  // 40,000 x $1.50 + 60,000 x $0.075 + 2,000 x $4.50 a million = $0.0735. At a $1.875 cache write it would read $0.0885.
  const cost = price(model.modelId, { input: 0, cacheWrite: 40_000, cacheRead: 60_000, output: 2_000 });
  assert.ok(Math.abs(cost - 0.0735) < 1e-9, `${cost}`);
});

test("no Fireworks id but GATEWAY_PRICE_IDS' gets a bare-id price, and a bare qwen4-max keeps its price", async () => {
  const catalog = await catalogPrices();
  assert.equal(catalogPrice(catalog, `${MODEL_PROVIDER}/fireworks/not-a-catalog-model`, MODEL_PROVIDER), undefined);
  // pi-ai lists Fireworks' models only under accounts/fireworks/ (models/<id>, routers/<id>), so a Fireworks entry under
  // any other id is one GATEWAY_PRICE_IDS put there. A blanket alias over every Fireworks model would add more, pricing
  // ids that are unpriced today.
  const aliased = GATEWAY_PRICE_IDS.filter((entry) => entry.provider === "fireworks").map((entry) => entry.id);
  const fireworksElsewhere = [...catalog]
    .filter(([key, listed]) => !key.startsWith("accounts/fireworks/") && listed.some((entry) => entry.provider === "fireworks"))
    .map(([key]) => key);
  assert.deepEqual(fireworksElsewhere.sort(), [...aliased].sort());
  // No vendor named: the highest paid entry under the bare id, as before (opencode-go's, the first of equals).
  assert.deepEqual(catalogPrice(catalog, "qwen4-max", undefined), { input: 1.5, output: 4.5, cacheRead: 0.075, cacheWrite: 1.875 });
});

test("the gateway's fireworks/qwen4-max takes Fireworks' 262,144-token window, so pi compacts before Fireworks refuses the prompt", async () => {
  const catalog = await catalogPrices();
  for (const [id, named] of [[`${MODEL_PROVIDER}/fireworks/qwen4-max`, MODEL_PROVIDER], ["fireworks/qwen4-max", undefined], ["qwen4-max", "fireworks"]]) {
    assert.equal(catalogWindow(catalog, id, named), 262_144, `${id} (${named ?? "no provider named"})`);
  }
  const { models, model } = await runModels(ON_GATEWAY, `${MODEL_PROVIDER}/fireworks/qwen4-max`);
  assert.equal(models.getModel(model.provider, model.modelId)?.contextWindow, 262_144, "the run's model");
  // Another vendor's qwen4-max keeps the gateway's stand-in window: only Fireworks' is raised.
  assert.equal(catalogWindow(catalog, "qwen/qwen4-max", undefined), undefined);
});
