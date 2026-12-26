import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { PLAN_PROVIDER } from "./chatgpt-plan.js";
import { FEATURED } from "./model-form.js";
import { withLocalModels } from "./local-models.js";
import { OLLAMA_PROVIDER } from "./ollama-provider.js";
import { routedId } from "./wires.js";
import { factsOf } from "./harness-table.js";
import { gatewayEffortEntry, MODEL_PROVIDER, THINKING_LEVELS, type ThinkingLevel } from "./model.js";

const catalog = () => withLocalModels(builtinModels());
let known: ReturnType<typeof catalog> | undefined;

/** Supported effort for the selected route. Unknown model metadata is not an assertion that Pi can vary its effort. */
export function nativeEffortLevels(env: NodeJS.ProcessEnv, harness: string, ref?: string | null): ThinkingLevel[] | undefined {
  const adapter = factsOf(env, harness);
  const supported = adapter?.thinking;
  if (!ref) return supported && [...supported];
  // A provider's id can itself contain slashes (openrouter/particle-ai/particle-1). Keep it whole.
  // Only a gateway id embeds another provider, and a ChatGPT plan uses the OpenAI catalog.
  const gateway = ref.startsWith(`${MODEL_PROVIDER}/`);
  const id = gateway ? ref.slice(MODEL_PROVIDER.length + 1) : ref;
  const [route = "", ...segments] = id.split("/");
  // The local Ollama adapter sends a boolean, never a reasoning level.
  if (!gateway && route === OLLAMA_PROVIDER) return [];
  const models = known ??= catalog();
  const lookup = (vendor: string, key: string) => models.getModel(vendor, key) ?? models.getModel(vendor, key.replaceAll(".", "-"));
  // A bare gateway id names no vendor: the picker's vendors are asked, then Z.AI, whose GLM models a gateway serves
  // under their own names and the picker does not feature.
  const model = gateway && segments.length
    ? gatewayEffortEntry(id, (vendor, key) => models.getModel(vendor === PLAN_PROVIDER ? "openai" : vendor, key))
    : gateway ? [...FEATURED.map(({ vendor }) => vendor), "zai"].map((vendor) => lookup(vendor, id)).find(Boolean)
    : lookup(route === PLAN_PROVIDER ? "openai" : route, segments.join("/"));
  if (!model) return supported && [...supported];
  if (!model.reasoning) return [];
  // Codex and the CLI adapters own their wire-level options. The target catalog can disallow a level or alias two
  // logical levels to one backend setting; Pi derives its full list from the actual model's capabilities.
  const translated = !adapter || routedId(adapter.wire, gateway ? `${model.provider}/${model.id}` : ref);
  const pi = getSupportedThinkingLevels(model);
  const map = model.thinkingLevelMap;
  const candidates = THINKING_LEVELS.filter((level) =>
    (!supported || supported.includes(level)) && (translated ? pi.includes(level) : map?.[level] !== null));
  return candidates.filter((level, index) => {
    const wire = map?.[level] ?? level;
    // Prefer the option named what the model receives, then the first alias when no option uses the wire name.
    return !candidates.some((other, i) => other !== level && (map?.[other] ?? other) === wire &&
      (other === wire || (level !== wire && i < index)));
  });
}
