// The conversation so far as a note, for a harness whose new session (or thread) stands in place of one that held it.
import type { SessionState } from "../kernel/index.js";
import { HOST_NOTE } from "./host-notes.js";
import { openTurn, transcriptOf } from "./records.js";
import type { CutSpan } from "../types.js";
import { clip, clipAnswer } from "./tools.js";

/** The most of an earlier call's input, and of its result or error, a context note quotes. */
export const NOTE_INPUT_CHARS = 1_000;
export const NOTE_RESULT_CHARS = 2_000;
/** The most bytes (UTF-8) a context note holds in all, its first entry and its newest kept: about 20,000 tokens of
 *  English, about 27,000 characters of Chinese or Japanese. It leaves room for the instructions, the tools and an answer
 *  in the smallest window of the models offered (128,000 tokens), and for the person's message beside it: Grok 2.0.25
 *  shows its model only the ends of a prompt of 100,000 bytes, without the newest of the note. */
export const NOTE_BYTES = 80_000;
/** Under an answer in the note whose turn did not end completed: it broke off, was stopped, or its turn failed after it. */
export const NOTE_UNFINISHED = "[this turn ended here, unfinished]";
/** What a note that cut something says of it, so the agent never takes its own shortened copy for the thing itself. */
export const NOTE_CUT = 'Where it says "more characters" or "left out here", only this note is shortened: what was read or written then was whole. When you need a part that is missing here, look it up again, a file by reading it, and say so when you cannot; never say that the file or the earlier answer ended there.';
/** A context note's first line, by which a harness finds it in what the session already holds. */
export const NOTE_HEAD = "[Context] This conversation began in an earlier session of yours, which this one does not hold. What was said and done so far:";

/** Each line of `text` set in, under the note line it belongs to. */
export const indentNoted = (text: string) => text.split("\n").map((line) => `    ${line}`).join("\n");
/** A tool's recorded output as text: its text, never the bytes of an image it returned. */
const outputText = (output: unknown): string => {
  if (typeof output === "string") return output;
  const text = (output as { text?: unknown } | null)?.text;
  return typeof text === "string" ? text : (JSON.stringify(output) ?? String(output));
};

/** The conversation before the open turn (all of it with none open), as a new session of the agent reads it: each user
 *  message, each answer and each call of ours with its input and how it ended (its result, or its error), each cut to a
 *  bound (NOTE_INPUT_CHARS, NOTE_RESULT_CHARS) that says how much was left out; an answer whose turn did not end
 *  completed is marked (NOTE_UNFINISHED). The inputs and results are quoted as
 *  the session's records hold them, as the kernel's recovery note quotes them. Empty when there is none. */
export function contextNote(state: SessionState, crosses?: CutSpan): string | undefined {
  const since = openTurn(state)?.since;
  const lines: { at: number; line: string }[] = [];
  state.effectOrder.forEach((effect, at) => {
    if (since !== undefined && at > since) return;
    if (effect.name.startsWith("tool.")) {
      const callId = effect.key.slice("tool:".length);
      const head = `- ${effect.name.slice("tool.".length)}(${clip(JSON.stringify(effect.input ?? {}) ?? "{}", NOTE_INPUT_CHARS, crosses)}), call ${callId}:`;
      const line =
        effect.status === "completed"
          ? `${head} completed. Its result:\n${indentNoted(clipAnswer(state, callId, effect.output, outputText(effect.output), NOTE_RESULT_CHARS, crosses))}`
          : effect.status === "failed" && !effect.error?.interrupted
            ? `${head} failed: ${clipAnswer(state, callId, undefined, effect.error?.message || "the tool failed with no message", NOTE_RESULT_CHARS, crosses).replace(/\n/g, "\n    ")}`
            : effect.status === "failed"
              ? `${head} interrupted before it reported a result; it may have taken effect.`
              : `${head} never ended; it may have taken effect.`;
      lines.push({ at, line });
      return;
    }
    if (effect.placed.length === 0 || effect.name === "chaos") return;
    for (const id of effect.placed) {
      const submission = state.submissions.find((s) => s.id === id);
      if (!submission?.text || (submission.kind !== "prompt" && submission.kind !== "followUp" && submission.kind !== "steer")) continue;
      lines.push({ at, line: `- user: ${clip(submission.text, 2000, crosses).replace(/\n/g, "\n  ")}` });
    }
  });
  const records = transcriptOf(state);
  // The host's own notes (SessionIO.hostNotes), the open turn's too: a new session has them from nowhere else.
  for (const { at, data } of records)
    if (data?.type === "message" && data.role === "user" && data.synthetic === HOST_NOTE) lines.push({ at, line: `- ${data.text.replace(/\n/g, "\n  ")}` });
  // The last answer told, until its turn's end is read.
  let answer: { line: string } | undefined;
  for (const record of records) {
    if (since !== undefined && record.at > since) continue;
    const entry = record.data;
    if (entry?.type === "turn") {
      if (answer && entry.status !== "completed") answer.line += `\n  ${NOTE_UNFINISHED}`;
      answer = undefined;
    } else if (entry?.type === "message" && entry.role === "assistant" && entry.text) {
      const told = { at: record.at, line: `- assistant: ${clip(entry.text, 2000, crosses).replace(/\n/g, "\n  ")}` };
      lines.push(told);
      answer = told;
    }
  }
  if (lines.length === 0) return undefined;
  lines.sort((a, b) => a.at - b.at);
  // The first message, mostly the task itself, and the newest of the rest, up to NOTE_BYTES in all.
  const first = lines.shift()!;
  let from = lines.length;
  for (let bytes = Buffer.byteLength(first.line); from > 0 && (bytes += Buffer.byteLength(lines[from - 1]!.line) + 1) <= NOTE_BYTES; from -= 1);
  const told = [first.line, ...(from > 0 ? [`- (the ${from} messages and calls after it are left out here)`] : []), ...lines.slice(from).map((l) => l.line)];
  const cut = from > 0 || told.some((line) => /… \[\d+ more characters\]/.test(line));
  return [
    NOTE_HEAD,
    ...told,
    "",
    ...(cut ? [NOTE_CUT] : []),
    "Carry on from there.",
  ].join("\n");
}
