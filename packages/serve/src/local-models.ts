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
 *  10% high, never low. Argon and Carbon cost this from 2026-12-01; before, both were at a promotional $2 / $10, the
 *  price pi-ai 1.5.2 still lists for Argon. */
const GEMINI_4_NEON_PRICE = { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 };
const GEMINI_4_NEON_VERTEX_PRICE = { input: 3.3, output: 16.5, cacheRead: 0.165, cacheWrite: 0 };
const GEMINI_4_ARGON_PRICE = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 };
const GEMINI_4_ARGON_VERTEX_PRICE = { input: 4.4, output: 22, cacheRead: 0.22, cacheWrite: 0 };
const GEMINI_4_CARBON_PRICE = { ...GEMINI_4_ARGON_PRICE };
const GEMINI_4_CARBON_VERTEX_PRICE = { ...GEMINI_4_ARGON_VERTEX_PRICE };
const GEMINI_4_HYDROGEN_PRICE = { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 };
const GEMINI_4_HYDROGEN_VERTEX_PRICE = { input: 1.65, output: 8.25, cacheRead: 0.0825, cacheWrite: 0 };
/** Google's limits for every Gemini 4 model (https://aistudio.google.com/docs/models, read 2026-12-02): a 1M-token
 *  context and 64K tokens of output. */
const GEMINI_4_CONTEXT = 1_048_576;
const GEMINI_4_OUTPUT = 65_536;

/** OpenAI's price of GPT-5.6 Sol, USD per million tokens: $5 input, $0.50 cached input, $30 output, and a request whose
 *  input passes 272k tokens at 2x input (cached input too) and 1.5x output, with no promotion
 *  (https://developers.openai.com/api/docs/models/gpt-5.6-sol, read 2026-12-03). The model gateway bills it at this
 *  price on both of its routes (OpenAI's and Azure AI Foundry's). A cache write is input, at the input price, as OpenAI
 *  bills it. pi-ai 1.5.2 and 1.7.0 still list $4 / $20 / $0.40, OpenAI's price cut, which ran at least to 2026-11-21 and
 *  is over. */
export const GPT_5_6_SOL_PRICE = { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 5, tiers: [{ inputTokensAbove: 272_000, input: 10, output: 45, cacheRead: 1, cacheWrite: 10 }] };

/** What serve sets over pi-ai's own catalog entries, by provider and id: a price (`cost`), and how the model takes its
 *  tools (`toolsAs`, absent: native). pi-ai 1.5.0 lists particle-ai/particle-1 at
 *  OpenRouter's current promotional price ($0.05 input, $0.003 cache read, $0.50 output). A run's cap holds each request
 *  at its worst case, priced from the catalog, before it is sent, and a hold must never price below what can be billed:
 *  the promotion can end before the catalog follows. So the hold takes Particle's list price, and so does the booking:
 *  a request that answers is booked at pi-ai's calculateCost on this same catalog entry, its list price, not at what
 *  OpenRouter bills during the promotion. */
export const PRICE_OVERRIDES: readonly { readonly provider: string; readonly id: string; readonly cost: Model<Api>["cost"]; readonly toolsAs?: ToolsAs }[] = [
  // Particle-1 takes its tools as text: Particle AI, its one provider on OpenRouter, caches no prefix of a request that
  // carries a tools parameter (measured 2026-11-11: such a request renders to a prompt whose token count varies by send,
  // and 0-30% of it is cached); with its tools as text, 76-92% of a review's input is read from the cache.
  { provider: "openrouter", id: "particle-ai/particle-1", cost: { ...PARTICLE_1_PRICE }, toolsAs: "text" },
  // Gemini 4 Argon: pi-ai 1.5.2 lists the promotional price that ended 2026-11-30 ($2 / $10) under every provider, half
  // of what Google bills since; Google's own providers and OpenRouter (which bills Google's price) take the current one.
  { provider: "google", id: "gemini-4-argon", cost: { ...GEMINI_4_ARGON_PRICE } },
  { provider: "google-vertex", id: "gemini-4-argon", cost: { ...GEMINI_4_ARGON_VERTEX_PRICE } },
  { provider: "openrouter", id: "google/gemini-4-argon", cost: { ...GEMINI_4_ARGON_PRICE } },
  // GPT-5.6 Sol: pi-ai lists OpenAI's ended price cut ($4 / $20) under every provider. OpenAI's own provider, Azure's and
  // OpenRouter's (each bills OpenAI's price) take the current one. A gateway id names no provider and is priced at the
  // highest entry listed (model.ts listedPrice), OpenAI's, so a run on the gateway is held and booked at its price.
  { provider: "openai", id: "gpt-5.6-sol", cost: GPT_5_6_SOL_PRICE },
  { provider: "azure", id: "gpt-5.6-sol", cost: GPT_5_6_SOL_PRICE },
  { provider: "openrouter", id: "openai/gpt-5.6-sol", cost: GPT_5_6_SOL_PRICE },
];

