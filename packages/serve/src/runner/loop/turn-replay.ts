import { type MessageOrigin, originOf } from "../../timeline/index.js";
import { KINDS, type TurnRecordData } from "../journal-kinds.js";

type Row = { readonly kind?: string; readonly data?: unknown };

/** The output contract's one retry turn is the server's message too, under one request id per run: pi places it once from
 *  its submission, a CLI's record writes it once, and a claim that finds it answered never asks again. */
export const OUTPUT_RETRY_ORIGIN = { kind: "server", reason: "output_retry" } as const satisfies MessageOrigin;
export const OUTPUT_RETRY_REQUEST = "agentrun:output-retry";

/** The one turn a run is asked to go on when its model ended a turn with no answer (CONTINUE_WORDS) is the server's
 *  message, under one request id per run, as the output contract's retry is. */
export const CONTINUE_ORIGIN = { kind: "server", reason: "continue" } as const satisfies MessageOrigin;
export const CONTINUE_REQUEST = "agentrun:continue";

function isInput(entry: Row, origin: typeof OUTPUT_RETRY_ORIGIN | typeof CONTINUE_ORIGIN): boolean {
  return entry.kind === KINDS.input && (originOf((entry.data as { origin?: unknown } | undefined)?.origin) as { reason?: string } | undefined)?.reason === origin.reason;
}

function answeredAfter(entries: readonly Row[], at: number): boolean {
  return at >= 0 && entries.slice(at + 1).some((entry) => entry.kind === "pi.assistant" || (entry.kind === KINDS.message && (entry.data as { role?: unknown } | undefined)?.role === "model"));
}

/** Whether the output retry is on the record at all, answered or not. */
export const outputRetryWritten = (entries: readonly Row[]): boolean =>
  entries.some((entry) => isInput(entry, OUTPUT_RETRY_ORIGIN));

/** Whether the run had its one retry: the input entry the retry wrote (pi's submission, a CLI's record) with the model's
 *  answer after it. One written and never answered (a runner lost between a CLI's record and its send) is not had: the
 *  claim that opens the session again sends it, under the same request id, so it is written once. */
export const outputRetried = (entries: readonly Row[]): boolean => {
  const at = entries.findLastIndex((entry) => isInput(entry, OUTPUT_RETRY_ORIGIN));
  return answeredAfter(entries, at);
};

const continueAt = (entries: readonly Row[]): number =>
  entries.findLastIndex((entry) => isInput(entry, CONTINUE_ORIGIN));

/** Whether the continue is on the record at all, answered or not. */
export const continueWritten = (entries: readonly Row[]): boolean => continueAt(entries) >= 0;

/** Whether the model answered after the latest continue (even an empty Pi answer counts). If a runner
 *  was lost between recording the input and sending it, its replacement can send it under the same ID.
 *  A recorded CLI turn end without an answer also prevents a resend on recovery (continueRan). */
export const continued = (entries: readonly Row[]): boolean => {
  const at = continueAt(entries);
  return answeredAfter(entries, at);
};

/** Whether the continue's turn ran to its end on the record a claim finds (read before it writes anything): the model's
 *  answer after it, or its turn's end on a CLI's record. A claim that finds it so never sends it again, even when that
 *  turn gave no answer: the model was asked once. */
export const continueRan = (entries: readonly Row[]): boolean => {
  const at = continueAt(entries);
  return continued(entries) || (at >= 0 && entries.slice(at + 1).some((entry) => entry.kind === KINDS.turnEnd));
};

/** Whether the continue's turn was cut before the model answered any of it: written, with no answer, turn's end or
 *  pause (`paused`) after it. */
export const continueCut = (entries: readonly Row[], paused: (entry: Row) => boolean): boolean =>
  continueWritten(entries) && !continueRan(entries) && !entries.slice(continueAt(entries) + 1).some(paused);

/** How the newest turn on a run's record ended, for a claim that finds the run with no end of its own: as the claim
 *  that ran it had it. Undefined where the record does not say: no turn ended since the newest one opened, the run's end
 *  or a pause (`paused`) came after it, or the host stopped it (`stop`: the refusal's words are not on the record). */
export const recordedTurnEnd = (entries: readonly Row[], paused: (entry: Row) => boolean, pi = false): Pick<TurnRecordData, "status" | "error" | "keySpent" | "usageStale"> | undefined => {
  const last = entries.findLast((entry) =>
    entry.kind === KINDS.turnStart || entry.kind === KINDS.turnEnd || entry.kind === KINDS.end || paused(entry) ||
    (pi && (entry.kind === "pi.user" || entry.kind === KINDS.input)));
  if (last?.kind !== KINDS.turnEnd) return undefined;
  const { status, error, keySpent, usageStale, stop } = last.data as TurnRecordData;
  return stop ? undefined : { status, ...(error === undefined ? {} : { error }), ...(keySpent ? { keySpent } : {}), ...(usageStale ? { usageStale } : {}) };
};
