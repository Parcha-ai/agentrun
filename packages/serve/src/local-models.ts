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
 *  10% high, never low. Argon and Carbon cost this from 2026-12-01; before, both were at a promotional $2 / $10. pi-ai 1.8.0
 *  lists the list price under every provider, google-vertex's included, so Vertex's non-global price is set over it
 *  (PRICE_OVERRIDES). */
const GEMINI_4_NEON_VERTEX_PRICE = { input: 3.3, output: 16.5, cacheRead: 0.165, cacheWrite: 0 };
const GEMINI_4_ARGON_PRICE = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 };
const GEMINI_4_ARGON_VERTEX_PRICE = { input: 4.4, output: 22, cacheRead: 0.22, cacheWrite: 0 };
const GEMINI_4_CARBON_VERTEX_PRICE = { ...GEMINI_4_ARGON_VERTEX_PRICE };
const GEMINI_4_HYDROGEN_VERTEX_PRICE = { input: 1.65, output: 8.25, cacheRead: 0.0825, cacheWrite: 0 };

/** Google's prices of Gemini Helium (released 2026-12-18, Gemini 4 Hydrogen's successor), USD per million tokens,
 *  Standard tier: Hydrogen's exactly. $1.50 input, $7.50 output (thinking included), $0.075 cache reads, implicit
 *  caching only (https://ai.google.dev/gemini-api/docs/pricing, section gemini-helium, read 2026-12-18); on Vertex's
 *  non-global endpoints 10% over it (https://cloud.google.com/gemini-enterprise-agent-platform/generative-ai/pricing,
 *  read 2026-12-18). Vertex lists a cache write from 2027-01-12 (VERTEX_GEMINI_WRITES). A 1M-token context and 64K
 *  tokens of output, as Google and OpenRouter list them. */
const GEMINI_HELIUM_PRICE = { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 };
const GEMINI_HELIUM_VERTEX_PRICE = { input: 1.65, output: 8.25, cacheRead: 0.0825, cacheWrite: 0 };
const GEMINI_HELIUM_CONTEXT = 1_048_576;
const GEMINI_HELIUM_OUTPUT = 65_536;

/** Anthropic's prices of Claude Opus 5.6 and Claude Sonnet 5.6 (released 2026-12-21), USD per million tokens: input,
 *  output, cache reads and 5-minute cache writes (https://platform.claude.com/docs/en/about-claude/pricing and each
 *  model's page, read 2026-12-21). Opus 5.6 is Opus 5.5's price: $4, $20, $0.20, $5. Sonnet 5.6 is $2, $10, $2.50 a
 *  write, and $0.10 a cache read (0.05x input). Both have a 1M-token context and 128K tokens of output. */
const CLAUDE_OPUS_5_6_PRICE = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };
const CLAUDE_SONNET_5_6_PRICE = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 };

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
 *  bills it. pi-ai 1.8.0 still lists $4 / $20 / $0.40 on OpenAI's and Azure's providers, OpenAI's price cut, which ran at
 *  least to 2026-11-21 and is over (its OpenRouter entry has the current price, with a cache write at 1.25x input). */
export const GPT_5_6_SOL_PRICE = { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 5, tiers: [{ inputTokensAbove: 272_000, input: 10, output: 45, cacheRead: 1, cacheWrite: 10 }] };

/** Fireworks' price of Qwen4 Max, USD per million tokens: $1.50 input, $0.075 cached input, $4.50 output (pi-ai
 *  1.8.0's Fireworks entry). Fireworks charges no cache-write premium: a token written to the cache is billed as input,
 *  and a LiteLLM gateway prices it so. pi-ai lists the cache write at $0, but a gateway's Messages answer for this model
 *  counts the uncached prompt as cache-creation tokens, which at $0 a run's figure would leave out; at the input price
 *  the figure equals the gateway's own bill. */
const FIREWORKS_QWEN4_MAX_PRICE = { input: 1.5, output: 4.5, cacheRead: 0.075, cacheWrite: 1.5 };

/** Fireworks' price of DeepSeek V4.1 Flash 1214, USD per million tokens, serverless Standard tier: $0.15 input, $0.003
 *  cached input, $0.60 output (https://docs.fireworks.ai/serverless/pricing, read 2026-12-21). A cache write is input, at
 *  the input price, as for Qwen4 Max (FIREWORKS_QWEN4_MAX_PRICE). */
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

