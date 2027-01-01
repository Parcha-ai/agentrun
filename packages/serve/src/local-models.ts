import type { Api, Model, MutableModels, Provider } from "@earendil-works/pi-ai";
import { freeModel, type ModelPrice, ROUTERS } from "@parcha/agentrun-kernel/kernel/cap";
import { PARTICLE_1_PRICE, particleProvider } from "./particle-provider.js";

export { PARTICLE_1_PRICE } from "./particle-provider.js";

/** How a model takes its tools: "native", the request's own tools parameter (every model pi-ai lists), or "text", the
 *  tools described in its system prompt and its calls read back from its reply (runner/text-tools.ts, on the runner's
 *  translated route, runner/model-route.ts). A wire format of the model's provider, not a choice of a task's. */
export type ToolsAs = "native" | "text";

/** Google's prices of Gemini 4, USD per million tokens, Standard tier: input, output (thinking included) and context
 *  cache reads, with no prompt-size tiers and no cache-write charge (implicit caching only). `_PRICE` is the list price
 *  (https://aistudio.google.com/docs/pricing, read 2026-12-02), which Vertex AI bills on its `global` endpoint;
 *  `_VERTEX_PRICE` is what Vertex bills on any other endpoint (regional or multi-region), 10% over it
 *  (https://cloud.google.com/vertex-ai/generative-ai/pricing, "Non-global", read 2026-12-02). The google-vertex
 *  provider calls the location it is given, so its entries carry the non-global price: a hold on a `global` call errs
 *  10% high, never low. Argon and Carbon cost this from 2026-12-01; before, both were at a promotional $2 / $10. pi-ai 1.12.0
 *  lists the list price under every provider, google-vertex's included, so Vertex's non-global price is set over it
 *  (PRICE_OVERRIDES). */
const GEMINI_4_NEON_VERTEX_PRICE = { input: 3.3, output: 16.5, cacheRead: 0.165, cacheWrite: 0 };
const GEMINI_4_ARGON_PRICE = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 };
const GEMINI_4_ARGON_VERTEX_PRICE = { input: 4.4, output: 22, cacheRead: 0.22, cacheWrite: 0 };
const GEMINI_4_CARBON_VERTEX_PRICE = { ...GEMINI_4_ARGON_VERTEX_PRICE };
const GEMINI_4_HYDROGEN_VERTEX_PRICE = { input: 1.65, output: 8.25, cacheRead: 0.0825, cacheWrite: 0 };

/** Gemini Helium on Vertex's non-global endpoints, USD per million tokens, Standard tier: 10% over Google's list price
 *  (https://cloud.google.com/gemini-enterprise-agent-platform/generative-ai/pricing, read 2026-12-18), Gemini 4
 *  Hydrogen's exactly. Vertex lists a cache write from 2027-01-12 (VERTEX_GEMINI_WRITES). */
const GEMINI_HELIUM_VERTEX_PRICE = { input: 1.65, output: 8.25, cacheRead: 0.0825, cacheWrite: 0 };

/** Google list prices (https://ai.google.dev/gemini-api/docs/pricing and
 *  https://cloud.google.com/vertex-ai/generative-ai/pricing, read 2027-01-01). pi-ai 1.12.0 lists Flash at Google's
 *  global price and Robotics ER 2 at its only price on both providers. Vertex Flash takes the non-global price.
 *  Gemini 2.5 Pro has no row here: the Gemini API answers it with Gemini 3.8 Flash at that model's rates, as pi-ai lists
 *  it (https://ai.google.dev/gemini-api/docs/deprecations, read 2027-01-01). */
const GEMINI_FLASH_VERTEX_PRICE = { input: 1.65, output: 8.25, cacheRead: 0.165, cacheWrite: 0 };

/** The same three on OpenRouter, as its model list states them (https://openrouter.ai/api/v1/models, read 2027-01-01);
 *  pi-ai 1.12.0 lists half. Its list puts 3.8 Flash at the non-global price, above its standard endpoints' $1.50 / $7.50:
 *  the row keeps the higher, so a hold is never under what can be billed. */
const GEMINI_FLASH_OPENROUTER_PRICE = { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0.083333 };
const GEMINI_3_8_FLASH_OPENROUTER_PRICE = { input: 1.65, output: 8.25, cacheRead: 0.165, cacheWrite: 0.083333 };

