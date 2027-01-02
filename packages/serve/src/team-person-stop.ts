// A turn a person stopped, as the store keeps it, and whether that person has written since. While they have not, their
// run takes nothing from its team. The team tool, the engine that delivers the team's messages, the runner that hands
// them to the run and the lead's list all ask here.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { KINDS, type TurnRecordData } from "./runner/journal-kinds.js";
import { newestRootEntryId, newestRootEntryOf } from "./runner/journal-reader.js";
import { endedReason, type Command, type Store } from "./store/index.js";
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

/** When the newest Esc that cut a turn of run `runId` was pressed. */
async function newestEsc(store: Pick<Store, "readJournal">, runId: string): Promise<number | undefined> {
  const journal = store.readJournal(runId);
  const kept = escsRead.get(store) ?? new Map<string, { readonly through: number; readonly at?: number }>();
  escsRead.set(store, kept);
  const known = kept.get(runId);
  // Read first: what is written during the look is read again by the next.
  const through = await newestRootEntryId(journal, BACKGROUND_CONTEXT);
  if (known && known.through === through) return known.at;
  const escapedAt = (entry: { readonly data?: unknown }) => (entry.data as TurnRecordData | undefined)?.escapedAt;
  const found = await newestRootEntryOf(journal, [KINDS.turnEnd], BACKGROUND_CONTEXT, (entry) => escapedAt(entry) !== undefined, known?.through);
  const at = found ? escapedAt(found) : known?.at;
  if (kept.size >= ESCS_KEPT) kept.clear();
  kept.set(runId, { through, ...(at === undefined ? {} : { at }) });
  return at;
}

/** The person's stops of run `runId`: undefined where they never stopped a turn of it. A Stop is a command row; an Esc is
 *  the end of the turn it cut (TurnRecordData.escapedAt), which writes none. */
export async function personStopOf(store: Pick<Store, "commands" | "readJournal">, runId: string): Promise<PersonStop | undefined> {
  const commands = await store.commands(runId, 0);
  const wrote = commands.filter(written);
  const stops = commands.filter(stop).map((row) => {
    // A message of theirs sent after it, or one that waited as it ended the turn and ran next (`went_on`).
    const answered = wrote.some((one) => one.id > row.id || ((row.body as Body)?.went_on === true && (one.takenAt === null || one.takenAt >= (row.takenAt ?? row.createdAt))));
    return { at: row.createdAt, mark: `stop ${row.id}`, cancelled: row.kind === "cancel", escaped: false, answered };
  });
  const escaped = await newestEsc(store, runId);
  // Sent after the Esc, or still waiting then: the run's next turn.
  if (escaped !== undefined) stops.push({ at: escaped, mark: `esc ${escaped}`, cancelled: false, escaped: true, answered: wrote.some((one) => one.takenAt === null || one.takenAt >= escaped) });
  if (stops.length === 0) return undefined;
  stops.sort((a, b) => a.at - b.at);
  const open = stops.filter((one) => !one.answered).at(-1);
  return { at: stops.at(-1)!.at, ...(open ? { stands: { mark: open.mark, cancelled: open.cancelled, escaped: open.escaped } } : {}) };
}

/** Whether a team's message sent to run `runId` at `sentAt` may not reach it: its person's stop stands, or came with the
 *  message still on its way. */
export async function shutToTeam(store: Pick<Store, "commands" | "readJournal">, runId: string, sentAt: number): Promise<boolean> {
  const stopped = await personStopOf(store, runId);
  return stopped !== undefined && (stopped.stands !== undefined || sentAt <= stopped.at);
}
