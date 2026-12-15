import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { withLocalModels } from "./local-models.js";
import { factsOf } from "./harness-table.js";
import { THINKING_LEVELS, type ThinkingLevel } from "./model.js";

const catalog = () => withLocalModels(builtinModels());
let known: ReturnType<typeof catalog> | undefined;

/** Supported effort for the selected route. Unknown model metadata is not an assertion that Pi can vary its effort. */
export function nativeEffortLevels(env: NodeJS.ProcessEnv, harness: string, ref?: string | null): ThinkingLevel[] | undefined {
  const adapter = factsOf(env, harness);
  const supported = adapter?.thinking;
  if (!ref) return supported && [...supported];
  const parts = ref.split("/");
  const [route] = parts;
  const id = parts.at(-1)!;
  const vendor = parts.length > 2 ? parts.at(-2) : route === "chatgpt" ? "openai" : route;
  const models = known ??= catalog();
  const model = models.getModel(vendor as never, id) ?? models.getModel(vendor as never, id.replaceAll(".", "-")) ??
    (route === "agent-model" ? ["openai", "anthropic", "google", "particle"].map((p) => models.getModel(p as never, id)).find(Boolean) : undefined);
  if (!model) return supported && [...supported];
  if (!model.reasoning) return [];
  // Codex and the CLI adapters own their wire-level options. The target catalog can disallow a level or alias two
  // logical levels to one backend setting; Pi derives its full list from the actual model's capabilities.
  const pi = getSupportedThinkingLevels(model);
  const map = model.thinkingLevelMap;
  const candidates = THINKING_LEVELS.filter((level) => supported
    ? supported.includes(level) && map?.[level] !== null
    : pi.includes(level));
  return candidates.filter((level, index) => {
    const wire = map?.[level] ?? level;
    // Prefer the option named what the model receives, then the first alias when no option uses the wire name.
    return !candidates.some((other, i) => other !== level && (map?.[other] ?? other) === wire &&
      (other === wire || (level !== wire && i < index)));
  });
}