/** Vertex's cache-write price of the Gemini models it lists one for, USD per million tokens, on its non-global endpoints
 *  (the dearer, as serve's google-vertex rows carry): 1.25x the non-global input price. Vertex's Gemini pricing page marks
 *  each "Pricing for cache write effective January 12, 2027" (read 2026-12-18, 12-20 and 12-21): Gemini Helium and Gemini
 *  4 Hydrogen $2.0625 (global $1.875), Gemini 4 Neon $4.125 (global $3.75). Gemini 4 Argon and Carbon list none. The page
 *  does not say whether an implicit cache's writes are billed, and neither Vertex nor a gateway calling it reports the
 *  tokens a request writes (pi-ai's google-vertex answer counts none). So from VERTEX_GEMINI_WRITES_FROM the row carries
 *  the write rate (withLocalModels): a hold prices each fresh input token at the dearer of input and write (the kernel
 *  cap's pricingOf), so it is never under what Vertex bills; an answer is booked as it reports, a write only when one is
 *  reported, and the gateway's own write rule never moves a Gemini answer (model.ts gatewayBilledCost). Before then the
 *  rows are as they were. */
export const VERTEX_GEMINI_WRITES: readonly { readonly provider: string; readonly id: string; readonly cacheWrite: number }[] = [
  { provider: "google-vertex", id: "gemini-helium", cacheWrite: 2.0625 },
  { provider: "google-vertex", id: "gemini-4-hydrogen", cacheWrite: 2.0625 },
  { provider: "google-vertex", id: "gemini-4-neon", cacheWrite: 4.125 },
];
/** When Vertex starts billing VERTEX_GEMINI_WRITES: 2027-01-12T00:00Z. */
export const VERTEX_GEMINI_WRITES_FROM = Date.parse("2027-01-12T00:00:00Z");

/** OpenAI's price of GPT-5.6 Sol, USD per million tokens: $5 input, $0.50 cached input, $30 output, and a request whose
 *  input passes 272k tokens at 2x input (cached input too) and 1.5x output, with no promotion
 *  (https://developers.openai.com/api/docs/models/gpt-5.6-sol, read 2026-12-03). The model gateway bills it at this
 *  price on both of its routes (OpenAI's and Azure AI Foundry's). A cache write is input, at the input price, as OpenAI
 *  bills it. pi-ai 1.12.0 still lists $4 / $20 / $0.40 on OpenAI's and Azure's providers, OpenAI's price cut, which ran at
 *  least to 2026-11-21 and is over (its OpenRouter entry has the current price, with a cache write at 1.25x input). */
export const GPT_5_6_SOL_PRICE = { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 5, tiers: [{ inputTokensAbove: 272_000, input: 10, output: 45, cacheRead: 1, cacheWrite: 10 }] };

/** Fireworks' price of Qwen4 Max, USD per million tokens: $1.50 input, $0.075 cached input, $4.50 output (pi-ai
 *  1.12.0's Fireworks entry). Fireworks charges no cache-write premium: a token written to the cache is billed as input,
 *  and a LiteLLM gateway prices it so. pi-ai lists the cache write at $0, but a gateway's Messages answer for this model
 *  counts the uncached prompt as cache-creation tokens, which at $0 a run's figure would leave out; at the input price
 *  the figure equals the gateway's own bill. */
const FIREWORKS_QWEN4_MAX_PRICE = { input: 1.5, output: 4.5, cacheRead: 0.075, cacheWrite: 1.5 };

/** Fireworks' price of DeepSeek V4.1 Flash 1214, USD per million tokens, serverless Standard tier: $0.15 input, $0.003
 *  cached input, $0.60 output (https://docs.fireworks.ai/serverless/pricing, read 2026-12-21). A cache write is input, at
 *  the input price, as for Qwen4 Max (FIREWORKS_QWEN4_MAX_PRICE); pi-ai lists it at $0. */
const FIREWORKS_DEEPSEEK_V4_1_FLASH_1214_PRICE = { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0.15 };
const FIREWORKS_DEEPSEEK_V4_1_FLASH_1214 = "accounts/fireworks/models/deepseek-v4p1-flash-1214";

/** Fireworks' serverless price of Muse Spark Open, USD per million tokens: $1.25 input, $0.15 cached input, $4.25 output
 *  (https://docs.fireworks.ai/serverless/pricing, read 2026-12-23). Fireworks charges no cache write, but its Messages
 *  route reports the uncached prompt as one, so a write is the input price, as for Qwen4 Max (FIREWORKS_QWEN4_MAX_PRICE):
 *  at pi-ai's $0 a run's uncached prompt would be booked at nothing. */