/** What serve sets over pi-ai's own catalog entries, by provider and id: a price (`cost`), and how the model takes its
 *  tools (`toolsAs`, absent: native). pi-ai 1.8.0 lists particle-ai/particle-1 at
 *  OpenRouter's current promotional price ($0.07 input, $0.03 cache read, $0.50 output). A run's cap holds each request
 *  at its worst case, priced from the catalog, before it is sent, and a hold must never price below what can be billed:
 *  the promotion can end before the catalog follows. So the hold takes Particle's list price. The booking does not: a
 *  request that answers is booked at what OpenRouter states it charged in the answer's usage (its usage accounting, the
 *  model proxy's usageCostOf), during the promotion its promotional price. Only an answer that states no cost is booked
 *  at this list price, as an estimate. */
export const PRICE_OVERRIDES: readonly { readonly provider: string; readonly id: string; readonly cost: Model<Api>["cost"]; readonly toolsAs?: ToolsAs; readonly maxTokens?: number }[] = [
  // Particle-1 takes its tools as text: Particle AI, its one provider on OpenRouter, caches no prefix of a request that
  // carries a tools parameter (measured 2026-11-11: such a request renders to a prompt whose token count varies by send,
  // and 0-30% of it is cached); with its tools as text, 76-92% of a review's input is read from the cache. OpenRouter has a separate
  // output limit from the direct Particle route.
  { provider: "openrouter", id: "particle-ai/particle-1", cost: { ...PARTICLE_1_PRICE }, toolsAs: "text", maxTokens: 131_072 },
  // Gemini 4 Argon: the promotional price that ended 2026-11-30 ($2 / $10) was half of what Google bills since; Google's
  // own providers and OpenRouter (which bills Google's price) take the current one, as pi-ai 1.8.0 lists it too (on
  // OpenRouter with a cache write Google does not bill). On google-vertex each Gemini 4 model takes Vertex's non-global
  // price, 10% over the list price pi-ai gives it.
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
  // Qwen4 Max on Fireworks: see FIREWORKS_QWEN4_MAX_PRICE.
  { provider: "fireworks", id: "accounts/fireworks/models/qwen4-max", cost: FIREWORKS_QWEN4_MAX_PRICE },
  // Muse Spark Open on Fireworks: see FIREWORKS_MUSE_SPARK_OPEN_PRICE.
  { provider: "fireworks", id: FIREWORKS_MUSE_SPARK_OPEN, cost: FIREWORKS_MUSE_SPARK_OPEN_PRICE },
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
  // DeepSeek V4.1 Flash 1214: serve's own row (ADDED_MODELS), under the id a gateway gives it.
  { provider: "fireworks", id: "deepseek-v4.1-flash-1214", of: FIREWORKS_DEEPSEEK_V4_1_FLASH_1214 },
  { provider: "fireworks", id: "muse-spark-open", of: FIREWORKS_MUSE_SPARK_OPEN },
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
 *  read 2026-12-21), so it keeps 32,000. */
export const GATEWAY_OUTPUTS: readonly { readonly id: RegExp; readonly maxTokens: number }[] = [
  { id: /^qwen-?3[.-]8-27b$/i, maxTokens: 16_384 },
  { id: /^kimi-k2[.p-]7-code$/i, maxTokens: 32_000 },
];

/** `list` with each overridden model's price in place of the catalog's, whole: a field of the catalog's cost the override
 *  does not name (its price `tiers`, which pi-ai's calculateCost prices a request at once its input passes one) never
 *  survives, so a later catalog's promotional tier cannot price a hold below the list price. An override's `toolsAs` and
 *  `maxTokens` (the model's own output ceiling, where the catalog's is a default) ride on the entry beside it. */
const priced = <M extends { id: string }>(list: readonly M[], overrides: typeof PRICE_OVERRIDES): readonly M[] =>
  list.map((model) => {
    const override = overrides.find((entry) => entry.id === model.id);
    return override ? { ...model, cost: { ...override.cost }, ...(override.toolsAs ? { toolsAs: override.toolsAs } : {}), ...(override.maxTokens ? { maxTokens: override.maxTokens } : {}) } : model;
  });

/** The models of pi-ai's catalog that must reason, by provider and id: OpenRouter's `reasoning.mandatory` (GET
 *  https://openrouter.ai/api/v1/models, read 2026-11-16), where pi-ai's entry still maps thinking off to an effort.
 *  pi-ai 1.8.0 maps ERNIE 5.5 Flash Preview (free)'s off to "none", which OpenRouter refuses with "Reasoning is
 *  mandatory for this endpoint and cannot be disabled" on every request; serve maps it to null (mustReasoned), as
 *  ADDED_MODELS' `mustReason` does. */
export const MUST_REASON: readonly { readonly provider: string; readonly id: string }[] = [
  { provider: "openrouter", id: "baidu/ernie-5.5-flash-preview:free" },
];

