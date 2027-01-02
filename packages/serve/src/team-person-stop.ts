// A turn a person stopped, as the store keeps it, and whether that person has written since. While they have not, their
// run takes nothing from its team. The team tool, the engine that delivers the team's messages, the runner that hands
// them to the run and the lead's list all ask here.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, EntryRecord } from "@earendil-works/pi-durable";
import { KINDS, type TurnRecordData } from "./runner/journal-kinds.js";
import { newestRootEntryId } from "./runner/journal-reader.js";
import { isHeldRow, turnStoppedByPerson } from "./runner/loop/cli-record.js";
import { UNANSWERED_STOPS } from "./runner/loop/computer-notes.js";
import { endedReason, type Command, type Store } from "./store/index.js";
import type { JournalReads } from "./store/store.js";
import { HOST_PHASE } from "./timeline/index.js";
import { originOf } from "./timeline/origin.js";

export type PersonStop = {
  /** When the newest of the person's stops was given: a team's message sent by then was waiting at it, and opens no turn,
   *  whatever the person has written since. */
  readonly at: number;
  /** The newest stop the person has not written after: its own mark, `escaped` where it was their Esc, and `cancelled`
   *  where it was their cancel, after which the run takes no message of theirs either. Absent once they have written. */
  readonly stands?: { readonly mark: string; readonly cancelled: boolean; readonly escaped: boolean };
};

type Body = { origin?: unknown; feedback?: unknown; by_team?: unknown; pause?: unknown; went_on?: unknown } | null;

/** A message the person wrote, not refused: from the page, a terminal or their host. */
const written = (row: Command): boolean => {
  const body = row.body as Body;
  return row.kind === "steer" && row.refused === null && originOf(body?.origin) === undefined && body?.feedback === undefined;
};

/** A person's stop or cancel: never their team's (team.ts BY_TEAM) nor their host's pause (host-pause.ts). One that found
 *  its turn over counts (store/sqlite/store.ts stopKeyWait, and the end that refuses what is left). */
const stop = (row: Command): boolean => {
  if (row.kind !== "stop" && row.kind !== "cancel") return false;
  const body = row.body as Body;
  return body?.by_team !== true && body?.pause === undefined && (row.refused === null || row.refused === endedReason("stopped"));
};

/** What was last read of each run's Escs, by store: a journal only grows, so the next look reads what is new in it alone.
 *  A run that never had an Esc would else be read whole each time. */
const escsRead = new WeakMap<object, Map<string, { readonly through: number; readonly at?: number }>>();
const ESCS_KEPT = 1_000;
const PAGE = 50;

const escapedAtOf = (entry: EntryRecord): number | undefined =>
  entry.kind === KINDS.turnEnd || isHeldRow(entry) ? (entry.data as TurnRecordData | undefined)?.escapedAt : undefined;
/** The root's rows that an Esc's turn is read by (turnStoppedByPerson), pi's answers among them. */
const READ_BY = new Set<string>([KINDS.turnStart, KINDS.input, KINDS.turnEnd, KINDS.messageSending, KINDS.end, HOST_PHASE, "pi.user", "pi.assistant"]);

/** The rows of the run's root that READ_BY names, newest first, `at(0)` the newest. Read a page at a time, no further than
 *  what is asked for, and no page past the entry `since`. Of a model's answer its stop reason alone is kept. */
function newestRows(journal: Pick<JournalReads, "scanConversations" | "scanEntries">) {
  const rows: EntryRecord[] = [];
  let cursor: unknown;
  let root: ConversationId | undefined;
  let oldest = Infinity;
  let over = false;
  return async (index: number, since = 0): Promise<EntryRecord | undefined> => {
    if (root === undefined && !over) {
      const [first] = (await journal.scanConversations({ order: "ascending" } as never, 1, undefined, BACKGROUND_CONTEXT)).items;
      if (first) root = first.id as ConversationId;
      else over = true;
    }
    while (!over && rows.length <= index && oldest > since) {
      const page = await journal.scanEntries({ conversationId: root!, order: "descending" }, PAGE, cursor as never, BACKGROUND_CONTEXT);
      for (const entry of page.items) {
        oldest = Number(entry.id);
        if (READ_BY.has(entry.kind)) rows.push(entry.model ? { ...entry, model: entry.model.map((one) => ({ stopReason: (one as { stopReason?: unknown }).stopReason })) as never } : entry);
      }
      cursor = page.next;
      over = page.next === undefined;
    }
    return rows[index];
  };
}

/** Whether the press whose own row is `rows(index)` stopped its turn: "open" while that turn is not over. The rule is
 *  turnStoppedByPerson's, asked of the row's own turn as the record stood at that turn's end. */
