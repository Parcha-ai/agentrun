// A tool call's arguments nested deeper than a model request can carry them back. Each request the native loop sends
// replays the calls before it, and the session's model proxy refuses a body whose JSON nests past STRICT_JSON_MAX_DEPTH
// (parseStrict in packages/run-adapters/src/host/proxy.ts): one such call in the history would fail every later
// request, so the whole run. The call fails alone instead, its arguments replaced by OMITTED_ARGUMENTS in the answer
// before it is stored, so the history replayed and the journal both carry the marker, and the run goes on.
import { STRICT_JSON_MAX_DEPTH } from "@parcha/agentrun-kernel/host";

/** How far below a tool_use block's `input` (Anthropic Messages) a request body's root is: body, `messages`, a message,
 *  its `content`, the block, then `input`. The deepest envelope a call's arguments ride in: OpenAI Responses carries
 *  them as a string, which no nesting of theirs reaches. */
const TOOL_INPUT_ENVELOPE = 5;

/** The deepest a call's arguments may nest, the arguments at 0 and every value under them (a scalar too) one below its
 *  container's, so that a request replaying them stays within the proxy's STRICT_JSON_MAX_DEPTH. */
export const TOOL_INPUT_MAX_DEPTH = STRICT_JSON_MAX_DEPTH - TOOL_INPUT_ENVELOPE;

/** The words a call whose arguments nested too deeply fails with, as its result, an error the model reads. */
export const NESTED_TOO_DEEPLY = `arguments nested too deeply: this call's arguments nest more than ${TOOL_INPUT_MAX_DEPTH} levels, deeper than a model request can carry, so it was not run. Call it again with flatter arguments.`;

/** What such a call's arguments become in the answer stored, its history and its journal: one level, saying why. */
export const OMITTED_ARGUMENTS: Readonly<{ omitted: string }> = Object.freeze({ omitted: "arguments nested too deeply" });

/** Whether `value` nests past `max` levels (itself at 0, each value one below its container's). Walked with a stack of
 *  its own, never recursion, so arguments thousands of levels deep cannot overflow the counter; a value is looked into
 *  only at a depth within `max`, so the walk stops one level past it. */
export function nestedPast(value: unknown, max: number = TOOL_INPUT_MAX_DEPTH): boolean {
  const stack: [unknown, number][] = [[value, 0]];
  while (stack.length > 0) {
    const [next, depth] = stack.pop()!;
    if (depth > max) return true;
    if (next === null || typeof next !== "object") continue;
    for (const member of Array.isArray(next) ? next : Object.values(next)) stack.push([member, depth + 1]);
  }
  return false;
}

/** Whether `args` are OMITTED_ARGUMENTS (the stored answer's, or a model's that sent the same): that call is not run. */
export function omittedArguments(args: unknown): boolean {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return false;
  const keys = Object.keys(args);
  return keys.length === 1 && (args as { omitted?: unknown }).omitted === OMITTED_ARGUMENTS.omitted;
}

/** `message`'s tool calls (pi's AssistantMessage `toolCall` parts) whose arguments nest past the bound, their arguments
 *  replaced in place by OMITTED_ARGUMENTS: called before the answer is stored. Answers the ids of the calls replaced. */
export function omitNestedArguments(message: { readonly content?: unknown }): string[] {
  if (!Array.isArray(message.content)) return [];
  const replaced: string[] = [];
  for (const part of message.content as { type?: unknown; id?: unknown; arguments?: unknown }[]) {
    if (part === null || typeof part !== "object" || part.type !== "toolCall" || !nestedPast(part.arguments)) continue;
    part.arguments = { ...OMITTED_ARGUMENTS };
    replaced.push(String(part.id));
  }
  return replaced;
}
