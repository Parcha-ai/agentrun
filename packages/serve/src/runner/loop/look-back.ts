// A look-back keeps the job's end before it asks anything. A resumed
// claim uses that same end, including its time and any CLI error answer.
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import { type EndData, type JobEndData, KINDS } from "../journal-kinds.js";
import type { EndOfRunTurn, Journal, LoopDeps } from "../loop-contract.js";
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
