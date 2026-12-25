import { estimatedTokens } from "./text-tokens.js";
import type { ReasoningSeen } from "./proxy.js";

const isPlain = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The tokens a request keeps for its answer when its output is limited. */
export const ANSWER_TOKENS_LEAST = 1024;
/** What a reasoning request at each effort is allowed for its reasoning beside its answer, when its output is limited:
 *  OpenAI's reasoning shares `max_output_tokens` and takes no budget, so a limit under its reasoning comes back
 *  incomplete with no answer. The figures are pi-ai's thinking budgets by level (xhigh at high's). */
export const REASONING_TOKENS_ALLOWED: Readonly<Record<string, number>> = Object.freeze({ minimal: 1024, low: 2048, medium: 8192, high: 16384, xhigh: 16384 });

/** The output tokens a Responses body asks for at most: its `max_output_tokens` (as `apply` clamped it). */
export function responsesOutputAsked(body: Record<string, unknown>): number | undefined {
  const asked = body.max_output_tokens;
  return typeof asked === "number" && Number.isSafeInteger(asked) && asked > 0 ? asked : undefined;
}

/** The least output a Responses body may be limited to and still answer: 1,024 tokens, plus, when it reasons, its
 *  reasoning effort's allowance, or, once the run has seen its model reason (`seen.most`, the most reasoning tokens one
 *  of its answers reported), twice that most, never past the allowance. OpenAI's reasoning shares the output limit, so a
 *  limit is a least, not a budget: the request is still sent with all the output the cap fits, and an answer the limit
 *  cuts is said to be the cap's cut (ModelTicket.capCut). */
export function responsesOutputLeast(body: Record<string, unknown>, seen?: ReasoningSeen): number {
  const effort = responsesEffort(body);
  const allowed = effort === undefined ? 0 : REASONING_TOKENS_ALLOWED[effort] ?? 0;
  const most = seen?.most;
  const reasoning = typeof most === "number" && Number.isSafeInteger(most) && most >= 0 ? Math.min(allowed, 2 * most) : allowed;
  return ANSWER_TOKENS_LEAST + reasoning;
}

/** The reasoning effort a Responses body asks its model at (`reasoning.effort`), when it names one. */
export function responsesEffort(body: Record<string, unknown>): string | undefined {
  return isPlain(body.reasoning) && typeof body.reasoning.effort === "string" && body.reasoning.effort.length > 0 ? body.reasoning.effort : undefined;
}

/** The reasoning tokens a Responses request may bill that its stream never shows (only a summary of its reasoning
 *  streams): its effort's budget; none at effort `none`; and with no effort the body says (the model then reasons at its
 *  own default, or not at all), its output limit, `fallback` when the body names none: the conservative side. An
 *  estimate, as the efforts' budgets are not limits the provider keeps: a stopped request counts the part of it that
 *  did not stream (less `responsesReasoningBytes` of what it sent), never past its hold. */
export function responsesReasoningHidden(body: Record<string, unknown>, fallback: number): number {
  const effort = isPlain(body.reasoning) && typeof body.reasoning.effort === "string" ? body.reasoning.effort : undefined;
  if (effort === "none") return 0;
  const budget = effort === undefined ? undefined : REASONING_TOKENS_ALLOWED[effort];
  return budget ?? responsesOutputAsked(body) ?? fallback;
}

/** The Responses stream's events whose deltas are reasoning: its summary, and its reasoning text where a model sends it. */
const REASONING_DELTAS: ReadonlySet<string> = new Set(["response.reasoning_summary_text.delta", "response.reasoning_text.delta"]);

/** The bytes of reasoning one Responses stream event carries: a reasoning delta's text, UTF-8; 0 for answer text, a
 *  function call's arguments and every other event. */
export function responsesReasoningBytes(event: string): number {
  const data = event.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
  if (!data.startsWith("{")) return 0;
  const parsed = JSON.parse(data) as { type?: unknown; delta?: unknown };
  return typeof parsed.type === "string" && REASONING_DELTAS.has(parsed.type) && typeof parsed.delta === "string" ? Buffer.byteLength(parsed.delta, "utf8") : 0;
}

/** The Responses stream's events whose deltas are content: answer text, reasoning, and a tool call's input. */
const CONTENT_DELTAS: ReadonlySet<string> = new Set([
  "response.output_text.delta", "response.reasoning_summary_text.delta", "response.reasoning_text.delta",
  "response.function_call_arguments.delta", "response.custom_tool_call_input.delta",
]);

/** The text of content one Responses stream event carries: a content delta's, never the framing around it (its sequence
 *  number, item id, indexes, logprobs, obfuscation); "" for every other event. */
function responsesContentText(event: string): string {
  const data = event.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
  if (!data.startsWith("{")) return "";
  const parsed = JSON.parse(data) as { type?: unknown; delta?: unknown };
  return typeof parsed.type === "string" && CONTENT_DELTAS.has(parsed.type) && typeof parsed.delta === "string" ? parsed.delta : "";
}

/** The bytes of content one Responses stream event carries, UTF-8. */
export const responsesContentBytes = (event: string): number => Buffer.byteLength(responsesContentText(event), "utf8");

/** The estimated tokens of that content (ProviderPolicy.contentTokensOf). */
export const responsesContentTokens = (event: string): number => estimatedTokens(responsesContentText(event));

/** A Responses body with its output limited to `max` tokens, reasoning included: never raised, and never longer. */
export function limitResponsesOutput(body: Record<string, unknown>, max: number): Record<string, unknown> {
  const asked = responsesOutputAsked(body);
  return { ...body, max_output_tokens: asked === undefined ? max : Math.min(asked, max) };
}

/** `body` (a Responses body) with `text` as a note the model reads after everything the client sent: one developer message
 *  at the end of `input`. Caching is by prefix, so the earlier items stay a hit; the client's next request, which sends
 *  its own input whole, does not carry it. */
export function addResponsesNote(body: Record<string, unknown>, text: string): Record<string, unknown> {
  const input = Array.isArray(body.input) ? body.input : [];
  return { ...body, input: [...input, { type: "message", role: "developer", content: [{ type: "input_text", text }] }] };
}
