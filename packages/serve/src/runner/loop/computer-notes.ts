// The server's notes to the model, as the conversation holds them: that an earlier claim's computer was
// replaced, how far this one reaches, where the run's files are, which background command a person stopped there, and
// what the model had written of an answer that a stop cut. Each is said once and stays where it was said, so
// every later request holds it at the same place and a summary reads it like any other message. The server writes its row
// (COMPUTER_NOTE) with it. On pi the row itself is the message; a CLI is handed the words beside its next message
// (SessionIO.hostNotes) and the row is written then.
import { stoppedLine } from "@parcha/agentrun-kernel/kernel";
import { SERVER_NOTE_LABEL } from "@parcha/agentrun-kernel/kernel/cap";
import { STOPPED_ANSWER } from "@parcha/agentrun-kernel/process";
import { COMPUTER_NOTE, HOST_PHASE, REQUEST_STARTED } from "../../timeline/index.js";
import { HELD_FOR_CLIENTS, HOLD_TURN, KINDS } from "../journal-kinds.js";
import { backgroundIn, commandLine, idOfKey, lasted, type StoppedData } from "./background-ended.js";

/** What this pass's spec says of the run's computer (adapter-loop.ts HarnessRunSpec). */
export interface ComputerNotesOf {
  readonly missed?: { commands: string[]; words: string }[];
  readonly computerNote?: string;
  readonly computerReachNote?: string;
  readonly computerFilesNote?: string;
}

/** One note: its words as the model reads them, and which it is (the replaced computer's has no field; a stopped command's
 *  names its key, as one lost with its computer does; a stopped answer's, the entry that says it was stopped).
 *  `line`: said as it is, as a CLI's session says it. */
export interface ComputerNote { readonly commands?: string[]; readonly words: string; readonly reach?: true; readonly files?: true; readonly stopped?: string; readonly lost?: string; readonly answer?: number; readonly line?: true }

/** A person's stop of a background command: the person knows of it, so it asks no turn of its own. */
export const stoppedNote = ({ key, ranMs }: StoppedData): ComputerNote =>
  ({ words: `${SERVER_NOTE_LABEL}background process ${idOfKey(key)} was stopped by the person at the terminal. It ran ${lasted(ranMs)}.`, stopped: key });

/** A background command that stopped with its computer: said beside the message that says the computer was replaced, so it
 *  asks no turn of its own, which would answer it after the job's answer. */
export const lostNote = ({ key, command }: { readonly key: string; readonly command: string }, redact: (text: string) => string): ComputerNote =>
  ({ words: `${SERVER_NOTE_LABEL}background process ${idOfKey(key)} ended: its computer was lost. Command: ${commandLine(command, redact).replace(MARKS, "&lt;")}. Its output outside the run's folder is gone.`, lost: key });

interface Row { readonly id?: number; readonly kind: string; readonly data?: unknown; readonly model?: readonly unknown[] }
interface NoteData { readonly words?: unknown; readonly reach?: unknown; readonly files?: unknown; readonly placed?: unknown; readonly answered?: unknown; readonly answer?: unknown }

/** The most a note quotes of a stopped answer's beginning and of its end: what a person answers to is mostly the end. */
const ANSWER_HEAD_CHARS = 1_000;
const ANSWER_TAIL_CHARS = 3_000;

/** `text`, a longer one with its middle left out and how much of it said, never cut through a surrogate pair. */
function shortened(text: string): string {
  if (text.length <= ANSWER_HEAD_CHARS + ANSWER_TAIL_CHARS) return text;
  const inPair = (at: number): boolean => (text.codePointAt(at - 1) ?? 0) > 0xffff;
  const head = ANSWER_HEAD_CHARS - (inPair(ANSWER_HEAD_CHARS) ? 1 : 0);
  const from = text.length - ANSWER_TAIL_CHARS;
  const tail = from + (inPair(from) ? 1 : 0);
  return `${text.slice(0, head)}\n\n[... ${(tail - head).toLocaleString("en-US")} characters left out here ...]\n\n${text.slice(tail)}`;
}

/** The marks around the quote, in any spelling, as text: an answer that holds one ends neither the quote nor the note. */
const MARKS = /<(?=\s*(?:\/\s*)?(?:stopped-answer|system-reminder))/gi;

/** The note of the answer `text` that a stop cut, `answer` the entry that says so: none with nothing written, or once the
 *  conversation holds it. It names a person only where one sent the stop (`byPerson`). `redact` cuts the whole text before
 *  it is shortened, so no cut parts a held value. */
