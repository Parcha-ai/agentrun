// A look-back keeps the job's end before it asks anything. A resumed
// claim uses that same end, including its time and any CLI error answer.
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { type Conversation, type ConversationId, type EntryId, type EntryRecord, type Harness, ROOT_CONVERSATION_ID, type SubmissionRecord } from "@earendil-works/pi-durable";
import { REFLECT_PREFIX, reflectRequestId } from "../end-of-run.js";
import { jobEndOpen } from "../feedback-round.js";
import { type EndData, type JobEndData, KINDS } from "../journal-kinds.js";
import type { AlsoRow, Claim, EndOfRunAnswer, EndOfRunKept, EndOfRunTurn, Journal, LoopDeps, StopReason } from "../loop-contract.js";
import { CUT_STEP_MS, entriesOf } from "../loop.js";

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

function keptBy(entry: EntryRecord | undefined): EndOfRunKept | undefined {
  const kept = (entry?.data as { kept?: unknown } | undefined)?.kept;
  return kept && typeof kept === "object" && !Array.isArray(kept) ? kept as EndOfRunKept : undefined;
}

/** Pi takes the first entry for this round, even if its snapshot is
 *  invalid. Its presence alone prevents a second write. */
function firstPiKeep(entries: readonly EntryRecord[], requestId: string): EntryRecord | undefined {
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

type Step = Parameters<EndOfRunTurn>[0];
export type AskOptions = Parameters<Step["ask"]>[1];
type Spec = { readonly agentId?: string; readonly endOfRun?: EndOfRunTurn };
type Over = () => Promise<string | undefined>;
type Cut = { kind: "stopped"; commandId: number } | { kind: "interrupted" };

/** Read the current pass at each use. In particular a stop can arrive
 *  during the comparison commit, after the step has returned. */
export function lookBackSteps(live: {
  readonly harness: Harness | undefined;
  readonly context: Context;
  readonly root: Conversation | undefined;
  readonly journal: Journal | undefined;
  readonly record: { keptOf(requestId: string): EndOfRunKept | undefined } | undefined;
  readonly reason: StopReason | undefined;
  readonly signal: AbortSignal;
  readonly stop: AbortSignal;
  begin(): void;
  said(error: unknown): string;
  ask(claim: Claim, over: Over, prompt: string, opts: AskOptions): Promise<EndOfRunAnswer>;
}) {
  const warn = (claim: Claim, error: unknown) => console.warn(`[runner] ${claim.runId}: its end-of-run step failed: ${live.said(error)}`);

  // Snapshot before the hook can close or skip a resumed turn.
  async function keptOf(claim: Claim): Promise<(round: number) => EndOfRunKept | undefined> {
    const { record, journal, root } = live;
    const entries = !record && journal && root ? await entriesOf(journal, root.id, live.context) : [];
    return (round) => {
      const requestId = reflectRequestId(claim.runId, false, round);
      if (record) return record.keptOf(requestId);
      return keptBy(firstPiKeep(entries, requestId));
    };
  }

  async function endOfRunStep(claim: Claim, spec: Spec, outcome: Step["outcome"], over: Over, endedAt?: number):
    Promise<{ kind: "rows"; also: readonly AlsoRow[] } | Cut> {
    const cut = (): Cut | undefined => {
      const stopReason = live.reason;
      if (stopReason?.kind === "command") return { kind: "stopped", commandId: stopReason.commandId };
      if (stopReason || live.signal.aborted) return { kind: "interrupted" };
      return undefined;
    };
    const step = spec.endOfRun;
    if (!step) return { kind: "rows", also: [] };
    if (!spec.agentId) throw new Error("the run's spec names no agent, so its end-of-run step cannot be asked");
    live.begin();
    const closed = new AbortController();
    const abort = () => closed.abort(new Error("the Session closed"));
    void live.harness?.closed.then(abort, abort);
    const signal = AbortSignal.any([live.signal, live.stop, closed.signal]);
    try {
      const rows = await step({
        runId: claim.runId, agentId: spec.agentId, claim, outcome, ...(endedAt !== undefined ? { endedAt } : {}),
        signal, ask: (prompt, opts) => live.ask(claim, over, prompt, opts), keptOf: await keptOf(claim),
      });
      const on = live.harness;
      if (rows?.compared && !cut() && on) await on.commit((tx) => tx.appendEntry(ROOT_CONVERSATION_ID, { kind: KINDS.compared, data: rows.compared as unknown as JsonValue }), live.context);
      return cut() ?? { kind: "rows", also: rows?.also ?? [] };
    } catch (error) {
      return cut() ?? (warn(claim, error), { kind: "rows", also: [] });
    }
  }

  // A cut step may supply rows, but cannot ask or hold the end indefinitely.
  async function cutRows(claim: Claim, spec: Spec, cut: NonNullable<Step["cut"]>): Promise<readonly AlsoRow[]> {
    const step = spec.endOfRun;
    if (!step || !spec.agentId) return [];
    const refuse = () => Promise.reject(new Error("a cut run's end-of-run step asks nothing"));
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), CUT_STEP_MS)));
    try {
      const pending = async () => step({ runId: claim.runId, agentId: spec.agentId!, claim, outcome: "failed", cut, signal: live.signal, ask: refuse, keptOf: await keptOf(claim) });
      const rows = await Promise.race([pending(), late]);
      if (rows === "late") {
        console.warn(`[runner] ${claim.runId}: its end-of-run step gave no answer within ${CUT_STEP_MS / 1000} s; the end is written without it`);
        return [];
      }
      return rows?.also ?? [];
    } catch (error) {
      warn(claim, error);
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  // Pi saves the snapshot before the first send. CLI saves it with the prompt.
  async function keptOnRoot(on: Harness, journal: Journal, conversation: Conversation, requestId: string, keep: EndOfRunKept | undefined): Promise<EndOfRunKept | undefined> {
    const first = firstPiKeep(await entriesOf(journal, conversation.id, live.context), requestId);
    if (first) return keptBy(first);
    if (!keep) return undefined;
    await on.commit((tx) => tx.appendEntry(conversation.id, { kind: KINDS.endOfRunKept, data: { requestId, kept: keep } as unknown as JsonValue }), live.context);
    return keep;
  }

  return { endOfRunStep, cutRows, keptOnRoot };
}
