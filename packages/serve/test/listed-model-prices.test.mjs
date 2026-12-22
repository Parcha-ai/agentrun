// The price serve holds and books for every model it lists (model-form.ts FEATURED, in each form a run takes it: the
// vendor's own key, OpenRouter's, and the model gateway's bare id; and serve's own free OpenRouter entries), after serve's
// own prices over pi-ai's catalog (local-models.ts PRICE_OVERRIDES). Pinned figures, so a pi-ai upgrade that reprices
// its catalog cannot move what a listed model costs a run without this test saying so. USD per million tokens.
// No network: runModels only builds the models, with dummy keys.
import assert from "node:assert/strict";
import { test } from "node:test";
import { VERTEX_GEMINI_WRITES_FROM } from "../dist/local-models.js";
import { FEATURED } from "../dist/model-form.js";
import { runModels } from "../dist/model.js";

// Vertex bills a cache write on Gemini Helium, 4 Hydrogen and 4 Neon from VERTEX_GEMINI_WRITES_FROM, and a hold
// prices fresh input at that rate from then. These rows pin the prices before that date (node:test mocks Date);
// vertex-gemini-cache-writes.test.mjs checks both sides of it.
const BEFORE_WRITES = VERTEX_GEMINI_WRITES_FROM - 86_400_000;

const KEYS = { ANTHROPIC_API_KEY: `not-a-secret-${"a"}`, OPENAI_API_KEY: `not-a-secret-${"o"}`, PARTICLE_API_KEY: `not-a-secret-${"p"}`, OPENROUTER_API_KEY: `not-a-secret-${"r"}`,
  GEMINI_API_KEY: `not-a-secret-${"g"}`, XAI_API_KEY: `not-a-secret-${"x"}`, DEEPSEEK_API_KEY: `not-a-secret-${"d"}` };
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
  // Claude 5.6, serve's own entries (local-models.ts ADDED_MODELS) at Anthropic's list price: Opus 5.5's, and Sonnet 5.5's.
  "claude-sonnet-5-6": SONNET, "claude-opus-5-6": OPUS,
  "gpt-6.2-sol": SOL_6_2, "gpt-6.2-astra": ASTRA_6_2, "gpt-6.1-sol": SOL, "gpt-6.1-terra": TERRA, "gpt-6-luna": LUNA,
  "particle-1": PARTICLE,
};
// Google's, xAI's and DeepSeek's models, pi-ai's catalog prices, by the form a run takes: OpenRouter's cache writes and
// DeepSeek's providers there are priced apart, and the gateway's bare Gemini ids at Vertex's non-global price.
const BY_REF = {
  "google/gemini-4-neon": price(3, 15, 0.15, 0), "openrouter/google/gemini-4-neon": price(3, 15, 0.15, 0.083333), "agent-model/gemini-4-neon": price(3.3, 16.5, 0.165, 0),
  "google/gemini-4-carbon": price(4, 20, 0.2, 0), "openrouter/google/gemini-4-carbon": price(4, 20, 0.2, 0.375), "agent-model/gemini-4-carbon": price(4.4, 22, 0.22, 0),
  "google/gemini-4-hydrogen": price(1.5, 7.5, 0.075, 0), "openrouter/google/gemini-4-hydrogen": price(1.5, 7.5, 0.075, 0.083333), "agent-model/gemini-4-hydrogen": price(1.65, 8.25, 0.0825, 0),
  "google/gemini-4-argon": price(4, 20, 0.2, 0), "openrouter/google/gemini-4-argon": price(4, 20, 0.2, 0), "agent-model/gemini-4-argon": price(4.4, 22, 0.22, 0),
  ...Object.fromEntries(["xai/grok-4.7", "openrouter/x-ai/grok-4.7", "agent-model/grok-4.7"].map((ref) => [ref, price(2, 6, 0.5, 0, above(200_000, 4, 12, 1, 0))])),
  "deepseek/deepseek-flash": price(0.3, 1.2, 0.006, 0), "openrouter/deepseek/deepseek-v4.1-flash": price(0.051, 0.48, 0.018, 0), "agent-model/deepseek-flash": price(0.3, 1.2, 0.006, 0),
  "deepseek/deepseek-v4-pro": price(1.32, 3.96, 0.044, 0), "openrouter/deepseek/deepseek-v4-pro": price(0.888188, 1.5082, 0.2, 0), "agent-model/deepseek-v4-pro": price(1.925, 3.828, 0.165, 0),
};
const PRICED_BY_REF = ["google", "xai", "deepseek"];
/** Each form a run takes a listed model in, as serve names it there, with the key it runs on. */
const FORMS = {
  anthropic: (id) => [`anthropic/${id}`, `openrouter/anthropic/${id.replace(/-(\d+)-(\d+)$/, "-$1.$2")}`],
  openai: (id) => [`openai/${id}`, `openrouter/openai/${id}`],
  particle: (id) => [`particle/${id}`, `openrouter/particle-ai/${id}`],
  google: (id) => [`google/${id}`, `openrouter/google/${id}`],
  xai: (id) => [`xai/${id}`, `openrouter/x-ai/${id}`],
  deepseek: (id) => [`deepseek/${id}`, `openrouter/deepseek/${id === "deepseek-flash" ? "deepseek-v4.1-flash" : id}`],
};
/** serve's own entries on OpenRouter at $0. */
const OWN_FREE = ["openrouter/inclusionai/ling-3.2-flash:free", "openrouter/baidu/ernie-5.5-flash-preview:free"];

const costOf = async (env, ref) => {
  const { models, model, unpriced } = await runModels(env, ref);
  return unpriced.size ? "unpriced" : models.getModel(model.provider, model.modelId)?.cost;
};

test("every listed model is priced at its pinned list price, on its vendor's key, on OpenRouter's, and bare through the gateway", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: BEFORE_WRITES });
  const byId = FEATURED.filter((p) => !PRICED_BY_REF.includes(p.vendor));
  assert.deepEqual(byId.flatMap((p) => p.ids).sort(), Object.keys(BY_ID).sort(), "a pinned price for every featured model");
  const got = {};
  const want = {};
  for (const { vendor, ids } of FEATURED) {
    for (const id of ids) {
      const pinned = (ref) => (PRICED_BY_REF.includes(vendor) ? BY_REF[ref] : BY_ID[id]);
      for (const ref of FORMS[vendor](id)) [got[ref], want[ref]] = [await costOf(KEYS, ref), pinned(ref)];
      [got[`agent-model/${id}`], want[`agent-model/${id}`]] = [await costOf(GATEWAY, `agent-model/${id}`), pinned(`agent-model/${id}`)];
    }
  }
  for (const ref of Object.keys(BY_REF)) assert.ok(ref in want, `${ref} is a form of a featured model`);
  for (const ref of OWN_FREE) [got[ref], want[ref]] = [await costOf(KEYS, ref), FREE];
  assert.deepEqual(got, want);
});
