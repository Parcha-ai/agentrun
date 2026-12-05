// GPT-5.6 Sol costs $5 input, $0.50 cached input and $30 output a million tokens, and a request whose prompt passes 272K
// tokens 2x input (cached input too) and 1.5x output: OpenAI's price since its price cut ended, and the model gateway's
// on both its routes (its OpenAI and Azure AI Foundry deployments). pi-ai 1.5.2 (and 1.7.0) still
// list the cut's $4 / $20 / $0.40, so serve sets the price over pi-ai's catalog (local-models.ts PRICE_OVERRIDES), and a
// run on the gateway's gpt-5.6-sol is held and booked at the gateway's figures, not 78% of them. No network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { priceOf } from "../dist/adapters.js";
import { withLocalModels } from "../dist/local-models.js";
import { MODEL_PROVIDER, runModels, unpricedModels } from "../dist/model.js";

/** The gateway's figures for gpt-5.6-sol, USD per million tokens, as its deployments state them (model_info: $5 / $30 /
 *  $0.50, and $10 / $45 past 272K), with OpenAI's 2x cached input past 272K, which the gateway's config does not state,
 *  and a cache write at the input price: written out here, not read from serve, so a catalog that drifts fails. */
const GATEWAY = { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 5, tiers: [{ inputTokensAbove: 272_000, input: 10, output: 45, cacheRead: 1, cacheWrite: 10 }] };
const ON_GATEWAY = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1" };

/** A production turn's requests on the gateway's gpt-5.6-sol, each under 272K prompt tokens (agentrun booked them at
 *  the base rates): 41,462 new input, 552,229 cached and 2,764 output tokens in all. */
const A_TURN = [
  { input: 10_366, cacheRead: 138_058, output: 691 },
  { input: 10_366, cacheRead: 138_057, output: 691 },
  { input: 10_365, cacheRead: 138_057, output: 691 },
  { input: 10_365, cacheRead: 138_057, output: 691 },
];

test("gpt-5.6-sol through the gateway, bare and under agent-model/, is priced at the gateway's figures and nothing calls it unpriced", async () => {
  for (const [env, ref] of [[{ AGENT_MODEL: "gpt-5.6-sol" }, undefined], [{}, `${MODEL_PROVIDER}/gpt-5.6-sol`]]) {
    const what = ref ?? "gpt-5.6-sol";
    const { models, model, unpriced } = await runModels({ ...ON_GATEWAY, ...env }, ref);
    assert.equal(model.modelId, "gpt-5.6-sol", `${what}: the gateway's id, never the route prefix`);
    assert.deepEqual(models.getModel(model.provider, model.modelId)?.cost, GATEWAY, what);
    assert.deepEqual([...unpriced], [], `${what}: priced`);
    assert.deepEqual(await unpricedModels({ ...ON_GATEWAY, ...env }, ref), [], `${what}: the launch check has its price`);
  }
});

test("OpenAI's, Azure's and OpenRouter's gpt-5.6-sol carry OpenAI's price, tiers included", () => {
  const models = withLocalModels(builtinModels());
  for (const [provider, id] of [["openai", "gpt-5.6-sol"], ["azure", "gpt-5.6-sol"], ["openrouter", "openai/gpt-5.6-sol"]]) {
    assert.deepEqual(models.getModel(provider, id)?.cost, GATEWAY, `${provider}/${id}`);
  }
});

test("a production turn's usage on gpt-5.6-sol prices at the gateway's $0.566, not the stale catalog's $0.442; a request past 272K at the tier", async () => {
  const { models, model } = await runModels({ ...ON_GATEWAY, AGENT_MODEL: "gpt-5.6-sol" });
  const price = priceOf({ model, models });
  const usd = A_TURN.reduce((sum, usage) => sum + price("gpt-5.6-sol", usage), 0);
  // 41,462 x $5 + 552,229 x $0.50 + 2,764 x $30 a million: $0.5663445. The catalog's $4 / $0.40 / $20 priced $0.4420196.
  assert.ok(Math.abs(usd - 0.5663445) < 1e-9, `the turn: ${usd}`);
  // A 300K prompt (20K new, 280K cached) is priced whole at the tier: $10 in, $1 cached, $45 out.
  const long = price("gpt-5.6-sol", { input: 20_000, cacheRead: 280_000, output: 4_000 });
  assert.ok(Math.abs(long - (20_000 * 10 + 280_000 * 1 + 4_000 * 45) / 1e6) < 1e-12, `300K prompt: ${long}`);
});