const FIREWORKS_MUSE_SPARK_OPEN_PRICE = { input: 1.25, output: 4.25, cacheRead: 0.15, cacheWrite: 1.25 };
const FIREWORKS_MUSE_SPARK_OPEN = "accounts/fireworks/models/muse-spark-open";

/** How a gateway model takes its tools, by its id on the gateway: particle-1 (any prefix) as text, every other natively.
 *  A native particle-1 call's field whose schema states no shape (an object with no properties, fal's run_model `input`)
 *  arrived empty in most calls; as text the call is the model's own words, which serve's DSML reader
 *  (runner/text-tools.ts) reads with nested JSON kept (text-tools-session.ts). */
export function gatewayToolsAs(id: string): ToolsAs {
  return id.split("/").pop()?.toLowerCase() === "particle-1" ? "text" : "native";
}

/** An earlier pi-ai's prices, USD per million tokens, of models 1.12.0 lists at another: a model gateway serves them, or
 *  they are GPT-5.6 Sol on Amazon Bedrock, so moving pi changes no price they are held or booked at
 *  (pi-1-11-prices.test.mjs). A row goes when its new price is taken on purpose. Cloudflare's GPT-5.5 row keeps a
 *  gateway's `gpt-5-5` unpriced: that spelling takes a price only when every provider's entry has the same one. */
const BEDROCK_SOL_PRICE = { input: 4.4, output: 22, cacheRead: 0.44, cacheWrite: 5.5, tiers: [{ inputTokensAbove: 272_000, input: 8.8, output: 33, cacheRead: 0.88, cacheWrite: 11 }] };
const CLAUDE_SONNET_4_5_PRICE = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, tiers: [{ inputTokensAbove: 200_000, input: 6, output: 22.5, cacheRead: 0.6, cacheWrite: 7.5 }] };
const EARLIER_PRICES: readonly { readonly provider: string; readonly id: string; readonly cost: Model<Api>["cost"] }[] = [
  { provider: "amazon-bedrock", id: "global.openai.gpt-5.6-sol", cost: { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5, tiers: [{ inputTokensAbove: 272_000, input: 8, output: 30, cacheRead: 0.8, cacheWrite: 10 }] } },
  { provider: "amazon-bedrock", id: "openai.gpt-5.6-sol", cost: BEDROCK_SOL_PRICE },
  { provider: "amazon-bedrock", id: "us.openai.gpt-5.6-sol", cost: BEDROCK_SOL_PRICE },
  { provider: "cloudflare-ai-gateway", id: "gpt-5.5", cost: { input: 5, output: 30, cacheRead: 0, cacheWrite: 0 } },
  { provider: "openrouter", id: "anthropic/claude-sonnet-4.5", cost: CLAUDE_SONNET_4_5_PRICE },
  { provider: "openrouter", id: "deepseek/deepseek-v4.1-flash", cost: { input: 0.051, output: 0.48, cacheRead: 0.018, cacheWrite: 0 } },
  { provider: "openrouter", id: "deepseek/deepseek-v4-pro", cost: { input: 0.888188, output: 1.5082, cacheRead: 0.2, cacheWrite: 0 } },
  { provider: "openrouter", id: "google/gemini-4-carbon", cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0.375 } },
  { provider: "openrouter", id: "google/gemini-4-hydrogen", cost: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0.083333 } },
  { provider: "openrouter", id: "google/gemini-4-neon", cost: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0.083333 } },
  { provider: "openrouter", id: "openai/gpt-5-mini", cost: { input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0 } },
  { provider: "openrouter", id: "thinkingmachines/inkling", cost: { input: 1, output: 4.05, cacheRead: 0.17, cacheWrite: 0 } },
  { provider: "openrouter", id: "z-ai/glm-5.1", cost: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 } },
  { provider: "vercel-ai-gateway", id: "moonshotai/kimi-k2.6", cost: { input: 0.95, output: 4, cacheRead: 0.16, cacheWrite: 0 } },
];

/** What serve sets over pi-ai's own catalog entries, by provider and id: a price (`cost`), and how the model takes its
 *  tools (`toolsAs`, absent: native). pi-ai 1.12.0 lists particle-ai/particle-1 at
 *  OpenRouter's current promotional price ($0.07 input, $0.03 cache read, $0.50 output). A run's cap holds each request
 *  at its worst case, priced from the catalog, before it is sent, and a hold must never price below what can be billed:
 *  the promotion can end before the catalog follows. So the hold takes Particle's list price. The booking does not: a
 *  request that answers is booked at what OpenRouter states it charged in the answer's usage (its usage accounting, the
 *  model proxy's usageCostOf), during the promotion its promotional price. Only an answer that states no cost is booked
 *  at this list price, as an estimate. */
