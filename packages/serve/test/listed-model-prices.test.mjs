// The price serve holds and books for every model it lists (model-form.ts PICKABLE, in each form a run takes it: the
// vendor's own key, OpenRouter's, and the model gateway's bare id; and serve's own free OpenRouter entries), after serve's
// own prices over pi-ai's catalog (local-models.ts PRICE_OVERRIDES). Pinned figures, so a pi-ai upgrade that reprices
// its catalog cannot move what a listed model costs a run without this test saying so. USD per million tokens.
// No network: runModels only builds the models, with dummy keys.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PICKABLE } from "../dist/model-form.js";
import { runModels } from "../dist/model.js";

const KEYS = { ANTHROPIC_API_KEY: `not-a-secret-${"a"}`, OPENAI_API_KEY: `not-a-secret-${"o"}`, PARTICLE_API_KEY: `not-a-secret-${"p"}`, OPENROUTER_API_KEY: `not-a-secret-${"r"}` };
const GATEWAY = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1" };

const price = (input, output, cacheRead, cacheWrite, tier) => ({ input, output, cacheRead, cacheWrite, ...(tier ? { tiers: [tier] } : {}) });
const above = (inputTokensAbove, input, output, cacheRead, cacheWrite) => ({ inputTokensAbove, input, output, cacheRead, cacheWrite });
const SONNET = price(2, 10, 0.1, 2.5);
const OPUS = price(4, 20, 0.2, 5);
const HAIKU = price(0.1, 0.5, 0.01, 0.125, above(100_000, 0.5, 2.5, 0.05, 0.625));
const FABLE = price(8, 40, 0.2, 10);
const SOL = price(2, 10, 0.1, 2.5, above(272_000, 4, 15, 0.2, 5));
const TERRA = price(1, 5, 0.05, 1.25, above(272_000, 2, 7.5, 0.1, 2.5));
const LUNA = price(0.1, 0.5, 0.01, 0.125, above(272_000, 0.2, 0.75, 0.02, 0.25));
// GPT-6.2, serve's own entries (local-models.ts ADDED_MODELS) at OpenAI's list price.
const SOL_6_2 = price(2, 10, 0.1, 2.5, above(272_000, 4, 15, 0.2, 5));
const ASTRA_6_2 = price(8, 40, 0.4, 10, above(272_000, 16, 60, 0.8, 20));
// Particle's list price (particle-provider.ts PARTICLE_1_PRICE), never OpenRouter's promotional one in pi-ai's catalog.
const PARTICLE = price(0.25, 1, 0.03, 0);
const FREE = price(0, 0, 0, 0);

/** Each listed model's price, by the vendor's own id. */
const BY_ID = {
  "claude-sonnet-5-5": SONNET, "claude-opus-5-5": OPUS, "claude-haiku-5-5": HAIKU, "claude-fable-5-2": FABLE,
  "gpt-6.2-sol": SOL_6_2, "gpt-6.2-astra": ASTRA_6_2, "gpt-6.1-sol": SOL, "gpt-6.1-terra": TERRA, "gpt-6-luna": LUNA,
  "particle-1": PARTICLE,
};
/** Each form a run takes a listed model in, as serve names it there, with the key it runs on. */
const FORMS = {
  anthropic: (id) => [`anthropic/${id}`, `openrouter/anthropic/${id.replace(/-(\d+)-(\d+)$/, "-$1.$2")}`],
  openai: (id) => [`openai/${id}`, `openrouter/openai/${id}`],
  particle: (id) => [`particle/${id}`, `openrouter/particle-ai/${id}`],
};
/** serve's own entries on OpenRouter at $0. */
const OWN_FREE = ["openrouter/inclusionai/ling-3.2-flash:free", "openrouter/baidu/ernie-5.5-flash-preview:free"];

const costOf = async (env, ref) => {
  const { models, model, unpriced } = await runModels(env, ref);
  return unpriced.size ? "unpriced" : models.getModel(model.provider, model.modelId)?.cost;
};

test("every listed model is priced at its pinned list price, on its vendor's key, on OpenRouter's, and bare through the gateway", async () => {
  assert.deepEqual(PICKABLE.flatMap((p) => p.ids).sort(), Object.keys(BY_ID).sort(), "a pinned price for every pickable model");
  const got = {};
  const want = {};
  for (const { vendor, ids } of PICKABLE) {
    for (const id of ids) {
      for (const ref of FORMS[vendor](id)) [got[ref], want[ref]] = [await costOf(KEYS, ref), BY_ID[id]];
      [got[`agent-model/${id}`], want[`agent-model/${id}`]] = [await costOf(GATEWAY, `agent-model/${id}`), BY_ID[id]];
    }
  }
  for (const ref of OWN_FREE) [got[ref], want[ref]] = [await costOf(KEYS, ref), FREE];
  assert.deepEqual(got, want);
});
