import type { EntryLike, MessageOrigin } from "../timeline/index.js";
import { KINDS } from "./journal-kinds.js";

export const OUTPUT_CONTINUE = { kind: "server", reason: "output_continue" } as const satisfies MessageOrigin;
export const OUTPUT_CONTINUE_WORDS = "Your response reached the output limit. Continue exactly where you stopped, without repeating any text or redoing completed work. If you have written no answer yet, give the answer now.";
const MAX_CONTINUATIONS = 2;

function isContinuation(entry: { kind: string; data?: unknown }): boolean {
  if (entry.kind !== KINDS.input) return false;
  const origin = (entry.data as { origin?: MessageOrigin } | undefined)?.origin;
  return origin?.kind === "server" && origin.reason === OUTPUT_CONTINUE.reason;
}

/** Count durable inputs across claims. A CLI writes its input before sending it.
 *  Recover that send with the same id if no response or turn end followed. */
export function nextContinuation(entries: readonly { kind: string; data?: unknown }[]): string | undefined {
  let count = 0;
  let pending = false;
  for (const entry of entries) {
    if (isContinuation(entry)) {
      count++;
      pending = true;
    } else if (entry.kind === "pi.assistant" || entry.kind === KINDS.turnEnd || entry.kind === KINDS.message || entry.kind === KINDS.input || entry.kind === "pi.user") {
      pending = false;
    }
  }
  const next = pending ? count : count + 1;
  return next <= MAX_CONTINUATIONS ? `agentrun:output-continue:${next}` : undefined;
}

/** Join only the text separated by our continuation messages, before clipping,
 *  redaction and schema validation. Preserve each request's usage and thinking.
 *  The journal and the model's history keep the original fragments. */
export function joinedAnswers(entries: EntryLike[]): EntryLike[] {
  if (!entries.some(isContinuation)) return entries;
  const last = new Map<number, number>();
  const pending = new Set<number>();
  const blocks = (entry: EntryLike) => {
    const content = entry.model?.[0]?.content;
    return typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
  };
  const text = (entry: EntryLike) => blocks(entry).filter((part) => part.type === "text").map((part) => part.text).join("\n");
  const replace = (index: number, value: string) => {
    const entry = entries[index]!;
    const content = blocks(entry).filter((part) => part.type !== "text");
    if (value) content.push({ type: "text", text: value });
    entries[index] = { ...entry, model: [{ ...entry.model![0], content }] };
  };
  for (let [index, entry] of entries.entries()) {
    const key = entry.conversationId ?? 0;
    if (isContinuation(entry)) {
      pending.add(key);
      continue;
    }
    if (entry.kind === "pi.user" || entry.kind === KINDS.input || entry.kind === KINDS.end) {
      last.delete(key);
      pending.delete(key);
    }
    const previous = last.get(key);
    // A CLI emits only a turn end on a thinking-only cut. Keep any earlier
    // text on that turn in the read view, even if the last attempt is blank.
    if (entry.kind === KINDS.turnEnd && pending.has(key) && previous !== undefined && (entry.data as { cut?: string } | undefined)?.cut === "length" && text(entries[previous]!).trim()) {
      entry = { ...entry, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "length", content: [] }] };
      entries[index] = entry;
    }
    if (entry.kind !== "pi.assistant") continue;
    const stop = entry.model?.[0]?.stopReason;
    const answer = (stop === "length" || stop === "stop") && !blocks(entry).some((part) => part.type === "toolCall");
    if (pending.delete(key) && previous !== undefined && answer) {
      const prefix = text(entries[previous]!);
      if (prefix.trim()) {
        replace(index, prefix + text(entry));
        replace(previous, "");
      }
    }
    if (answer && stop === "length") last.set(key, index);
    else last.delete(key);
  }
  return entries;
}