/** `list` with each model `ids` names reasoning, its thinking off mapped to no effort (thinkingLevelMap `off: null`, as
 *  pi-ai's catalog maps Claude Sonnet 5.5's): pi-ai then never sends it `reasoning: {effort: "none"}`, and the model
 *  reasons at its default. */
const mustReasoned = <M extends { id: string }>(list: readonly M[], ids: readonly string[]): readonly M[] =>
  list.map((model) => {
    if (!ids.includes(model.id)) return model;
    const levels = (model as { thinkingLevelMap?: Record<string, string | null> | null }).thinkingLevelMap;
    return { ...model, reasoning: true, thinkingLevelMap: { ...levels, off: null } };
  });

const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const;

/** GPT-6.3 Sol and Astra, USD per million tokens, with the higher price of a request whose input passes 272k tokens.
 *  Astra's is OpenAI's published list (Standard, 30-minute cache write), the same as GPT-6.2 Astra's. OpenAI has published
 *  no price for Sol: it is GPT-6.2 Sol's list price (pi-ai 1.8.0's openai entry). */
// TODO(model-watch): placeholder = gpt-6.2-sol rates; replace with the vendor's published list at launch
const GPT_6_3_SOL_PRICE = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, tiers: [{ inputTokensAbove: 272_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }] };
const GPT_6_3_ASTRA_PRICE = { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10, tiers: [{ inputTokensAbove: 272_000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }] };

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
 *  Meta's Muse Ember 1.1, on Meta's own provider like 1.0: Meta's price, $0.07 input, $0.002 cached input, $0.35 output
 *  a million tokens over its whole 1M context, with no long-context tier and no cache-write charge
 *  (https://dev.meta.ai/products/meta-model-api/, read 2026-12-08). Its `cost` replaces 1.0's whole, so 1.0's tier above
 *  200K is not carried over. Meta states no output ceiling for 1.1, so it takes 1.0's (524,288). A bare `muse-ember-1.1`
 *  on the model gateway is priced at this row, the one entry the catalog lists under that id (model.ts catalogPrice).
 *
 *  GPT-6.3 Sol and Astra, on OpenAI's provider and OpenRouter's, so the model gateway serves either with a price in place,
 *  and a capped run on one is not refused for having none. Sol's rows are `unreleased` (priced, never offered): OpenAI has
 *  not launched it. Astra's price is OpenAI's published list, which OpenRouter lists too; its window and output ceiling
 *  are GPT-6.2 Astra's, as OpenAI states the same ones for both (1.05M, priced higher above 272k input tokens; 128k out).
 *  Sol's are GPT-6.2 Sol's until OpenAI publishes its own.
 *
 *  Gemini Helium on Google's providers (google, google-vertex) and OpenRouter's, which pi-ai 1.8.0 does not list: the
 *  model gateway serves it, so without a price a capped run on it is refused at launch. Each is a copy of Gemini 4
 *  Hydrogen on the same provider (its wire and thinking levels), at Google's limits and price (GEMINI_HELIUM_PRICE): the
 *  list price on google and OpenRouter, Vertex's non-global price on google-vertex. A gateway id names no provider, so
 *  it takes the higher of the two (model.ts listedPrice), what a gateway calling Vertex off `global` is billed. Its rows
 *  are `unreleased` until a run on each harness has proved its route: priced, and offered in no Model picker.
 *
 *  Claude Opus 5.6 and Claude Sonnet 5.6 on Anthropic's provider, which pi-ai 1.8.0 does not list: the model gateway
 *  serves them, so without a price a capped run on one is refused at launch. Each is a copy of its 5.5 sibling (wire,
 *  adaptive thinking, thinking levels) at Anthropic's price and limits (CLAUDE_OPUS_5_6_PRICE), on Anthropic's provider
 *  and on OpenRouter's (`anthropic/claude-opus-5.6`, a copy of its 5.5 entry there). OpenRouter lists
 *  both at Anthropic's price (openrouter.ai/api/v1/models, read 2026-12-21). Both are offered in the Model picker (model-form.ts FEATURED), as 5.5 is.
 *
 *  DeepSeek V4.1 Flash 1214 on Fireworks' provider, which pi-ai 1.8.0 does not list: a copy of the 1017 release's entry at
 *  its own price (FIREWORKS_DEEPSEEK_V4_1_FLASH_1214_PRICE), so a capped run on a gateway's
 *  `fireworks/deepseek-v4.1-flash-1214` is not refused for having none. `unreleased`, as every row for a model not offered.
 *
 *  Muse Glimmer 1.5 on OpenRouter's provider, which pi-ai 1.8.0 does not list: a copy of Muse Glimmer 30B's entry there at
 *  its own price, $0.30 input, $0.04 cached input, $1.20 output, which every provider serving it bills
 *  (https://openrouter.ai/api/v1/models/meta/muse-glimmer-1.5/endpoints, read 2026-12-23). A 1M-token context; the output
 *  ceiling is the least any of those providers serves (65,536). It must reason, as OpenRouter lists it. A gateway's bare
 *  `muse-glimmer-1.5` is priced at this row, the one entry the catalog lists for it (model.ts vendorPrice).
 *
 *  pi-ai 1.8.0 lists every other model this list held (GPT-6.2 Sol and Astra, Gemini 4 Neon, Carbon and Hydrogen, ERNIE
 *  5.5 Flash Preview free): its own entry stands for each, and Vertex's Gemini 4 price is set in PRICE_OVERRIDES. */
export const ADDED_MODELS: readonly { readonly provider: string; readonly id: string; readonly like: string; readonly name: string; readonly input: readonly ("text" | "image")[]; readonly contextWindow: number; readonly maxTokens: number; readonly cost: Model<Api>["cost"]; readonly mustReason: boolean; readonly unreleased?: true }[] = [
  { provider: "openrouter", id: "inclusionai/ling-3.2-flash:free", like: "inclusionai/ling-3.1-flash", name: "inclusionAI: Ling 3.2 Flash (free)", input: ["text"], contextWindow: 1_048_576, maxTokens: 262_144, cost: ZERO, mustReason: false },
  { provider: "meta", id: "muse-ember-1.1", like: "muse-ember-1.0", name: "Muse Ember 1.1", input: ["text", "image"], contextWindow: 1_048_576, maxTokens: 524_288, cost: { input: 0.07, output: 0.35, cacheRead: 0.002, cacheWrite: 0 }, mustReason: false },
  // GPT-6.3 Sol and Astra: each a copy of its GPT-6.2 sibling on the same provider (wire, thinking levels, input kinds,
  // window, output ceiling). `unreleased` rows are priced and never offered.
  // TODO(model-watch): Sol's window, output ceiling and price are GPT-6.2 Sol's; replace with the vendor's published figures at its launch.
  { provider: "openai", id: "gpt-6.3-sol", like: "gpt-6.2-sol", name: "GPT-6.3 Sol", input: ["text", "image"], contextWindow: 272_000, maxTokens: 128_000, cost: GPT_6_3_SOL_PRICE, mustReason: false, unreleased: true },
  { provider: "openai", id: "gpt-6.3-astra", like: "gpt-6.2-astra", name: "GPT-6.3 Astra", input: ["text", "image"], contextWindow: 272_000, maxTokens: 128_000, cost: GPT_6_3_ASTRA_PRICE, mustReason: false },
  { provider: "openrouter", id: "openai/gpt-6.3-sol", like: "openai/gpt-6.2-sol", name: "OpenAI: GPT-6.3 Sol", input: ["text", "image"], contextWindow: 1_050_000, maxTokens: 128_000, cost: GPT_6_3_SOL_PRICE, mustReason: false, unreleased: true },
  { provider: "openrouter", id: "openai/gpt-6.3-astra", like: "openai/gpt-6.2-astra", name: "OpenAI: GPT-6.3 Astra", input: ["text", "image"], contextWindow: 1_050_000, maxTokens: 128_000, cost: GPT_6_3_ASTRA_PRICE, mustReason: false },
  // Gemini Helium: a copy of Gemini 4 Hydrogen on the same provider, `unreleased` (priced, never offered) until its
  // route is proved. See GEMINI_HELIUM_PRICE.
  { provider: "google", id: "gemini-helium", like: "gemini-4-hydrogen", name: "Gemini Helium", input: ["text", "image"], contextWindow: GEMINI_HELIUM_CONTEXT, maxTokens: GEMINI_HELIUM_OUTPUT, cost: GEMINI_HELIUM_PRICE, mustReason: false, unreleased: true },
  { provider: "google-vertex", id: "gemini-helium", like: "gemini-4-hydrogen", name: "Gemini Helium", input: ["text", "image"], contextWindow: GEMINI_HELIUM_CONTEXT, maxTokens: GEMINI_HELIUM_OUTPUT, cost: GEMINI_HELIUM_VERTEX_PRICE, mustReason: false, unreleased: true },
  { provider: "openrouter", id: "google/gemini-helium", like: "google/gemini-4-hydrogen", name: "Google: Gemini Helium", input: ["text", "image"], contextWindow: GEMINI_HELIUM_CONTEXT, maxTokens: GEMINI_HELIUM_OUTPUT, cost: GEMINI_HELIUM_PRICE, mustReason: false, unreleased: true },
  // Claude Opus 5.6 and Sonnet 5.6: each a copy of its 5.5 sibling on Anthropic's provider. See CLAUDE_OPUS_5_6_PRICE.
  { provider: "anthropic", id: "claude-opus-5-6", like: "claude-opus-5-5", name: "Claude Opus 5.6", input: ["text", "image"], contextWindow: 1_000_000, maxTokens: 128_000, cost: CLAUDE_OPUS_5_6_PRICE, mustReason: false },
  { provider: "anthropic", id: "claude-sonnet-5-6", like: "claude-sonnet-5-5", name: "Claude Sonnet 5.6", input: ["text", "image"], contextWindow: 1_000_000, maxTokens: 128_000, cost: CLAUDE_SONNET_5_6_PRICE, mustReason: false },
  { provider: "openrouter", id: "anthropic/claude-opus-5.6", like: "anthropic/claude-opus-5.5", name: "Anthropic: Claude Opus 5.6", input: ["text", "image"], contextWindow: 1_000_000, maxTokens: 128_000, cost: CLAUDE_OPUS_5_6_PRICE, mustReason: false },
  { provider: "openrouter", id: "anthropic/claude-sonnet-5.6", like: "anthropic/claude-sonnet-5.5", name: "Anthropic: Claude Sonnet 5.6", input: ["text", "image"], contextWindow: 1_000_000, maxTokens: 128_000, cost: CLAUDE_SONNET_5_6_PRICE, mustReason: false },
  { provider: "fireworks", id: FIREWORKS_DEEPSEEK_V4_1_FLASH_1214, like: "accounts/fireworks/models/deepseek-v4p1-flash-1017", name: "DeepSeek V4.1 Flash 1214", input: ["text", "image"], contextWindow: 1_048_576, maxTokens: 384_000, cost: FIREWORKS_DEEPSEEK_V4_1_FLASH_1214_PRICE, mustReason: false, unreleased: true },
  { provider: "openrouter", id: "meta/muse-glimmer-1.5", like: "meta/muse-glimmer-30b", name: "Meta: Muse Glimmer 1.5", input: ["text", "image"], contextWindow: 1_048_576, maxTokens: 65_536, cost: { input: 0.3, output: 1.2, cacheRead: 0.04, cacheWrite: 0 }, mustReason: true },
];

/** Whether `provider`'s model `id` is an ADDED_MODELS row marked `unreleased`: in the catalog, so a run that names it (bare
 *  on the model gateway, or on its provider's key) is held and booked at a price from its first request, but never
 *  offered in the Model picker (model-form.ts pickableOf). Its provider does not serve it yet, or its route is not yet
 *  proved: the mark comes off when it is offered. */
export const isUnreleased = (provider: string, id: string): boolean => ADDED_MODELS.some((row) => row.unreleased && row.provider === provider && row.id === id);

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

/** `models` with serve's direct Particle provider registered, PRICE_OVERRIDES and MUST_REASON on the built-in providers'
 *  entries, ADDED_MODELS beside them, and VERTEX_GEMINI_WRITES from its date (`at`, now). Requests, prices and capability
 *  reads use this same catalog, built per run, so a run started from the date holds at Vertex's write rate. */
export function withLocalModels<M extends MutableModels>(models: M, at: number = Date.now()): M {
  models.setProvider(particleProvider());
  for (const providerId of new Set([...PRICE_OVERRIDES, ...ADDED_MODELS, ...MUST_REASON, ...VERTEX_GEMINI_WRITES].map((entry) => entry.provider))) {
    const own = models.getProvider(providerId);
    if (!own) continue;
    const overrides = PRICE_OVERRIDES.filter((entry) => entry.provider === providerId);
    const adds = ADDED_MODELS.filter((entry) => entry.provider === providerId);
    const reasons = MUST_REASON.filter((entry) => entry.provider === providerId).map((entry) => entry.id);
    const writes = VERTEX_GEMINI_WRITES.filter((entry) => entry.provider === providerId);
    const local = <L extends { id: string }>(list: readonly L[]) => written(added(mustReasoned(priced(list, overrides), reasons), adds), writes, at);
    const listed: Provider = Object.assign(Object.create(own) as Provider, {
      getModels: () => local(own.getModels()),
      ...(own.getAllModels ? { getAllModels: () => local(own.getAllModels!()) } : {}),
    });
    models.setProvider(listed);
  }
  return models;
}
