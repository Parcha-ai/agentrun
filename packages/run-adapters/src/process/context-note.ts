// The conversation so far as a note, for a harness whose new session (or thread) stands in place of one that held it.
import type { SessionState } from "../kernel/index.js";
import { HOST_NOTE } from "./host-notes.js";
import { openTurn, transcriptOf } from "./records.js";
import type { CutSpan } from "../types.js";
import { clip, clipAnswer, cutPlace } from "./tools.js";

/** The most of an earlier call's input, and of its result or error, a context note quotes. */
export const NOTE_INPUT_CHARS = 1_000;
export const NOTE_RESULT_CHARS = 2_000;
/** The most bytes (UTF-8) a context note holds in all, its first entry and its newest kept: about 20,000 tokens of
 *  English, about 27,000 characters of Chinese or Japanese. It leaves room for the instructions, the tools and an answer
 *  in the smallest window of the models offered (128,000 tokens), and for the person's message beside it: Grok 2.0.25
 *  shows its model only the ends of a prompt of 100,000 bytes, without the newest of the note. */
export const NOTE_BYTES = 80_000;
/** Of those, the most the messages given take whole (wholeMessages): a longer one, or one past it, is quoted in part. */
export const NOTE_MESSAGE_BYTES = 40_000;
/** The most bytes of a line that says what is left out after an entry: at most one follows each entry kept. */
const NOTE_GAP_BYTES = 70;
/** The most bytes a message's line takes beside its text: what stands before it, its line end, and such a line after it. */
const NOTE_FRAME_BYTES = NOTE_GAP_BYTES + 60;

/** Which of `texts` (the messages a session was given, oldest first) are told again whole within `max` bytes (UTF-8), by
 *  their place: the first, mostly the task itself, and the newest, then the newer before the older. One of those two that
 *  has no room keeps its start, cut where no held value stands (`crosses`), and says what it lacks; any other that has none
 *  is not among them. `pad`: the bytes the caller sets before each further line of one, and `frame`: the bytes
 *  each takes beside its text, counted with it. */
export function wholeMessages(texts: readonly string[], max: number, crosses?: CutSpan, pad = 0, frame = 0): Map<number, string> {
  const bytes = (text: string) => frame + Buffer.byteLength(text, "utf8") + (pad ? pad * (text.split("\n").length - 1) : 0);
  /** The longest start of `text`, in whole characters, that takes `most` bytes. */
  const startOf = (text: string, most: number): string => {
    const buffer = Buffer.from(text, "utf8");
    const start = (end: number) => new TextDecoder().decode(buffer.subarray(0, end), { stream: true });
    let [fits, over] = [0, Math.max(0, Math.floor(most)) + 1];
    while (over - fits > 1) {
      const end = Math.floor((fits + over) / 2);
      if (bytes(start(end)) <= most) fits = end;
      else over = end;
    }
    return start(fits);
  };
  const told = new Map<number, string>();
  const newest = texts.length - 1;
  let room = max;
  for (const at of new Set(texts.length ? [0, ...texts.map((_, i) => newest - i)] : [])) {
    const text = texts[at]!;
    // The first leaves the newest its share, at most half.
    const most = at === 0 && newest > 0 ? room - Math.min(bytes(texts[newest]!), Math.floor(room / 2)) : room;
    if (bytes(text) <= most) told.set(at, text);
    else if (at === 0 || at === newest) {
      const start = text.slice(0, cutPlace(text, startOf(text, most).length, crosses));
      told.set(at, `${start}… [${text.length - start.length} more characters]`);
    } else continue;
    room -= Math.min(bytes(text), most);
  }
  return told;
}

/** Under an answer in the note whose turn did not end completed: it broke off, was stopped, or its turn failed after it. */
export const NOTE_UNFINISHED = "[this turn ended here, unfinished]";
/** What a note that cut something says of it, so the agent never takes its own shortened copy for the thing itself. */
export const NOTE_CUT = 'Where it says "more characters" or "left out here", only this note is shortened: what was read or written then was whole. When you need a part that is missing here, look it up again, a file by reading it, and say so when you cannot; never say that the file or the earlier answer ended there.';
/** Whose a message is, as the note names it: the user's own (their own trigger's too), what another trigger brought (an
 *  event, a run's news or wake), or the host's; the host's on a declined approval holds what the user said. */
export function writerOf(origin: { readonly [key: string]: unknown } | undefined): string {
  if (origin === undefined || origin.owner === true) return "user";
  if (origin.kind === "trigger") return "brought by a trigger, not the user's words";
  return origin.reason === "approval_declined" ? "from the host, with the user's answer in it" : "from the host, not the user's words";
}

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
 *  message (whole, up to NOTE_MESSAGE_BYTES in all: nothing else says it again), each answer and each call of ours with its input and how it ended (its result, or its error), each cut to a
 *  bound (NOTE_INPUT_CHARS, NOTE_RESULT_CHARS) that says how much was left out; an answer whose turn did not end
 *  completed is marked (NOTE_UNFINISHED). The inputs and results are quoted as
 *  the session's records hold them, as the kernel's recovery note quotes them. Empty when there is none. */
export function contextNote(state: SessionState, crosses?: CutSpan, max = NOTE_BYTES): string | undefined {
  const since = openTurn(state)?.since;
  const lines: { at: number; line: string; given?: true }[] = [];
  const given: { at: number; text: string; who: string }[] = [];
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
      given.push({ at, text: submission.text, who: writerOf(submission.origin) });
    }
  });
  const whole = wholeMessages(given.map((each) => each.text), Math.min(NOTE_MESSAGE_BYTES, max / 2), crosses, 2, NOTE_FRAME_BYTES);
  for (const [n, { at, text, who }] of given.entries())
    lines.push({ at, line: `- ${who}: ${(whole.get(n) ?? clip(text, 2000, crosses)).replace(/\n/g, "\n  ")}`, ...(whole.has(n) ? { given: true } : {}) });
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
  // The first line, the messages told whole, and the newest of the rest, up to `max` bytes in all.
  const size = (line: string) => Buffer.byteLength(line) + 1;
  const kept = (each: (typeof lines)[number], at: number) => at === 0 || each.given === true;
  let bytes = lines.reduce((sum, each, at) => sum + (kept(each, at) ? size(each.line) + NOTE_GAP_BYTES : 0), 0);
  let from = lines.length;
  for (; from > 1; from -= 1) {
    const each = lines[from - 1]!;
    if (!kept(each, from - 1) && (bytes += size(each.line)) > max) break;
  }
  const told: string[] = [];
  let left = 0;
  for (const [at, each] of lines.entries()) {
    if (at < from && !kept(each, at)) {
      left += 1;
      continue;
    }
    if (left > 0) told.push(left === 1 ? "- (the message or call after it is left out here)" : `- (the ${left} messages and calls after it are left out here)`);
    left = 0;
    told.push(each.line);
  }
  const cut = told.length < lines.length || told.some((line) => /… \[\d+ more characters\]/.test(line));
  return [
    NOTE_HEAD,
    ...told,
    "",
    ...(cut ? [NOTE_CUT] : []),
    "Carry on from there.",
  ].join("\n");
}