/** `list` with each overridden model's price in place of the catalog's, whole: a field of the catalog's cost the override
 *  does not name (its price `tiers`, which pi-ai's calculateCost prices a request at once its input passes one) never
 *  survives, so a later catalog's promotional tier cannot price a hold below the list price. An override's `toolsAs`
 *  rides on the entry beside it. */
const priced = <M extends { id: string }>(list: readonly M[], overrides: typeof PRICE_OVERRIDES): readonly M[] =>
  list.map((model) => {
    const override = overrides.find((entry) => entry.id === model.id);
    return override ? { ...model, cost: { ...override.cost }, ...(override.toolsAs ? { toolsAs: override.toolsAs } : {}) } : model;
  });

const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const;

/** OpenAI's list prices of GPT-6.2 Sol and Astra, USD per million tokens, with the higher price of a request whose input
 *  passes 272k tokens, as pi-ai 1.7.0's catalog gives them (openai and openrouter's openai/ entries alike). */
const GPT_6_2_SOL_PRICE = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, tiers: [{ inputTokensAbove: 272_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }] };
const GPT_6_2_ASTRA_PRICE = { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10, tiers: [{ inputTokensAbove: 272_000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }] };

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
 *  GPT-6.2 Sol and Astra, on OpenAI's provider and OpenRouter's, until the pi-ai serve installs lists them (1.7.0 does):
 *  the model gateway serves them, and a gateway model is priced from this catalog (model.ts gatewayPrices), so without
 *  them a capped run on either is refused at launch. Each is a copy of GPT-6.1 Sol on the same provider, whose context
 *  window, output ceiling, input kinds and thinking levels pi-ai 1.7.0 gives GPT-6.2 too, at its own list price.
 *
 *  Gemini 4 Neon, Carbon and Hydrogen on Google's providers (google, google-vertex), which pi-ai 1.5.2 does not list
 *  (it lists Gemini 4 Argon alone): the model gateway serves them, so without a price a capped run on one is refused at
 *  launch. Each is a copy of Gemini 4 Argon on the same provider (its wire and thinking levels), at Google's limits and
 *  its own price: the list price on google, Vertex's non-global price on google-vertex. A gateway id names no provider,
 *  so it takes the higher of the two (model.ts listedPrice), what a gateway calling Vertex off `global` is billed.
 *
 *  The same three on OpenRouter (google/...), which pi-ai 1.5.2 does not list either: with no model gateway set, agy runs
 *  a Gemini model OpenRouter serves (provider.ts providerFor, gemini-4-neon its default), and a model with no price is
 *  booked at an unknown cost, after which a capped run's every request is refused. Each is a copy of OpenRouter's Gemini
 *  4 Argon at Google's limits and its list price, which OpenRouter bills (GET https://openrouter.ai/api/v1/models, read
 *  2026-12-05: prompt, completion and input_cache_read). */
