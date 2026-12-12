// A look-back keeps the job's end before it asks anything. A resumed
// claim uses that same end, including its time and any CLI error answer.
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { type ConversationId, type EntryId, type EntryRecord, type Harness, ROOT_CONVERSATION_ID, type SubmissionRecord } from "@earendil-works/pi-durable";
import { REFLECT_PREFIX } from "../end-of-run.js";
import { jobEndOpen } from "../feedback-round.js";
import { type EndData, type JobEndData, KINDS } from "../journal-kinds.js";
import type { EndOfRunKept, EndOfRunTurn, Journal, LoopDeps } from "../loop-contract.js";
import { entriesOf } from "../loop.js";

type Redactor = Pick<LoopDeps, "redact">;

/** A feedback steer supplies the time of the end it reopens. An ordinary
 *  job supplies the time it finished. Both write the same root entry. */
export function jobEndEntry(data: EndData, failedWith: string | undefined, endedAt: number, deps: Redactor) {
  const end = data.summary !== undefined ? { ...data, summary: deps.redact(data.summary) } : data;
  const kept: JobEndData = { end, ...(failedWith !== undefined ? { failedWith } : {}), endedAt };
  return { kind: KINDS.jobEnd, data: kept as unknown as JsonValue };
}

interface Job {
  readonly step: EndOfRunTurn | undefined;
  readonly data: EndData;
  readonly failedWith: string | undefined;
  readonly now: () => number;
  readonly deps: Redactor;
}

/** Only a job with an end step needs a saved end. Read the clock once
 *  before the commit and return that time only after the entry lands. */
export async function keepJobEnd(on: Harness, root: ConversationId, context: Context, job: Job): Promise<number | undefined> {
  if (!job.step) return undefined;
  const { data, failedWith, now, deps } = job;
  const endedAt = now();
  const entry = jobEndEntry(data, failedWith, endedAt, deps);
  await on.commit((tx) => tx.appendEntry(root, entry), context);
  return endedAt;
}

/** A follow-up can leave several job ends on one root, in journal order. */
export async function jobEndKept(journal: Journal, root: ConversationId, context: Context): Promise<JobEndData> {
  const kept = (await entriesOf(journal, root, context)).findLast((entry) => entry.kind === KINDS.jobEnd);
  if (!kept) throw new Error("the end-of-run turn is open, but the job's end was never kept before it");
  return kept.data as unknown as JobEndData;
}

/** Only the newest root input can be the look-back Pi will resume. */
export function reflectionOpen(submissions: readonly SubmissionRecord[]): boolean {
  const last = submissions.findLast((one) => one.type === "input" && Number(one.conversationId) === Number(ROOT_CONVERSATION_ID));
  return last?.requestId?.startsWith(REFLECT_PREFIX) === true;
}

/** Either signal puts the session in learning mode. Only a kept job end
 *  rules out serving the workflow again. */
export function lookBackAtOpen(open: boolean, entries: readonly EntryRecord[] | undefined) {
  const jobKept = entries !== undefined && jobEndOpen(entries);
  return { jobKept, pending: open || jobKept };
}

export function keptBy(entry: EntryRecord | undefined): EndOfRunKept | undefined {
  const kept = (entry?.data as { kept?: unknown } | undefined)?.kept;
  return kept && typeof kept === "object" && !Array.isArray(kept) ? kept as EndOfRunKept : undefined;
}

/** Pi takes the first entry for this round, even if its snapshot is
 *  invalid. Its presence alone prevents a second write. */
export function firstPiKeep(entries: readonly EntryRecord[], requestId: string): EntryRecord | undefined {
  return entries.find((entry) => entry.kind === KINDS.endOfRunKept &&
    (entry.data as { requestId?: unknown } | undefined)?.requestId === requestId);
}

/** Replay one entry in the CLI record's existing scan. The last ask
 *  wins and the next job turn clears it without discarding its snapshot. */
export function replayCliAsk(
  entry: EntryRecord,
  askedAt: Map<string, EntryId>,
  askedKept: Map<string, EndOfRunKept>,
  lastAsked: string | undefined,
): string | undefined {
  const data = (entry.data ?? {}) as { role?: unknown; requestId?: unknown };
  if (entry.kind === KINDS.endOfRunTurn && data.role === "person" && typeof data.requestId === "string") {
    askedAt.set(data.requestId, entry.id as EntryId);
    const kept = keptBy(entry);
    if (kept) askedKept.set(data.requestId, kept);
    return data.requestId;
  }
  if (entry.kind === KINDS.turnStart || (entry.kind === KINDS.message && data.role === "person") || entry.kind === KINDS.input) return undefined;
  return lastAsked;
}
