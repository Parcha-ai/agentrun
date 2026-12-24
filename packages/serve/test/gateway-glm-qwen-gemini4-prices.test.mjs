// GLM 5.4, Qwen4 Max and the four Gemini 4 models, as a run on the model gateway names them, are priced at what their
// provider bills, USD per million tokens, from serve's catalog (pi-ai's entries and local-models.ts PRICE_OVERRIDES):
//  - GLM 5.4 at Z.AI's list: $1.40 input, $0.26 cached input, $4.40 output (https://docs.z.ai/guides/overview/pricing,
//    read 2026-12-13);
//  - Qwen4 Max at Fireworks' list, $1.50 / $0.075 / $4.50, a cache write billed as input
//    (https://fireworks.ai/models/fireworks/qwen4-max, read 2026-12-13);
//  - Gemini 4 at Vertex's non-global price, 10% over Google's list (https://aistudio.google.com/docs/pricing, read
//    2026-12-13), which a gateway that sends Gemini 4 to a Vertex multi-region bills: a bare id is priced at the highest
//    entry listed, so a turn another route answers is priced high, never low. Implicit caching bills no writes.
// The figures are written out here, not read from serve, so a catalog that drifts fails. No network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { VERTEX_GEMINI_WRITES_FROM } from "../dist/local-models.js";
import { calculateCost } from "@earendil-works/pi-ai";
import { catalogPrice, catalogPrices, MODEL_PROVIDER, runModels, unpricedModels } from "../dist/model.js";

// Vertex bills a cache write on Gemini Helium, 4 Hydrogen and 4 Neon from VERTEX_GEMINI_WRITES_FROM, and a hold
// prices fresh input at that rate from then. These rows pin the prices before that date (node:test mocks Date);
// vertex-gemini-cache-writes.test.mjs checks both sides of it.
const BEFORE_WRITES = VERTEX_GEMINI_WRITES_FROM - 86_400_000;

const ON_GATEWAY = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1" };
const GEMINI_4_ARGON = { input: 4.4, output: 22, cacheRead: 0.22, cacheWrite: 0 };
const PRICES = {
  "glm-5.4": { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 },
  "z-ai/glm-5.4": { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 },
  "fireworks/qwen4-max": { input: 1.5, output: 4.5, cacheRead: 0.075, cacheWrite: 1.5 },
  "gemini-4-argon": GEMINI_4_ARGON,
  "gemini-4-carbon": GEMINI_4_ARGON,
  "gemini-4-neon": { input: 3.3, output: 16.5, cacheRead: 0.165, cacheWrite: 0 },
  "gemini-4-hydrogen": { input: 1.65, output: 8.25, cacheRead: 0.0825, cacheWrite: 0 },
  // Gemini Helium, Hydrogen's successor, at Hydrogen's prices (https://ai.google.dev/gemini-api/docs/pricing, read
  // 2026-12-18): serve's own google-vertex row (local-models.ts ADDED_MODELS), as pi-ai 1.11.0 does not list it there.
  "gemini-helium": { input: 1.65, output: 8.25, cacheRead: 0.0825, cacheWrite: 0 },
};

test("each route, bare or under the gateway's own name, is priced at its provider's bill", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: BEFORE_WRITES });
  const catalog = await catalogPrices();
  for (const [id, price] of Object.entries(PRICES)) {
    for (const [named, as] of [[undefined, id], [MODEL_PROVIDER, `${MODEL_PROVIDER}/${id}`]]) assert.deepEqual(catalogPrice(catalog, as, named), price, `${as} (${named ?? "no provider named"})`);
  }
});

test("a run on each route has its price: none is left unpriced, none is free", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: BEFORE_WRITES });
  for (const [id, price] of Object.entries(PRICES)) {
    const { models, model, unpriced } = await runModels(ON_GATEWAY, `${MODEL_PROVIDER}/${id}`);
    assert.deepEqual([...unpriced], [], id);
    assert.deepEqual(await unpricedModels(ON_GATEWAY, `${MODEL_PROVIDER}/${id}`), [], `${id}: the launch check has its price`);
    const cost = models.getModel(model.provider, model.modelId)?.cost;
    assert.deepEqual({ input: cost?.input, output: cost?.output, cacheRead: cost?.cacheRead, cacheWrite: cost?.cacheWrite }, price, id);
    for (const rate of ["input", "output", "cacheRead"]) assert.ok(cost[rate] > 0, `${id}: ${rate} is priced, never $0`);
  }
});

test("the rates are per million tokens on one flat price: no long-context tier, and a cache write as each provider bills it", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: BEFORE_WRITES });
  const catalog = await catalogPrices();
  for (const [id, price] of Object.entries(PRICES)) {
    const listed = catalogPrice(catalog, id, undefined);
    assert.equal(listed.tiers, undefined, `${id} has no price tier`);
  }
  // A request of a million tokens of each kind, priced as a run prices its replies (pi-ai's calculateCost on the run's
  // model), costs each rate in dollars: the rates are per million tokens, and no long-context tier applies at that size.
  const usage = { input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite: 1e6, totalTokens: 4e6, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  for (const [id, price] of Object.entries(PRICES)) {
    const { models, model } = await runModels(ON_GATEWAY, `${MODEL_PROVIDER}/${id}`);
    const billed = calculateCost(models.getModel(model.provider, model.modelId), structuredClone(usage));
    const close = (actual, expected, what) => assert.ok(Math.abs(actual - expected) < 1e-9, `${id}: ${what} ${actual} != ${expected}`);
    for (const rate of ["input", "output", "cacheRead", "cacheWrite"]) close(billed[rate], price[rate], rate);
    close(billed.total, price.input + price.output + price.cacheRead + price.cacheWrite, "total");
  }
  // Fireworks bills a token written to the cache as input; Google's implicit cache and Z.AI's bill no write.
  assert.equal(PRICES["fireworks/qwen4-max"].cacheWrite, PRICES["fireworks/qwen4-max"].input);
  for (const id of ["glm-5.4", "gemini-4-argon", "gemini-4-carbon", "gemini-4-neon", "gemini-4-hydrogen", "gemini-helium"]) assert.equal(catalogPrice(catalog, id, undefined).cacheWrite, 0, id);
});