export const ADDED_MODELS: readonly { readonly provider: string; readonly id: string; readonly like: string; readonly name: string; readonly input: readonly ("text" | "image")[]; readonly contextWindow: number; readonly maxTokens: number; readonly cost: Model<Api>["cost"]; readonly mustReason: boolean }[] = [
  { provider: "openrouter", id: "baidu/ernie-5.5-flash-preview:free", like: "inclusionai/ling-3.1-flash", name: "Baidu: ERNIE 5.5 Flash Preview (free)", input: ["text"], contextWindow: 1_024_000, maxTokens: 921_600, cost: ZERO, mustReason: true },
  { provider: "openrouter", id: "inclusionai/ling-3.2-flash:free", like: "inclusionai/ling-3.1-flash", name: "inclusionAI: Ling 3.2 Flash (free)", input: ["text"], contextWindow: 1_048_576, maxTokens: 262_144, cost: ZERO, mustReason: false },
  { provider: "openai", id: "gpt-6.2-sol", like: "gpt-6.1-sol", name: "GPT-6.2 Sol", input: ["text", "image"], contextWindow: 272_000, maxTokens: 128_000, cost: GPT_6_2_SOL_PRICE, mustReason: false },
  { provider: "openai", id: "gpt-6.2-astra", like: "gpt-6.1-sol", name: "GPT-6.2 Astra", input: ["text", "image"], contextWindow: 272_000, maxTokens: 128_000, cost: GPT_6_2_ASTRA_PRICE, mustReason: false },
  { provider: "openrouter", id: "openai/gpt-6.2-sol", like: "openai/gpt-6.1-sol", name: "OpenAI: GPT-6.2 Sol", input: ["text", "image"], contextWindow: 1_050_000, maxTokens: 128_000, cost: GPT_6_2_SOL_PRICE, mustReason: false },
  { provider: "openrouter", id: "openai/gpt-6.2-astra", like: "openai/gpt-6.1-sol", name: "OpenAI: GPT-6.2 Astra", input: ["text", "image"], contextWindow: 1_050_000, maxTokens: 128_000, cost: GPT_6_2_ASTRA_PRICE, mustReason: false },
  { provider: "google", id: "gemini-4-neon", like: "gemini-4-argon", name: "Gemini 4 Neon", input: ["text", "image"], contextWindow: GEMINI_4_CONTEXT, maxTokens: GEMINI_4_OUTPUT, cost: GEMINI_4_NEON_PRICE, mustReason: false },
  { provider: "google", id: "gemini-4-carbon", like: "gemini-4-argon", name: "Gemini 4 Carbon", input: ["text", "image"], contextWindow: GEMINI_4_CONTEXT, maxTokens: GEMINI_4_OUTPUT, cost: GEMINI_4_CARBON_PRICE, mustReason: false },
  { provider: "google", id: "gemini-4-hydrogen", like: "gemini-4-argon", name: "Gemini 4 Hydrogen", input: ["text", "image"], contextWindow: GEMINI_4_CONTEXT, maxTokens: GEMINI_4_OUTPUT, cost: GEMINI_4_HYDROGEN_PRICE, mustReason: false },
  { provider: "google-vertex", id: "gemini-4-neon", like: "gemini-4-argon", name: "Gemini 4 Neon", input: ["text", "image"], contextWindow: GEMINI_4_CONTEXT, maxTokens: GEMINI_4_OUTPUT, cost: GEMINI_4_NEON_VERTEX_PRICE, mustReason: false },
  { provider: "google-vertex", id: "gemini-4-carbon", like: "gemini-4-argon", name: "Gemini 4 Carbon", input: ["text", "image"], contextWindow: GEMINI_4_CONTEXT, maxTokens: GEMINI_4_OUTPUT, cost: GEMINI_4_CARBON_VERTEX_PRICE, mustReason: false },
  { provider: "google-vertex", id: "gemini-4-hydrogen", like: "gemini-4-argon", name: "Gemini 4 Hydrogen", input: ["text", "image"], contextWindow: GEMINI_4_CONTEXT, maxTokens: GEMINI_4_OUTPUT, cost: GEMINI_4_HYDROGEN_VERTEX_PRICE, mustReason: false },
  { provider: "openrouter", id: "google/gemini-4-neon", like: "google/gemini-4-argon", name: "Google: Gemini 4 Neon", input: ["text", "image"], contextWindow: GEMINI_4_CONTEXT, maxTokens: GEMINI_4_OUTPUT, cost: GEMINI_4_NEON_PRICE, mustReason: false },
  { provider: "openrouter", id: "google/gemini-4-carbon", like: "google/gemini-4-argon", name: "Google: Gemini 4 Carbon", input: ["text", "image"], contextWindow: GEMINI_4_CONTEXT, maxTokens: GEMINI_4_OUTPUT, cost: GEMINI_4_CARBON_PRICE, mustReason: false },
  { provider: "openrouter", id: "google/gemini-4-hydrogen", like: "google/gemini-4-argon", name: "Google: Gemini 4 Hydrogen", input: ["text", "image"], contextWindow: GEMINI_4_CONTEXT, maxTokens: GEMINI_4_OUTPUT, cost: GEMINI_4_HYDROGEN_PRICE, mustReason: false },
];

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

/** Whether a catalog entry runs at $0: the kernel's freeModel (kernel/cap/free.ts, the one rule, what a run on it books
 *  at $0) on the entry's price, its tiers included. An entry with no cost has no price, so is not free. */
export function isFree(model: { id: string; api?: string; cost?: ModelPrice | null }): boolean {
  return freeModel({ id: model.id, api: model.api ?? "", price: model.cost ?? null, outputCeiling: null });
}

/** `models` with serve's direct Particle provider registered, PRICE_OVERRIDES on the built-in providers' entries,
 *  and ADDED_MODELS beside them. Requests, prices and capability reads use this same catalog. */
export function withLocalModels<M extends MutableModels>(models: M): M {
  models.setProvider(particleProvider());
  for (const providerId of new Set([...PRICE_OVERRIDES, ...ADDED_MODELS].map((entry) => entry.provider))) {
    const own = models.getProvider(providerId);
    if (!own) continue;
    const overrides = PRICE_OVERRIDES.filter((entry) => entry.provider === providerId);
    const adds = ADDED_MODELS.filter((entry) => entry.provider === providerId);
    const listed: Provider = Object.assign(Object.create(own) as Provider, {
      getModels: () => added(priced(own.getModels(), overrides), adds),
      ...(own.getAllModels ? { getAllModels: () => added(priced(own.getAllModels!(), overrides), adds) } : {}),
    });
    models.setProvider(listed);
  }
  return models;
}