async function lineStopped(rows: ReturnType<typeof newestRows>, index: number): Promise<boolean | "open"> {
  const line = (await rows(index))!;
  // The turn's rows before the press, oldest first: back to what opened it, which for pi is its newest message.
  const before: EntryRecord[] = [];
  let pi = false;
  for (let i = index + 1, message = false; ; i += 1) {
    const row = await rows(i);
    if (!row) break;
    before.push(row);
    pi ||= row.kind === "pi.user" || row.kind === "pi.assistant";
    message ||= row.kind === "pi.user" || row.kind === KINDS.input;
    if (row.kind === KINDS.turnStart || (pi && message)) break;
  }
  before.reverse();
  // A CLI's turn opens at its turn's start, and takes an input under way; pi's opens at its message.
  pi ||= !before.some(({ kind }) => kind === KINDS.turnStart);
  const opens = ({ kind }: EntryRecord): boolean => kind === KINDS.turnStart || kind === "pi.user" || (pi && kind === KINDS.input);
  // Its end may stand before the row, where the turn completed as the Esc was pressed.
  let end = before.slice(before.findLastIndex(opens) + 1).findLast(({ kind }) => kind === KINDS.turnEnd);
  let over = end !== undefined;
  const after: EntryRecord[] = [];
  for (let i = index - 1; i >= 0 && !over; i -= 1) {
    const row = (await rows(i))!;
    // The next turn's start, or the run's end: pi writes no end for a turn that completed.
    over = opens(row) || row.kind === KINDS.end;
    if (row.kind === KINDS.turnEnd) [end, over] = [row, true];
    if (!over || row === end) after.push(row);
  }
  const turn = [...before, line, ...after];
  // pi's turn whose newest message has a finished answer completed, whichever of the two stands first.
  const asked = pi ? turn.findLastIndex(({ kind }) => kind === "pi.user" || kind === KINDS.input) : -1;
  const answered = pi && turn.slice(asked + 1).some(({ kind, model }) => {
    const reason = (model?.[0] as { stopReason?: unknown } | undefined)?.stopReason;
    return kind === "pi.assistant" && reason !== "toolUse" && !UNANSWERED_STOPS.has(reason);
  });
  if (answered || (end?.data as TurnRecordData | undefined)?.status === "failed") return false;
  return over ? turnStoppedByPerson(turn) : "open";
}

/** When the newest Esc that cut a turn of run `runId` was pressed (`at`): kept on that turn's end, or, where the end was
 *  written by a claim that did not see the press, on the row the press wrote. `open`: a newer press whose turn is not over
 *  yet, so that whether it completed is not known. */
async function newestEsc(store: Pick<Store, "readJournal">, runId: string): Promise<{ readonly at?: number; readonly open: boolean }> {
  const journal = store.readJournal(runId);
  const kept = escsRead.get(store) ?? new Map<string, { readonly through: number; readonly at?: number }>();
  escsRead.set(store, kept);
  const known = kept.get(runId);
  // Read first: what is written during the look is read again by the next.
  let through = await newestRootEntryId(journal, BACKGROUND_CONTEXT);
  if (known && known.through === through) return { ...(known.at === undefined ? {} : { at: known.at }), open: false };
  const rows = newestRows(journal);
  let at = known?.at;
  let open = false;
  const since = known?.through ?? 0;
  for (let i = 0; ; i += 1) {
    const row = await rows(i, since);
    if (!row || Number(row.id) <= since) break;
    const pressed = escapedAtOf(row);
    if (pressed === undefined) continue;
    const stopped = row.kind === KINDS.turnEnd || (await lineStopped(rows, i));
    if (stopped === true) {
      at = pressed;
      break;
    }
    // Looked at again by the next: nothing of it is kept before its turn is over.
    if (stopped === "open") [open, through] = [true, Math.min(through, Number(row.id) - 1)];
  }
  if (kept.size >= ESCS_KEPT) kept.clear();
  kept.set(runId, { through, ...(at === undefined ? {} : { at }) });
  return { ...(at === undefined ? {} : { at }), open };
}

/** The person's stops of run `runId`: undefined where they never stopped a turn of it. A Stop is a command row; an Esc
 *  writes none, and is read off the record of the turn it cut (TurnRecordData.escapedAt). */
export async function personStopOf(store: Pick<Store, "commands" | "readJournal">, runId: string): Promise<PersonStop | undefined> {
  const commands = await store.commands(runId, 0);
  const wrote = commands.filter(written);
  const stops = commands.filter(stop).map((row) => {
    // A message of theirs sent after it, or one that waited as it ended the turn and ran next (`went_on`).
    const answered = wrote.some((one) => one.id > row.id || ((row.body as Body)?.went_on === true && (one.takenAt === null || one.takenAt >= (row.takenAt ?? row.createdAt))));
    return { at: row.createdAt, mark: `stop ${row.id}`, cancelled: row.kind === "cancel", escaped: false, answered };
  });
  const { at: escaped } = await newestEsc(store, runId);
  // Sent after the Esc, or still waiting then: the run's next turn.
  if (escaped !== undefined) stops.push({ at: escaped, mark: `esc ${escaped}`, cancelled: false, escaped: true, answered: wrote.some((one) => one.takenAt === null || one.takenAt >= escaped) });
  if (stops.length === 0) return undefined;
  stops.sort((a, b) => a.at - b.at);
  const open = stops.filter((one) => !one.answered).at(-1);
  return { at: stops.at(-1)!.at, ...(open ? { stands: { mark: open.mark, cancelled: open.cancelled, escaped: open.escaped } } : {}) };
}

/** Whether a team's message sent to run `runId` at `sentAt` may not reach it: its person's stop stands, or came with the
 *  message still on its way. Nor may it while the turn of an Esc is not over: handed on then, it would go with that turn,
 *  so it is kept out, as the runner that saw the press keeps it out (adapter-loop.ts). */
export async function shutToTeam(store: Pick<Store, "commands" | "readJournal">, runId: string, sentAt: number): Promise<boolean> {
  // Asked first: a turn that ends meanwhile is then read as the stop it is by the next look.
  if ((await newestEsc(store, runId)).open) return true;
  const stopped = await personStopOf(store, runId);
  return stopped !== undefined && (stopped.stands !== undefined || sentAt <= stopped.at);
}