function answerNote(entries: readonly Row[], answer: number, text: string, redact: (text: string) => string, byPerson: boolean): ComputerNote | undefined {
  if (!text.trim() || entries.some((entry) => entry.kind === COMPUTER_NOTE && (entry.data as NoteData | undefined)?.answer === answer)) return undefined;
  return { words: `${SERVER_NOTE_LABEL}${byPerson ? "the person stopped your answer" : "your answer was stopped"} while you were writing it, and the conversation above does not hold it. What you had written until then, in your own words:\n\n${STOPPED_ANSWER}\n${shortened(redact(text)).replace(MARKS, "&lt;")}\n</stopped-answer>`, answer };
}

/** A CLI's turns over the record on the root's `entries` that said or did anything, oldest first: `at`, the entry that says
 *  how it ended; `after`, the end of the turn before it (0: none); `text`, where a stop ended it, what its model had written
 *  since its last call or message, else none; `byPerson`, a person sent that stop. A turn with neither (a message stopped
 *  before the model was asked) is no turn here. */
function workedTurns(entries: readonly Row[]): { readonly at: number; readonly after: number; readonly text: string; readonly byPerson: boolean }[] {
  let said = "";
  let worked = false;
  let after = 0;
  const turns: { at: number; after: number; text: string; byPerson: boolean }[] = [];
  for (const { id, kind, data } of entries) {
    const { role, text, byPerson, byOthers } = (data ?? {}) as { role?: unknown; text?: unknown; byPerson?: unknown; byOthers?: unknown };
    if (kind === KINDS.message && role === "model") [said, worked] = [said + String(text ?? ""), true];
    else if (kind === KINDS.callStart || kind === KINDS.callEnd) [said, worked] = ["", true];
    else if (kind === KINDS.turnStart || kind === KINDS.message || kind === KINDS.input) said = "";
    else if (kind === KINDS.turnEnd && id !== undefined) {
      if (worked) {
        turns.push({ at: id, after, text: byPerson === true ? said : "", byPerson: byOthers !== true });
        [said, worked] = ["", false];
      }
      after = id;
    }
  }
  return turns;
}

/** A CLI's stopped answer the model has not been told: that of the newest turn that said or did anything (workedTurns). */
export function cliStoppedAnswer(entries: readonly Row[], redact: (text: string) => string): ComputerNote | undefined {
  const newest = workedTurns(entries).at(-1);
  return newest && answerNote(entries, newest.at, newest.text, redact, newest.byPerson);
}

/** Every answer a stop cut while a CLI wrote it, oldest first (workedTurns). */
export const cliStoppedTurns = (entries: readonly Row[]) => workedTurns(entries).filter(({ text }) => text.trim() !== "");

/** Each of `turns` with the submission it began with, by the session's own records (`sessions`: the entries of its
 *  conversations): the first one placed, or carried again by a recovery, between the end of the turn before and its own.
 *  A turn with none is left out. */
export function openedBy<T extends { readonly at: number; readonly after: number }>(turns: readonly T[], sessions: readonly Row[]): (T & { readonly submission: string })[] {
  const placed = sessions.flatMap(({ id, kind, data }) => {
    const effect = (kind === "kernel.start" ? data : undefined) as { name?: unknown; input?: { ids?: readonly unknown[] } } | undefined;
    const first = effect?.name === "place" || effect?.name === "covers" ? effect.input?.ids?.[0] : undefined;
    return id !== undefined && typeof first === "string" ? [{ id, first }] : [];
  }).sort((one, other) => one.id - other.id);
  return turns.flatMap((turn) => {
    const opener = placed.find(({ id }) => id > turn.after && id < turn.at);
    return opener ? [{ ...turn, submission: opener.first }] : [];
  });
}

/** Said where a person stopped a turn between two of its steps. */
const STOPPED_WORK = "(The person stopped the work above here.)";

/** Whether a turn's end stands before the row at `at`, with nothing of a turn between the two. */
const endsAt = (entries: readonly Row[], at: number): boolean =>
  entries.slice(0, at).findLast(({ kind }) => kind === KINDS.turnEnd || kind === KINDS.input || kind === REQUEST_STARTED || kind.startsWith("pi."))?.kind === KINDS.turnEnd;