export const PRICE_OVERRIDES: readonly { readonly provider: string; readonly id: string; readonly cost: Model<Api>["cost"]; readonly toolsAs?: ToolsAs; readonly maxTokens?: number; readonly contextWindow?: number }[] = [
  // Particle-1 takes its tools as text: Particle AI, its one provider on OpenRouter, caches no prefix of a request that
  // carries a tools parameter (measured 2026-11-11: such a request renders to a prompt whose token count varies by send,
  // and 0-30% of it is cached); with its tools as text, 76-92% of a review's input is read from the cache. OpenRouter has a separate
  // output limit from the direct Particle route.
  { provider: "openrouter", id: "particle-ai/particle-1", cost: { ...PARTICLE_1_PRICE }, toolsAs: "text", maxTokens: 131_072 },
  // Gemini 4 Argon: the promotional price that ended 2026-11-30 ($2 / $10) was half of what Google bills since; Google's
  // own providers and OpenRouter (which bills Google's price) take the current one, as pi-ai 1.12.0 lists it too.
  // On google-vertex each Gemini 4 model takes Vertex's non-global price, 10% over the list price pi-ai gives it.
  { provider: "google", id: "gemini-4-argon", cost: { ...GEMINI_4_ARGON_PRICE } },
  { provider: "google-vertex", id: "gemini-4-argon", cost: { ...GEMINI_4_ARGON_VERTEX_PRICE } },
  { provider: "openrouter", id: "google/gemini-4-argon", cost: { ...GEMINI_4_ARGON_PRICE } },
  { provider: "google-vertex", id: "gemini-4-neon", cost: { ...GEMINI_4_NEON_VERTEX_PRICE } },
  { provider: "google-vertex", id: "gemini-4-carbon", cost: { ...GEMINI_4_CARBON_VERTEX_PRICE } },
  { provider: "google-vertex", id: "gemini-4-hydrogen", cost: { ...GEMINI_4_HYDROGEN_VERTEX_PRICE } },
  // GPT-5.6 Sol: pi-ai lists OpenAI's ended price cut ($4 / $20) under OpenAI's and Azure's providers. OpenAI's own
  // provider, Azure's and OpenRouter's (each bills OpenAI's price) take the current one. A gateway id names no provider and is priced at the
  // highest entry listed (model.ts listedPrice), OpenAI's, so a run on the gateway is held and booked at its price.
  { provider: "openai", id: "gpt-5.6-sol", cost: GPT_5_6_SOL_PRICE },
  { provider: "azure", id: "gpt-5.6-sol", cost: GPT_5_6_SOL_PRICE },
  { provider: "openrouter", id: "openai/gpt-5.6-sol", cost: GPT_5_6_SOL_PRICE },
  ...["gemini-3.6-flash", "gemini-3.7-flash", "gemini-3.8-flash"].map((id) => ({ provider: "google-vertex", id, cost: GEMINI_FLASH_VERTEX_PRICE })),
  { provider: "openrouter", id: "google/gemini-3.6-flash", cost: GEMINI_FLASH_OPENROUTER_PRICE },
  { provider: "openrouter", id: "google/gemini-3.7-flash", cost: GEMINI_FLASH_OPENROUTER_PRICE },
  { provider: "openrouter", id: "google/gemini-3.8-flash", cost: GEMINI_3_8_FLASH_OPENROUTER_PRICE },
  // Qwen4 Max on Fireworks: see FIREWORKS_QWEN4_MAX_PRICE. Its window stays at the 262,144 tokens a run on it is
  // summarised within: pi-ai 1.12.0 and Fireworks' page (read 2026-12-26) say about a million, four times as much
  // conversation for each request to pay for, which is a decision of its own (model.ts RAISED_WINDOWS).
  { provider: "fireworks", id: "accounts/fireworks/models/qwen4-max", cost: FIREWORKS_QWEN4_MAX_PRICE, contextWindow: 262_144 },
  // Muse Spark Open on Fireworks: see FIREWORKS_MUSE_SPARK_OPEN_PRICE.
  { provider: "fireworks", id: FIREWORKS_MUSE_SPARK_OPEN, cost: FIREWORKS_MUSE_SPARK_OPEN_PRICE },
  // Muse Glimmer 1.5 on OpenRouter: pi-ai's price, with the most output every provider serving it there takes. pi-ai lists
  // 943,718, none of theirs (https://openrouter.ai/api/v1/models/meta/muse-glimmer-1.5/endpoints, read 2026-12-23).
  { provider: "openrouter", id: "meta/muse-glimmer-1.5", cost: { input: 0.3, output: 1.2, cacheRead: 0.04, cacheWrite: 0 }, maxTokens: 65_536 },
  // DeepSeek V4.1 Flash 1214 on Fireworks: see FIREWORKS_DEEPSEEK_V4_1_FLASH_1214_PRICE.
  { provider: "fireworks", id: FIREWORKS_DEEPSEEK_V4_1_FLASH_1214, cost: FIREWORKS_DEEPSEEK_V4_1_FLASH_1214_PRICE },
  ...EARLIER_PRICES,
];

