// TrustedRouter (https://trustedrouter.com) as a pi-ai provider: an OpenRouter-compatible router that serves OpenRouter's
// model ids and request shapes on its own API (https://trustedrouter.com/docs/agentrun), Chat Completions at
// `<origin>/v1/chat/completions` and Anthropic's Messages at `<origin>/v1/messages`, with TRUSTEDROUTER_API_KEY. Its
// catalog is serve's OpenRouter entries (pi-ai's, with local-models.ts' overrides and additions) for the models
// TrustedRouter serves (trustedrouter-models.ts, read from TrustedRouter's public model list), each on TrustedRouter's API
// at TrustedRouter's limits and price. A request is the
// one pi-ai sends OpenRouter: the same reasoning object, cache marks, session affinity header and developer role, set on
// each entry, since pi-ai reads those from an OpenRouter provider id or URL that an entry here no longer has. pi-ai never
// reads a TrustedRouter answer's cost as billed (its OpenRouter reading is for OpenRouter's URL alone): a request is
// priced from this catalog.
import type { Api, Model, ModelCost } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { createProvider } from "@earendil-works/pi-ai/models";
import { TRUSTEDROUTER_KEY, TRUSTEDROUTER_ORIGIN, TRUSTEDROUTER_PROVIDER } from "./trustedrouter.js";
import { TRUSTEDROUTER_MODELS } from "./trustedrouter-models.js";

export { TRUSTEDROUTER_KEY, TRUSTEDROUTER_ORIGIN, TRUSTEDROUTER_PROVIDER };

type Entry = Model<Api> & { compat?: Record<string, unknown> };

/** `entry` (pi-ai's OpenRouter catalog entry) on TrustedRouter: its provider, base URL (Chat Completions under /v1, as
 *  OpenRouter's; Messages at the origin, the client adding /v1/messages), limits and `cost`, and the OpenRouter request
 *  shape pi-ai would infer for OpenRouter's own provider, written out. */
function rehomed(entry: Entry, own: { contextWindow: number; maxTokens: number; cost: ModelCost }): Entry {
  const vendor = entry.id.slice(0, entry.id.indexOf("/"));
  // On Messages, no mid-conversation effort: pi-ai sends it as `thinking.block_binding` behind beta headers that
  // TrustedRouter does not pass on to Anthropic yet, which refuses the request ("Extra inputs are not permitted").
  const compat = entry.api === "anthropic-messages"
    ? { sendSessionAffinityHeaders: true, sessionAffinityFormat: "openrouter", ...entry.compat, supportsMidConvoEffort: false }
    : {
        thinkingFormat: "openrouter",
        supportsDeveloperRole: vendor === "anthropic" || vendor === "openai",
        sendSessionAffinityHeaders: true,
        sessionAffinityFormat: "openrouter",
        ...(vendor === "anthropic" ? { cacheControlFormat: "anthropic" } : {}),
        ...entry.compat,
      };
  return {
    ...entry,
    provider: TRUSTEDROUTER_PROVIDER,
    baseUrl: entry.api === "anthropic-messages" ? TRUSTEDROUTER_ORIGIN : `${TRUSTEDROUTER_ORIGIN}/v1`,
    contextWindow: own.contextWindow,
    maxTokens: own.maxTokens,
    cost: structuredClone(own.cost),
    compat,
  } as Entry;
}

/** TrustedRouter's catalog: every chat entry of `openrouter` (serve's OpenRouter catalog) that TrustedRouter serves,
 *  rehomed. An entry keeps OpenRouter's `toolsAs`: the same model, asked in the same shape. */
export function trustedRouterModels(openrouter: readonly Model<Api>[]): Entry[] {
  return (openrouter as readonly Entry[]).flatMap((entry) => {
    const own = Object.hasOwn(TRUSTEDROUTER_MODELS, entry.id) ? TRUSTEDROUTER_MODELS[entry.id] : undefined;
    return own && (entry.api === "openai-completions" || entry.api === "anthropic-messages") ? [rehomed(entry, own)] : [];
  });
}

/** The provider, its catalog built on `openrouter` (serve's OpenRouter entries: local-models.ts withLocalModels). */
export function trustedRouterProvider(openrouter: readonly Model<Api>[]) {
  return createProvider({
    id: TRUSTEDROUTER_PROVIDER,
    name: "TrustedRouter",
    baseUrl: `${TRUSTEDROUTER_ORIGIN}/v1`,
    auth: { apiKey: { name: TRUSTEDROUTER_KEY, resolve: async ({ ctx }) => {
      const key = await ctx.env(TRUSTEDROUTER_KEY);
      return key ? { auth: { apiKey: key }, source: TRUSTEDROUTER_KEY } : undefined;
    } } },
    models: trustedRouterModels(openrouter) as never,
    api: {
      "anthropic-messages": anthropicMessagesApi(),
      "openai-completions": openAICompletionsApi(),
    },
  });
}