/** pi's, asked as a stop ends its turn, over that turn's rows from the newest back: the answer the stop cut (pi keeps
 *  what was written and leaves it out of its next request). With none, where a person stopped it (`byPerson`): that no
 *  work began on the messages after its last step, or that the work ends here. A cut call's result says so itself. */
export function piStoppedAnswer(entries: readonly Row[], redact: (text: string) => string, byPerson = false): ComputerNote | undefined {
  let [messages, asked, cutCall, late, over, requested] = [0, false, false, false, false, false];
  let newest: number | undefined;
  for (const [at, { id, kind, data, model }] of [...entries.entries()].reverse()) {
    const { status, summary, requestId, answer, diagnostics } = (data ?? {}) as { status?: unknown; summary?: unknown; requestId?: unknown; answer?: unknown; diagnostics?: readonly { code?: unknown }[] };
    // The stop's own row, written as it was pressed: ahead of the turn's end. A message between the two is the next turn's.
    // An earlier turn's row has that turn's end before it, or a request of a later turn after it. One with its line is told.
    if (kind === HOST_PHASE && summary === HELD_FOR_CLIENTS && over && !model && (messages === 0 || (!requested && !endsAt(entries, at)))) {
      [late, messages] = [late || messages > 0, 0];
      continue;
    }
    if (kind === KINDS.end || kind === HOLD_TURN || (kind === HOST_PHASE && summary === HELD_FOR_CLIENTS) || (kind === COMPUTER_NOTE && answer !== undefined)) break;
    // A message no person typed counts too, but not the job as a learned workflow took it (an input with no request id).
    if (kind === "pi.user" || (kind === KINDS.input && requestId !== undefined)) [messages, asked, newest] = [messages + 1, false, newest ?? id];
    // The end of the turn before, this one's read already.
    else if (kind === KINDS.turnEnd && over && messages > 0) break;
    else if (kind === REQUEST_STARTED || (kind === KINDS.turnEnd && status === "interrupted")) {
      // A message after either one came as the turn was ending: it is the next turn's, and a line after it would be on that.
      [late, messages, over] = [late || messages > 0, 0, over || kind === KINDS.turnEnd];
      asked ||= kind === REQUEST_STARTED;
      requested ||= asked;
    } else if (kind === KINDS.turnEnd) break;
    else if (kind === "pi.tool-result") [newest, cutCall] = [newest ?? id, cutCall || diagnostics?.some(({ code }) => code === "aborted") === true];
    else if (kind === "pi.assistant") {
      const { stopReason, content = [] } = (model?.[0] ?? {}) as { stopReason?: unknown; content?: readonly { type?: unknown; text?: unknown }[] };
      const text = content.map((part) => (part.type === "text" ? String(part.text ?? "") : "")).join("");
      if (stopReason === "aborted" && !asked && id !== undefined && text.trim()) return answerNote(entries, id, text, redact, byPerson);
      if (messages > 0 || !UNANSWERED_STOPS.has(stopReason)) break;
    }
  }
  if (!byPerson || late || cutCall || newest === undefined) return undefined;
  return { words: messages > 0 ? stoppedLine(messages) : STOPPED_WORK, answer: newest, line: true };
}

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
    ...(spec.missed ?? []).filter(note => note.commands.some(key => !told.has(key))).map(note =>
      ({ ...note, words: SERVER_NOTE_LABEL + note.words.replace(MARKS, "&lt;") })),
    ...[...stopped.values()].filter(({ key }) => !told.has(key)).map(stoppedNote),
  ];
}

/** The server's row for `note`, now in the conversation; `answered`: the model had spoken to it before the row was written.
 *  A stopped answer's row has no words, so the Timeline shows none: the person has read that answer. */
export const computerNoteRow = ({ words, reach, files, stopped, lost, answer, commands }: ComputerNote, answered = false) => ({
  kind: COMPUTER_NOTE,
  data: { ...(commands ? { commands } : {}), ...(answer === undefined ? { words: rowWords(words) } : { answer }), placed: true as const, ...(answered ? { answered: true as const } : {}), ...(reach ? { reach } : {}), ...(files ? { files } : {}), ...(stopped ? { stopped } : {}), ...(lost ? { lost } : {}) },
});

/** pi's row for `note`: the row and the user message its model reads, in one entry. */
export const piComputerNote = (note: ComputerNote, at: number) => ({
  ...computerNoteRow(note),
  model: [{ role: "user" as const, content: [{ type: "text" as const, text: note.line ? note.words : `<system-reminder>${note.words}</system-reminder>` }], timestamp: at }],
});
