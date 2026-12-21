import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { EntryRecord as Entry } from "@earendil-works/pi-durable";
import { reportedTurns } from "@parcha/agentrun-kernel";
import { isDeepStrictEqual } from "node:util";
import type { RunAttemptRow, Store } from "../store/store.js";
import { rawConversations } from "./journal-reader.js";

export const falSubmit = (tool?: string) => tool === "fal.submit_jobs" || tool === "fal.submit_jobs.single" || tool === "fal.submit_job.single";

// Built-in and host-rated steps name their provider. A metered MCP submit
// keeps its server's own billing name and carries the meter's tool marker.
export function isFalBooking(chargedBy?: string, tool?: string) {
  return chargedBy === "fal" || falSubmit(tool);
}

type Reader = Partial<Pick<Store, "runs" | "readJournal" | "runAttempts">>;
type Group = {
  readonly raw: readonly Entry[];
  readonly state: "missing" | "single" | "retry" | "conflict";
  readonly canonical?: Entry;
};

const data = (e: Entry) => (e.data ?? {}) as {
  turn?: number; ledgerId?: string; paid?: boolean; hold?: boolean; charged_by?: string; tool?: string;
};

// A later reader can prove an earlier writer's retries. Empty claims can
// share a boundary, in which case the last one owns the next entry.
function writers(store: Reader, runId: string) {
  let attempts: Promise<RunAttemptRow[]> | undefined;
  return async (entry: Entry) => {
    if (!store.runAttempts || !Number.isSafeInteger(entry.id) || entry.id <= 0) return;
    attempts ??= store.runAttempts.forRun(runId).then(rows =>
      rows.every((a, i) => a.runId === runId && Number.isSafeInteger(a.epoch) && a.epoch > 0 &&
        Number.isSafeInteger(a.journalFrom) && a.journalFrom > 0 &&
        (!i || (rows[i - 1]!.epoch < a.epoch && rows[i - 1]!.journalFrom <= a.journalFrom))) ? rows : []);
    return (await attempts).findLast(a => a.journalFrom <= entry.id);
  };
}

// Compare the entire stored payload before reportedTurns can replace the
// first copy. Only the booking time may differ on a retried append.
function payload(entry: Entry) {
  const { at: _at, ...rest } = entry.data as Record<string, unknown>;
  return rest;
}

async function provenRetry(raw: Entry[], copies: Entry[], starts: Map<string, Entry[]>, attemptFor: ReturnType<typeof writers>) {
  const requests = raw.filter(e => e.kind === "runner.request");
  const start = requests[0];
  if (!start || requests.length !== 1) return false;
  const request = data(start);
  const id = request.ledgerId;
  if (request.paid !== true || request.hold || !isFalBooking(request.charged_by, request.tool) ||
      typeof id !== "string" || !id || starts.get(id)?.length !== 1) return false;
  const owner = await attemptFor(start);
  if (!owner) return false;
  const first = payload(copies[0]!);
  let previous = start.id;
  for (const copy of copies) {
    if (copy.id <= previous || (await attemptFor(copy))?.epoch !== owner.epoch ||
        !isDeepStrictEqual(first, payload(copy))) return false;
    previous = copy.id;
  }
  return true;
}

/** One position-fenced read for a receipt decision. A retry proves only
 *  that one turn was appended twice. Keep every physical record for the
 *  caller's independent evidence checks, including answers in other sessions. */
export async function readReceiptJournal(store: Reader, runId: string) {
  const position = (await store.runs?.timelineActivity(runId))?.[0];
  if (position === undefined || !store.readJournal) return;
  const journal = store.readJournal(runId, { light: true, keep: 256 });
  const conversations: Entry[][] = [];
  const starts = new Map<string, Entry[]>();
  const groups = new Map<string, Entry[]>();
  const key = (conversation: number, turn: number) => conversation + ":" + turn;
  const add = (map: Map<string, Entry[]>, id: string, e: Entry) => {
    const seen = map.get(id);
    if (seen) seen.push(e);
    else map.set(id, [e]);
  };
  for await (const records of rawConversations(journal, BACKGROUND_CONTEXT)) {
    conversations.push(records);
    for (const e of records) {
      if (!e.kind.startsWith("runner.")) continue;
      const { turn, ledgerId } = data(e);
      if (e.kind === "runner.request" && ledgerId) add(starts, ledgerId, e);
      if (turn !== undefined && Number.isSafeInteger(turn) && turn > 0) add(groups, key(e.conversationId, turn), e);
    }
  }

  const attemptFor = writers(store, runId);
  const classified = new Map<string, Group>();
  const retries = new Set<Entry>();
  for (const [id, raw] of groups) {
    const copies = raw.filter(e => e.kind === "runner.turn");
    const canonical = copies[0];
    if (!canonical) classified.set(id, { raw, state: "missing" });
    else if (copies.length === 1) classified.set(id, { raw, state: "single", canonical });
    else if (await provenRetry(raw, copies, starts, attemptFor)) {
      for (const copy of copies.slice(1)) retries.add(copy);
      classified.set(id, { raw, state: "retry", canonical });
    } else classified.set(id, { raw, state: "conflict" });
  }

  return {
    position,
    rawEntries: conversations.flat(),
    entries: conversations.flatMap(records => reportedTurns(records.filter(e => !retries.has(e)))),
    startsByLedger: (ledgerId: string): readonly Entry[] => starts.get(ledgerId) ?? [],
    group: (conversation: number, turn: number): Group => classified.get(key(conversation, turn)) ?? { raw: [], state: "missing" },
    attemptFor,
  };
}
