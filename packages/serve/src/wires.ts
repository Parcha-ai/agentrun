// Each wire's own settings, a leaf: it imports no model selection, so the harness table (harness-table.ts), whose built-in
// entries read it as their module loads, and provider.ts, which reads it for every request's route, take it from here in
// any import order. provider.ts imports model.ts, which imports the harness table: were these settings provider.ts's own,
// a process that imported provider.ts first would build the table before they existed.
import type { HarnessWire, ProxyWire } from "@parcha/agentrun-kernel";

/** Each wire's own settings: the vendor whose models it runs (a MODEL_KEYS row's id, model.ts), the endpoint a host may
 *  name for it, the vendor's key, and whether it is serve's gateway (AGENT_MODEL_BASE_URL), which pi's models take too and
 *  which runs any id (the gateway's own string, naming no vendor here). */
export const WIRES: Readonly<Record<ProxyWire, { vendor: string; label: string; base: string; key: string; gateway: boolean }>> = Object.freeze({
  "anthropic-messages": { vendor: "anthropic", label: "Anthropic", base: "ANTHROPIC_BASE_URL", key: "ANTHROPIC_API_KEY", gateway: false },
  "openai-responses": { vendor: "openai", label: "OpenAI", base: "AGENT_MODEL_BASE_URL", key: "OPENAI_API_KEY", gateway: true },
  // Gemini's own API, which serve's gateway serves for its Gemini models (LiteLLM forwards /v1beta as is): runs there
  // alone, so its key is the gateway's (provider.ts providerFor).
  "gemini-generate": { vendor: "google", label: "Google", base: "AGENT_MODEL_BASE_URL", key: "AGENT_MODEL_API_KEY", gateway: true },
});

/** Whether a harness's wire is a model wire of ours (WIRES): not "plan", a harness billed to its own vendor's plan
 *  (Cursor's), whose requests never reach a route of ours, so it has no vendor, endpoint, key or gateway here. */
export const modelWire = (wire: HarnessWire): wire is ProxyWire => wire !== "plan";

/** A harness's wire's settings, or undefined for one billed to its own plan (modelWire). */
export const wireOf = (wire: HarnessWire): (typeof WIRES)[ProxyWire] | undefined => (modelWire(wire) ? WIRES[wire] : undefined);

/** The providers whose models the runner's model route translates onto a wire, each with the wires it translates them
 *  onto (runner/model-route.ts TRANSLATORS: messagesFetch, and responsesFetch over it): an Ollama model of this machine
 *  (ollama-provider.ts) onto Anthropic's Messages and OpenAI's Responses; an OpenRouter model onto both of those, and onto
 *  Gemini's API (gemini-chat-fetch.ts: a Gemini model OpenRouter serves, for a harness that speaks only Gemini's API),
 *  through OpenRouter's chat completions on the server's OpenRouter key, except the model OpenRouter already serves on
 *  that wire as it is (OPENROUTER_OWN: an Anthropic model on Messages, an OpenAI one on Responses), whose own route stays
 *  (provider.ts). Every harness on such a wire is offered those models and runs them through the route, at their price,
 *  whatever harness it is: the wire decides, never a harness's id. A leaf's data: provider ids by name. */
export const TRANSLATED: Readonly<Record<string, readonly ProxyWire[]>> = Object.freeze({
  ollama: Object.freeze(["anthropic-messages", "openai-responses"] as const),
  openrouter: Object.freeze(["anthropic-messages", "openai-responses", "gemini-generate"] as const),
});

/** The vendor whose models OpenRouter serves on a wire as the vendor's own API does (`anthropic/` on Messages, `openai/` on
 *  Responses): those go to OpenRouter on that wire, untranslated (provider.ts), never through the route. */
const OPENROUTER_OWN: Readonly<Partial<Record<HarnessWire, string>>> = Object.freeze({ "anthropic-messages": "anthropic/", "openai-responses": "openai/" });

/** Whether `model`'s requests on a harness of `wire` go through the route's translation (TRANSLATED). With no `modelId`,
 *  whether its provider's models do on that wire at all. */
export const routed = (wire: HarnessWire, model: { readonly provider: string; readonly modelId?: string }): boolean =>
  Object.hasOwn(TRANSLATED, model.provider) &&
  (TRANSLATED[model.provider] as readonly HarnessWire[]).includes(wire) &&
  !(model.provider === "openrouter" && model.modelId !== undefined && OPENROUTER_OWN[wire] !== undefined && model.modelId.startsWith(OPENROUTER_OWN[wire]!));

/** routed, for a model named `provider/model-id`. */
export const routedId = (wire: HarnessWire, id: string): boolean => id.indexOf("/") > 0 && routed(wire, { provider: id.slice(0, id.indexOf("/")), modelId: id.slice(id.indexOf("/") + 1) });

/** Whether the route translates any provider's models onto `wire` (TRANSLATED): a harness on it may run on one with no key. */
export const translatesOnto = (wire: HarnessWire): boolean => Object.values(TRANSLATED).some((wires) => (wires as readonly HarnessWire[]).includes(wire));