/** Gateway ids priced as a provider's catalog entry that pi-ai lists under another id, by price only (model.ts
 *  catalogPrices): `id` is the bare id a gateway id names (`agent-model/fireworks/qwen4-max` is priced as `qwen4-max`
 *  under `fireworks`, catalogPrice), `of` the provider's own entry. Nothing else reads them: no request, picker or
 *  capability check finds a model under `id`. pi-ai lists Fireworks' models only as `accounts/fireworks/models/<id>`,
 *  so a gateway's Fireworks id without one of these is priced at the highest entry another provider lists under the
 *  bare id (model.ts listedPrice); for qwen4-max that is opencode-go's, with a $1.875 cache write. A Fireworks id the
 *  catalog lists under no other provider stays unpriced without one, as it is now. */
export const GATEWAY_PRICE_IDS: readonly { readonly provider: string; readonly id: string; readonly of: string }[] = [
  { provider: "fireworks", id: "qwen4-max", of: "accounts/fireworks/models/qwen4-max" },
  // Without a row, the highest entry another provider lists prices these two below Fireworks' own: half of it for DeepSeek
  // V4.1 Flash, whose other sellers halved their price in pi-ai 1.11.0.
  { provider: "fireworks", id: "deepseek-v4.1-flash", of: "accounts/fireworks/models/deepseek-v4p1-flash" },
  { provider: "fireworks", id: "inkling-2-small", of: "accounts/fireworks/models/inkling-2-small" },
  // DeepSeek V4.1 Flash 1214, under the id a gateway gives it.
  { provider: "fireworks", id: "deepseek-v4.1-flash-1214", of: FIREWORKS_DEEPSEEK_V4_1_FLASH_1214 },
  // The same model on Baseten ($0.25 input, $0.005 cached input, $1 output, https://www.baseten.co/pricing/, read
  // 2026-12-23), the dearest of the providers a gateway may serve the bare id from: an id that names no provider takes
  // the highest entry, so a hold on it covers whichever answers. An id that names Fireworks keeps Fireworks' price.
  { provider: "baseten", id: "deepseek-v4.1-flash-1214", of: "deepseek-ai/DeepSeek-V4.1-Flash-1214" },
  { provider: "fireworks", id: "muse-spark-open", of: FIREWORKS_MUSE_SPARK_OPEN },
];

/** Entries pi-ai 1.8.0 listed and no version since 1.11.0 does, for models a model gateway still serves: listed in the catalog a
 *  gateway id is read from (model.ts catalogPrices), so each keeps its price, output ceiling and thinking levels there,
 *  and a capped run on one is not refused for having no price. As with GATEWAY_PRICE_IDS, no request on a provider's own
 *  key and no picker finds a model here. */
export const GATEWAY_KEPT: readonly { readonly provider: string; readonly id: string; readonly cost: Model<Api>["cost"]; readonly thinkingLevelMap?: NonNullable<Model<Api>["thinkingLevelMap"]>; readonly contextWindow: number; readonly maxTokens: number }[] = [
  { provider: "cloudflare-ai-gateway", id: "o4-mini", cost: { input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite: 0 }, thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null }, contextWindow: 200_000, maxTokens: 100_000 },
  { provider: "meta", id: "muse-spark-1.3-contributor", cost: { input: 0.1, output: 0.2, cacheRead: 0.002, cacheWrite: 0 }, thinkingLevelMap: { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null }, contextWindow: 1_048_576, maxTokens: 131_072 },
  { provider: "opencode", id: "claude-sonnet-4-5", cost: CLAUDE_SONNET_4_5_PRICE, contextWindow: 200_000, maxTokens: 64_000 },
  { provider: "openai", id: "gpt-5-mini", cost: { input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0 }, thinkingLevelMap: { off: null }, contextWindow: 400_000, maxTokens: 128_000 },
  { provider: "zai", id: "glm-5.2", cost: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 }, thinkingLevelMap: { off: "none", minimal: null, low: null, medium: null, high: "high", xhigh: null, max: "max" }, contextWindow: 1_000_000, maxTokens: 131_072 },
];

