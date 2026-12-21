// llm: one chat completion for a workflow's call node `via: "tool"`. No tools, no turns, no loop: the prompt goes to the
// model a workflow's model node of the same tier runs on here (the faux module's under `--faux`), and its text comes
// back with the usage and the price pi-ai's catalog gives it, null when the model has no price (never $0).
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";

export const LLM_TOOL = "llm";
const MAX_PROMPT = 400_000;
/** The most tokens a call may ask the answer to take, and the tiers it may name: what `completer` checks and what
 *  llm's `input_schema` serves. */
export const MAX_TOKENS = 64_000;
const TIERS = ["fast", "default", "strong"] as const;

/** `warning`: present only when the model wrote no text (whitespace alone is none). The answer stands, "" included: an
 *  empty write-up is not a failure, and the run's drawer shows the warning on the call. */
export type LlmAnswer = { text: string; model: string; usage: { input_tokens: number; output_tokens: number; cached_input_tokens: number } | null; cost_usd: number | null; warning?: string };
/** LlmAnswer as JSON Schema, served as llm's `output_schema` in capabilities.tools (tools.ts): open, as PDF_PAGES_OUTPUT_SCHEMA. */
export const LLM_OUTPUT_SCHEMA: Readonly<Record<string, unknown>> = Object.freeze({
  type: "object",
  required: ["text", "model", "usage", "cost_usd"],
  properties: {
    text: { type: "string" },
    model: { type: "string" },
    usage: { type: ["object", "null"], properties: { input_tokens: { type: "integer" }, output_tokens: { type: "integer" }, cached_input_tokens: { type: "integer" } } },
    cost_usd: { type: ["number", "null"] },
    warning: { type: "string", description: "Present only when the model wrote no text: says so, and how the model stopped." },
  },
});

/** What a call node gives llm (its `args`), as JSON Schema, served as llm's `input_schema` in capabilities.tools
 *  (tools.ts): the bounds `completer` checks, from the same constants. */
export const LLM_INPUT_SCHEMA: Readonly<Record<string, unknown>> = Object.freeze({
  type: "object",
  required: ["prompt"],
  properties: {
    prompt: { type: "string", pattern: "\\S", maxLength: MAX_PROMPT, description: "What the model is asked." },
    system: { type: "string", description: "The system prompt." },
    maxTokens: { type: "integer", minimum: 1, maximum: MAX_TOKENS, description: "The most tokens the answer may take." },
    tier: { type: "string", enum: [...TIERS], description: "The model tier to answer on; the default tier where none is named." },
  },
});

/** What the run's process gives the tool: one completion on its models. */
export type Complete = (args: Record<string, unknown>, signal: AbortSignal) => Promise<LlmAnswer>;

type Models = {
  getModel(provider: string, id: string): unknown;
  completeSimple(model: never, context: never, options?: never): Promise<{ content: { type: string; text?: string }[]; usage?: { input: number; output: number; cacheRead?: number; cacheWrite?: number; cost?: { total: number } }; stopReason?: string; errorMessage?: string }>;
};

/** The system text the call holds for and sends to the model. */
export function llmSystemPrompt(operatorSystem: string | undefined, system: unknown): string | undefined {
  const text = typeof system === "string" ? system : undefined;
  return operatorSystem ? [operatorSystem, text].filter(Boolean).join("\n\n") : text;
}

/** The completer over `models`, each call on `pick(tier)`'s model at `thinking`. An answer names the model as `named`
 *  (the run's own name for it) when the pick reaches it through another provider (a runner's session proxy), else as
 *  `<provider>/<model id>`. */
export function completer(models: Models, pick: (tier: string | undefined) => { provider: string; modelId: string; named?: string } | undefined, thinking: ModelThinkingLevel, operatorSystem?: string): Complete {
  return async (args, signal) => {
    const { prompt, system, maxTokens, tier } = args;
    if (typeof prompt !== "string" || !prompt.trim()) throw new Error("llm: prompt is a non-empty string");
    if (prompt.length > MAX_PROMPT) throw new Error(`llm: prompt is at most ${MAX_PROMPT} characters`);
    if (system !== undefined && typeof system !== "string") throw new Error("llm: system is a string");
    if (maxTokens !== undefined && (typeof maxTokens !== "number" || !Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > MAX_TOKENS)) throw new Error(`llm: maxTokens is an integer from 1 to ${MAX_TOKENS}`);
    if (tier !== undefined && !(TIERS as readonly unknown[]).includes(tier)) throw new Error("llm: tier is fast, default or strong");
    // Only a call that names no tier gets the default: a tier the run has no model for is refused, never answered by
    // another tier's model.
    const ref = pick(tier as string | undefined);
    if (!ref) throw new Error(tier === undefined ? "llm: this run has no model" : `llm: tier ${tier as string} has no model in this run`);
    const model = models.getModel(ref.provider, ref.modelId) as { cost?: { input: number; output: number } } | undefined;
    if (!model) throw new Error(`llm: the model ${ref.provider}/${ref.modelId} is not known here`);
    const systemPrompt = llmSystemPrompt(operatorSystem, system);
    const context = { ...(systemPrompt ? { systemPrompt } : {}), messages: [{ role: "user", content: prompt, timestamp: Date.now() }] };
    const message = await models.completeSimple(model as never, context as never, { signal, reasoning: thinking, ...(maxTokens ? { maxTokens } : {}) } as never);
    if (message.stopReason === "error" || message.stopReason === "aborted") throw new Error(`llm: ${message.errorMessage ?? message.stopReason}`);
    const text = message.content.filter((part) => part.type === "text").map((part) => part.text ?? "").join("");
    const priced = (model.cost?.input ?? 0) + (model.cost?.output ?? 0) > 0;
    // pi-ai counts cache reads and writes apart from `input`: the prompt's tokens are all three.
    const cached = (message.usage?.cacheRead ?? 0) + (message.usage?.cacheWrite ?? 0);
    const usage = message.usage ? { input_tokens: message.usage.input + cached, output_tokens: message.usage.output, cached_input_tokens: cached } : null;
    const cost = priced && typeof message.usage?.cost?.total === "number" ? message.usage.cost.total : null;
    return { text, model: ref.named ?? `${ref.provider}/${ref.modelId}`, usage, cost_usd: cost, ...(text.trim() ? {} : { warning: `The model wrote no text (it stopped: ${message.stopReason ?? "unknown"}).` }) };
  };
}
