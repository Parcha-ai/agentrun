// The server's notes about the run's computer, as the conversation holds them: that an earlier claim's computer was
// replaced, how far this one reaches, where the run's files are, and which background command a person stopped there. Each is said once and stays where it was said, so
// every later request holds it at the same place and a summary reads it like any other message. The server writes its row
// (COMPUTER_NOTE) with it. On pi the row itself is the message; a CLI is handed the words beside its next message
// (SessionIO.hostNotes) and the row is written then.
import { SERVER_NOTE_LABEL } from "@parcha/agentrun-kernel/kernel/cap";
import { COMPUTER_NOTE } from "../../timeline/index.js";
import { KINDS } from "../journal-kinds.js";
import { backgroundIn, idOfKey, lasted, type StoppedData } from "./background-ended.js";

/** What this pass's spec says of the run's computer (adapter-loop.ts HarnessRunSpec). */
export interface ComputerNotesOf {
  readonly computerNote?: string;
  readonly computerReachNote?: string;
  readonly computerFilesNote?: string;
}

/** One note: its words as the model reads them, and which it is (the replaced computer's has no field; a stopped command's
 *  names its key). */
export interface ComputerNote { readonly words: string; readonly reach?: true; readonly files?: true; readonly stopped?: string }

/** A person's stop of a background command: the person knows of it, so it asks no turn of its own. */
export const stoppedNote = ({ key, ranMs }: StoppedData): ComputerNote =>
  ({ words: `${SERVER_NOTE_LABEL}background process ${idOfKey(key)} was stopped by the person at the terminal. It ran ${lasted(ranMs)}.`, stopped: key });

interface Row { readonly kind: string; readonly data?: unknown; readonly model?: readonly unknown[] }
interface NoteData { readonly words?: unknown; readonly reach?: unknown; readonly files?: unknown; readonly placed?: unknown; readonly answered?: unknown }

/** A note the model was told (it begins with SERVER_NOTE_LABEL) as the server's row for it says it: the words after the
 *  label, their first letter a capital, since the row is the server's already ("AgentRun: …", timeline.ts CAP_WRAPUP). */
export const rowWords = (told: string): string => {
  const words = told.startsWith(SERVER_NOTE_LABEL) ? told.slice(SERVER_NOTE_LABEL.length) : told;
  return words.charAt(0).toUpperCase() + words.slice(1);
};

// pi leaves assistant messages with these stop reasons out of its next request.
const UNANSWERED_STOPS = new Set<unknown>(["aborted", "error", "deferred"]);

const answered = ({ kind, data, model }: Row): boolean =>
  (kind === "pi.assistant" && !UNANSWERED_STOPS.has((model?.[0] as { stopReason?: unknown } | undefined)?.stopReason)) ||
  kind === KINDS.callStart ||
  (kind === KINDS.message && (data as { role?: unknown } | undefined)?.role === "model");

/** The notes still to be said, in order, over the root's `entries`. Where the computer reaches and where the files are:
 *  once in the run. The replaced computer's: at each new computer, unless the conversation already holds it with no
 *  answer of the model's after it (a claim that ended before its model answered, then another new computer). A row an
 *  older server wrote (not `placed`) was in one request only, so the conversation does not hold it. */
export function dueComputerNotes(spec: ComputerNotesOf, entries: readonly Row[]): ComputerNote[] {
  const said = entries.flatMap((entry, at) => (entry.kind === COMPUTER_NOTE ? [{ at, data: (entry.data ?? {}) as NoteData }] : []));
  const stands = (words: string): boolean => {
    const last = said.findLast(({ data }) => data.placed === true && data.words === rowWords(words));
    return last !== undefined && last.data.answered !== true && !entries.slice(last.at + 1).some(answered);
  };
  const { computerNote, computerReachNote, computerFilesNote } = spec;
  const { stopped, told } = backgroundIn(entries);
  return [
    ...(computerNote !== undefined && !stands(computerNote) ? [{ words: computerNote }] : []),
    ...(computerReachNote !== undefined && !said.some(({ data }) => data.reach === true) ? [{ words: computerReachNote, reach: true as const }] : []),
    ...(computerFilesNote !== undefined && !said.some(({ data }) => data.files === true) ? [{ words: computerFilesNote, files: true as const }] : []),
    ...[...stopped.values()].filter(({ key }) => !told.has(key)).map(stoppedNote),
  ];
}

/** The server's row for `note`, now in the conversation; `answered`: the model had spoken to it before the row was written. */
export const computerNoteRow = ({ words, reach, files, stopped }: ComputerNote, answered = false) => ({
  kind: COMPUTER_NOTE,
  data: { words: rowWords(words), placed: true as const, ...(answered ? { answered: true as const } : {}), ...(reach ? { reach } : {}), ...(files ? { files } : {}), ...(stopped ? { stopped } : {}) },
});

/** pi's row for `note`: the row and the user message its model reads, in one entry. */
export const piComputerNote = (note: ComputerNote, at: number) => ({
  ...computerNoteRow(note),
  model: [{ role: "user" as const, content: [{ type: "text" as const, text: `<system-reminder>${note.words}</system-reminder>` }], timestamp: at }],
});