/** The output a gateway model is asked for in place of what the catalog says of its id (model.ts gatewayOutputCeiling),
 *  where catalogOutput reads it wrong: no row under the id, or a row of a provider the gateway does not call. `id`
 *  matches a gateway id's last segment. A gateway can fail over between providers, so each figure is one all of them
 *  serve. The gateway alone reads it: a provider called directly keeps its own catalog entry.
 *
 *  Qwen3.8 27B: Groq serves at most 16,384 output tokens (https://console.groq.com/docs/model/qwen/qwen3.8-27b, read
 *  2026-12-21) and refuses a request that asks more; Cerebras serves 40,960.
 *
 *  Kimi K2.7 Code: the least entry under its bare id is a token plan's 16,384, that plan's own limit. Moonshot lists
 *  262,144 and Fireworks states no output limit below its context (https://fireworks.ai/models/fireworks/kimi-k2p7-code,
 *  read 2026-12-21), so it keeps 32,000.
 *
 *  Muse Spark Open and Muse Glimmer 1.5: no entry is under either bare id, so each would be cut at 32,000. Fireworks lists
 *  131,072 for Spark Open, and every provider serving Glimmer 1.5 on OpenRouter at least 65,536 (read 2026-12-23).
 *
 *  Gemini 4 Argon and Carbon: pi-ai 1.12.0 lists 65,536 where it listed 32,768. They keep the earlier figure: a higher
 *  one makes a cap hold more for each request, a change to take on purpose. */
export const GATEWAY_OUTPUTS: readonly { readonly id: RegExp; readonly maxTokens: number }[] = [
  { id: /^qwen-?3[.-]8-27b$/i, maxTokens: 16_384 },
  { id: /^kimi-k2[.p-]7-code$/i, maxTokens: 32_000 },
  { id: /^muse-spark-open$/i, maxTokens: 131_072 },
  { id: /^muse-glimmer-1[.-]5$/i, maxTokens: 65_536 },
  { id: /^gemini-4-(argon|carbon)$/i, maxTokens: 32_768 },
];

/** `list` with each overridden model's price in place of the catalog's, whole: a field of the catalog's cost the override
 *  does not name (its price `tiers`, which pi-ai's calculateCost prices a request at once its input passes one) never
 *  survives, so a later catalog's promotional tier cannot price a hold below the list price. An override's `toolsAs` and
 *  `maxTokens` (the model's own output ceiling, where the catalog's is a default) ride on the entry beside it, as its
 *  `contextWindow` does. */
const priced = <M extends { id: string }>(list: readonly M[], overrides: typeof PRICE_OVERRIDES): readonly M[] =>
  list.map((model) => {
    const override = overrides.find((entry) => entry.id === model.id);
    return override ? { ...model, cost: { ...override.cost }, ...(override.toolsAs ? { toolsAs: override.toolsAs } : {}), ...(override.maxTokens ? { maxTokens: override.maxTokens } : {}), ...(override.contextWindow ? { contextWindow: override.contextWindow } : {}) } : model;
  });

const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const;

/** GPT-6.3 Sol, USD per million tokens, with the higher price of a request whose input passes 272k tokens. OpenAI has
 *  published no price for it: it is GPT-6.2 Sol's list price (pi-ai's openai entry). */
// TODO(model-watch): placeholder = gpt-6.2-sol rates; replace with the vendor's published list at launch
const GPT_6_3_SOL_PRICE = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, tiers: [{ inputTokensAbove: 272_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }] };

