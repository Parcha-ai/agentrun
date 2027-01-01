// The host's own words to the model (SessionIO.hostNotes), as a harness that keeps its own conversation holds them.
import { SERVER_NOTE_LABEL } from "../kernel/cap/wrap-up.js";
import type { TranscriptEntry } from "./records.js";

/** The `synthetic` of a host's note in the session's records. */
export const HOST_NOTE = "host";

/** A host's note in the session's records: the session's next conversation, if this one is lost, is given it from there. */
export const hostNoteEntry = (words: string): TranscriptEntry => ({ type: "message", role: "user", text: words, synthetic: HOST_NOTE });

/** A host's note as the model reads it: a block of its own beside the message, never the person's words. */
export const hostNoteText = (words: string): string => `<system-reminder>${words}</system-reminder>`;

/** What opens the quote in the host's note of an answer a person stopped half written. No other note holds it. */
export const STOPPED_ANSWER = "<stopped-answer>";

/** How the blocks begin that are not the person's: a host's note, and the harness's own account of an interruption
 *  (recoverySystemNote and the note on sub-agents, in the Claude harness). */
const NOTE_HEADS = [SERVER_NOTE_LABEL, "The harness, not the user, adds this about the "].map((head) => `<system-reminder>${head}`);

/** A user message's `content` without the notes before it, as the person sent it: what a client is shown. The last block is
 *  the person's, whatever it begins with. */
export function withoutHostNotes(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  const isNote = (block: { type?: unknown; text?: unknown } | null) => block?.type === "text" && typeof block.text === "string" && NOTE_HEADS.some((head) => (block.text as string).startsWith(head));
  const rest = content.filter((block, at) => at === content.length - 1 || !isNote(block));
  if (rest.length === content.length) return content;
  const only = rest.length === 1 ? (rest[0] as { type?: unknown; text?: unknown }) : undefined;
  return only?.type === "text" ? only.text : rest;
}