/** Models serve lists that pi-ai's catalog does not, each a copy of `like` (a catalog entry on the same provider and wire:
 *  its api, base URL, compat, reasoning settings and thinking levels) under its own id, name, input, context window,
 *  output ceiling and price, taking its tools natively (the `like` entry's `toolsAs` is not copied).
 *
 *  OpenRouter's free variants of models that take tools, at $0: context and output ceiling are OpenRouter's (GET
 *  https://openrouter.ai/api/v1/models, read 2026-11-15: context_length and top_provider.max_completion_tokens; pricing
 *  "0" prompt and completion). Each one answered a request that defined a tool with a call to that tool, through
 *  OpenRouter, on 2026-11-15, billed $0. `mustReason` is that list's `reasoning.mandatory` (read 2026-11-16): a model that
 *  must reason has thinking off mapped to no effort (thinkingLevelMap `off: null`, as pi-ai's catalog maps Claude Sonnet
 *  5.5's), so pi-ai never sends it `reasoning: {effort: "none"}`, which OpenRouter refuses with "Reasoning is mandatory
 *  for this endpoint and cannot be disabled", and the model reasons at its default. A model that lists `reasoning` among
 *  its supported parameters need not reason (Ling 3.2 Flash): only `mandatory` says so.
 *
 *  GPT-6.3 Sol, on OpenAI's provider and OpenRouter's, so the model gateway serves it with a price in place, and a capped
 *  run on it is not refused for having none. Its rows are `unreleased` (priced, never offered): OpenAI has not launched
 *  it. Its window and output ceiling are GPT-6.2 Sol's until OpenAI publishes its own.
 *
 *  Gemini Helium on google-vertex, which pi-ai 1.12.0 lists on Google's own provider and OpenRouter's alone: a copy of
 *  Gemini 4 Hydrogen there (its wire and thinking levels), at Google's limits and Vertex's non-global price. A gateway id
 *  names no provider, so it takes the higher of the prices listed (model.ts listedPrice), what a gateway calling Vertex
 *  off `global` is billed.
 *
 *  Every other model this list held is in pi-ai's catalog, whose own entry stands for each. */
export const ADDED_MODELS: readonly { readonly provider: string; readonly id: string; readonly like: string; readonly name: string; readonly input: readonly ("text" | "image")[]; readonly contextWindow: number; readonly maxTokens: number; readonly cost: Model<Api>["cost"]; readonly mustReason: boolean; readonly unreleased?: true }[] = [
  { provider: "openrouter", id: "inclusionai/ling-3.2-flash:free", like: "inclusionai/ling-3.1-flash", name: "inclusionAI: Ling 3.2 Flash (free)", input: ["text"], contextWindow: 1_048_576, maxTokens: 262_144, cost: ZERO, mustReason: false },
  // GPT-6.3 Sol: a copy of GPT-6.2 Sol on the same provider (wire, thinking levels, input kinds, window, output ceiling).
  // `unreleased` rows are priced and never offered.
  // TODO(model-watch): Sol's window, output ceiling and price are GPT-6.2 Sol's; replace with the vendor's published figures at its launch.
  { provider: "openai", id: "gpt-6.3-sol", like: "gpt-6.2-sol", name: "GPT-6.3 Sol", input: ["text", "image"], contextWindow: 272_000, maxTokens: 128_000, cost: GPT_6_3_SOL_PRICE, mustReason: false, unreleased: true },
  { provider: "openrouter", id: "openai/gpt-6.3-sol", like: "openai/gpt-6.2-sol", name: "OpenAI: GPT-6.3 Sol", input: ["text", "image"], contextWindow: 1_050_000, maxTokens: 128_000, cost: GPT_6_3_SOL_PRICE, mustReason: false, unreleased: true },
  // Gemini Helium on Vertex: `unreleased`, as UNRELEASED says of its other providers.
  { provider: "google-vertex", id: "gemini-helium", like: "gemini-4-hydrogen", name: "Gemini Helium", input: ["text", "image"], contextWindow: 1_048_576, maxTokens: 65_536, cost: GEMINI_HELIUM_VERTEX_PRICE, mustReason: false, unreleased: true },
];

/** Models pi-ai's catalog lists that are offered in no Model picker, by provider and id: Gemini Helium, until a run on
 *  each harness has proved its route. */
const UNRELEASED: readonly { readonly provider: string; readonly id: string }[] = [
  { provider: "google", id: "gemini-helium" },
  { provider: "openrouter", id: "google/gemini-helium" },
];

/** Whether `provider`'s model `id` is in UNRELEASED or an ADDED_MODELS row marked `unreleased`: in the catalog, so a run
 *  that names it (bare on the model gateway, or on its provider's key) is held and booked at a price from its first
 *  request, but never offered in the Model picker (model-form.ts pickableOf). Its provider does not serve it yet, or its
 *  route is not yet proved: the mark comes off when it is offered. */
export const isUnreleased = (provider: string, id: string): boolean =>
  [...UNRELEASED, ...ADDED_MODELS.filter((row) => row.unreleased)].some((row) => row.provider === provider && row.id === id);

/** `list` with ADDED_MODELS appended, each built on its `like` entry in `list` (one whose `like` the list lacks is left
 *  out) and never twice: once pi-ai lists an id itself, its own entry stands. */
const added = <M extends { id: string }>(list: readonly M[], adds: typeof ADDED_MODELS): readonly M[] => [
  ...list,
  ...adds.flatMap(({ id, like, name, input, contextWindow, maxTokens, cost, mustReason }) => {
    const base = list.find((model) => model.id === like);
    if (!base || list.some((model) => model.id === id)) return [];
    const { toolsAs: _base, ...rest } = base as M & { toolsAs?: ToolsAs; thinkingLevelMap?: Record<string, string | null> | null };
    const levels = (rest as { thinkingLevelMap?: Record<string, string | null> | null }).thinkingLevelMap;
    return [{ ...rest, id, name, input: [...input], contextWindow, maxTokens, cost: { ...cost }, ...(mustReason ? { reasoning: true, thinkingLevelMap: { ...levels, off: null } } : {}) } as unknown as M];
  }),
];

/** Whether `provider`/`id` is one of OpenRouter's routers, each of which picks a model per request (the kernel cap's
 *  ROUTERS, the one list). OpenRouter lists the price of `auto`, `openrouter/auto*`, `openrouter/fusion`,
 *  `openrouter/pareto-code` and `typesafe/jev-router` as -1, the routed model's (read 2026-11-15), which pi-ai's catalog
 *  writes as 0; `openrouter/free` routes to a different free model per request. Their zeros say no model's price, so
 *  none of them is free: a model serve has no price for, which a cap cannot be kept on and which is never booked at its
 *  catalog's $0 (model.ts runModels' `unpriced`). */
export const isRouter = (provider: string, id: string): boolean => provider === "openrouter" && ROUTERS.has(id);

/** True when freeModel prices the catalog entry at $0, tiers included. An entry with no price is not free. */
export function isFree(model: { id: string; api?: string; cost?: ModelPrice | null }): boolean {
  return freeModel({ id: model.id, api: model.api ?? "", price: model.cost ?? null, outputCeiling: null });
}

/** `list` with each VERTEX_GEMINI_WRITES row's write rate on its model's cost, from VERTEX_GEMINI_WRITES_FROM (`at`). */
const written = <M extends { id: string }>(list: readonly M[], writes: typeof VERTEX_GEMINI_WRITES, at: number): readonly M[] =>
  at >= VERTEX_GEMINI_WRITES_FROM
    ? list.map((model) => {
        const write = writes.find((entry) => entry.id === model.id);
        const cost = (model as { cost?: Model<Api>["cost"] }).cost;
        return write && cost ? { ...model, cost: { ...cost, cacheWrite: write.cacheWrite } } : model;
      })
    : list;

/** `models` with serve's direct Particle provider registered, PRICE_OVERRIDES on the built-in providers' entries,
 *  ADDED_MODELS beside them, and VERTEX_GEMINI_WRITES from its date (`at`, now). Requests, prices and capability
 *  reads use this same catalog, built per run, so a run started from the date holds at Vertex's write rate. */
export function withLocalModels<M extends MutableModels>(models: M, at: number = Date.now()): M {
  models.setProvider(particleProvider());
  for (const providerId of new Set([...PRICE_OVERRIDES, ...ADDED_MODELS, ...VERTEX_GEMINI_WRITES].map((entry) => entry.provider))) {
    const own = models.getProvider(providerId);
    if (!own) continue;
    const overrides = PRICE_OVERRIDES.filter((entry) => entry.provider === providerId);
    const adds = ADDED_MODELS.filter((entry) => entry.provider === providerId);
    const writes = VERTEX_GEMINI_WRITES.filter((entry) => entry.provider === providerId);
    const local = <L extends { id: string }>(list: readonly L[]) => written(added(priced(list, overrides), adds), writes, at);
    const listed: Provider = Object.assign(Object.create(own) as Provider, {
      getModels: () => local(own.getModels()),
      ...(own.getAllModels ? { getAllModels: () => local(own.getAllModels!()) } : {}),
    });
    models.setProvider(listed);
  }
  return models;
}
