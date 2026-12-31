// The evidence a finished run shows in its view and list item. All reads here are synchronous.
import { type EntryRecord, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { CAP_TOLERANCE } from "./cap.js";
import { providerStatus } from "./key-refusal.js";
import { LEARNING_LABEL } from "./learning.js";
import type { errorOfRow } from "./run-failure.js";
import type { PlanLimit } from "@parcha/agentrun-kernel";
import { MODEL_LOGIN_FAILURES, modelLoginStop } from "./model-access.js";
import type { RunLaunch } from "./run-launch.js";
import type { RunStatus } from "./run-status.js";
import type { FailureCause } from "./runner/failure-cause.js";
import { turnBinds, type EndData, KINDS, turnFigureOf } from "./runner/journal-kinds.js";
import { ANSWER_CUT_REASONS, CAP_CUT } from "./runner/loop-contract.js";
import { withoutFeedbackRounds } from "./store-reads/journal.js";
import { CAP_REFUSED, CAP_WRAPUP, isMessageRow, rootAnswerRow, type TimelineEvent } from "./timeline/index.js";
import { WORKFLOW_FAILED_REASON } from "./workflow-run.js";

/** How a run wound down for its spend cap (`max_cost_usd`), from its journal's root entries: the tool calls the cap's
 *  wrap-up refused (CAP_REFUSED, each call once however often it was refused: a replay is the same call), and whether it
 *  wound down under the cap it has now (`capUsd`, its newest raise's, else its start's): its model was told to wrap up
 *  under that cap (a CAP_WRAPUP naming it; the free-request limit's note names none, and is no dollar cap's; the note a
 *  low cap is told before anything is priced, `nonePriced`, tells its budget, and is no wind-down), or a call was
 *  refused under it. A cap raised past a wrap-up is a new cap the run has not wound down under. Where the turn's figure
 *  leaves no more room than the cap (turnBinds), it is the figure the run wound down under, since it was given alone: what
 *  an earlier turn was told under the same amount is not this one's. `skip`: entries not
 *  the job's (its end-of-run turn's), which count for neither. The view's `stopped_for` and `budget_refused_calls`. */
export function windDownOf(entries: readonly { readonly kind?: string; readonly id?: unknown; readonly data?: unknown }[], capUsd: number | undefined, skip?: (id: number) => boolean): { readonly refusedCalls: number; readonly woundDown: boolean } {
  const figure = turnFigureOf(entries);
  const turn = figure && turnBinds(capUsd, figure) ? figure : undefined;
  const limit = turn?.usd ?? capUsd;
  const since = turn ? entries.findLastIndex((entry) => entry.kind === KINDS.turnFigure) : -1;
  const underCap = (cap: unknown): boolean => limit !== undefined && typeof cap === "number" && Math.abs(cap - limit) <= CAP_TOLERANCE;
  const calls = new Set<string>();
  let woundDown = false;
  for (const [at, entry] of entries.entries()) {
    if (entry.kind !== CAP_REFUSED && entry.kind !== CAP_WRAPUP) continue;
    if (skip?.(Number(entry.id))) continue;
    const data = (entry.data ?? {}) as { callId?: unknown; capUsd?: unknown; nonePriced?: unknown; turn?: unknown };
    if (entry.kind === CAP_REFUSED && typeof data.callId === "string") calls.add(data.callId);
    if (entry.kind === CAP_WRAPUP && data.nonePriced === true) continue;
    // A note told under a turn's figure (`turn`, the row that gave it) counts for that figure alone.
    if (at > since && (data.turn === undefined || data.turn === turn?.command) && underCap(data.capUsd)) woundDown = true;
  }
  return { refusedCalls: calls.size, woundDown };
}

/** Only a completed run can say it stopped for budget. A failed or paused run
 *  still reports its refused calls. */
export function budgetStopOf(status: RunStatus, windDown: ReturnType<typeof windDownOf>) {
  return {
    stopped_for: status === "completed" && windDown.woundDown ? "budget" : null,
    budget_refused_calls: windDown.refusedCalls,
  };
}

/** The row holding the answer a cut run's last turn wrote: the newest answer row after the last message the run took (as
 *  answerOf bounds a completed run's), else (a response cut at its length) the newest text that turn said; the root's
 *  alone (rootAnswerRow), never a subagent's. A run opened
 *  again whose follow-up was cut serves that follow-up's text, never the answer an earlier turn finished. */
export const cutTurnRowOf = (timeline: readonly TimelineEvent[]): TimelineEvent | undefined => {
  const rows = withoutFeedbackRounds(timeline);
  const turn = rows.slice(rows.findLastIndex((r) => isMessageRow(r) && r.agent_label === null && r.text !== null && !r.parent_tool_use_id) + 1);
  return rootAnswerRow(turn, (r) => r.agent_label !== LEARNING_LABEL) ?? turn.findLast((r) => r.kind === "text_block" && r.agent_label !== LEARNING_LABEL && !r.parent_tool_use_id);
};

/** What the served job end recorded. Only the root's failed cap cut can
 *  supply additional text. Its id bounds the answer when a run reopens. */
export interface StopEvidence {
  readonly reason: NonNullable<EndData["stop"]>;
  readonly capCutAt?: number;
}

/** A look-back serves the kept job end. A feedback steer can also keep the
 *  previous end before its job entry is written. In either case the reason
 *  comes from the served end, never from the text of the failure. */
export function stopEvidenceOf(
  entries: readonly EntryRecord[],
  end: Pick<EndData, "state" | "stop"> | undefined,
  lookingBack: boolean,
): StopEvidence | undefined {
  const reason = end?.stop;
  if (!reason) return undefined;
  if (end.state !== "failed" || reason !== CAP_CUT) return { reason };
  const mark = entries.findLast((entry) => entry.kind === KINDS.end || (lookingBack && entry.kind === KINDS.jobEnd));
  if (mark?.conversationId !== ROOT_CONVERSATION_ID) return { reason };
  return { reason, capCutAt: Number(mark.id) };
}

/** A reply after the cut belongs to another turn. A timeline row's id starts
 *  with its conversation and journal entry (as in run-view's withBudgetRows).
 *  Keep the usual turn, feedback and learning exclusions for a cut answer. */
export function recordedCapRow(rows: readonly TimelineEvent[], endId: number): TimelineEvent | undefined {
  const root = rows.filter((r) => r.conversation_id === ROOT_CONVERSATION_ID && !r.parent_tool_use_id);
  const answer = cutTurnRowOf(root);
  return answer && Number(answer.id.split(":")[1]) < endId ? answer : undefined;
}

/** Only a served cap-cut failure can recover additional text. A specific failure
 *  (including a free-request ceiling) still wins, and withheld text stays hidden. */
export function showsCapAnswer(
  error: { code: string; details?: unknown } | null,
  text: string | null,
): boolean {
  if (!text || error?.code !== "run_failed") return false;
  const details = error.details;
  return typeof details === "object" && details !== null && "reason" in details && details.reason === CAP_CUT;
}

/** What a model said or did, as rows; a person's message (isMessageRow) bounds its turn. */
const MODEL_ROWS: ReadonlySet<string> = new Set(["thinking", "text_block", "final_answer", "tool_use", "error"]);

/** The journal entry of the newest end the run went on from: a failed end is final, so any other its journal holds is one a
 *  message opened the run again after. Undefined for a run that never did. */
export const wentOnFrom = (entries: readonly EntryRecord[]): number | undefined => {
  const end = entries.findLast((entry) => entry.kind === KINDS.end && (entry.data as EndData | undefined)?.state !== "failed");
  return end && Number(end.id);
};

/** Ignore child errors and errors from a turn the run has since continued: one before a later message, or before the end
 *  the run went on from (`after`, wentOnFrom), whose next turn may have failed before it took its message. A person's own
 *  command's row (`source` user_shell) is neither the model's nor a message: it continues no turn. A timeline row's id
 *  starts with its conversation and journal entry. */
export function rootModelError(rows: readonly TimelineEvent[], after?: number): TimelineEvent | undefined {
  const last = rows.findLast((r) => r.conversation_id === ROOT_CONVERSATION_ID && !r.parent_tool_use_id && r.source !== "user_shell" && (isMessageRow(r) || MODEL_ROWS.has(r.kind)));
  return last?.kind === "error" && !(after !== undefined && Number(last.id.split(":")[1]) < after) ? last : undefined;
}

type RowError = ReturnType<typeof errorOfRow>;

/** Called only after the specific failure decoders have had their say. */
export function fallbackFailure(summary: string | null, stop?: EndData["stop"]): RowError {
  // An answer cut at the model's output limit, or at the output its cap left it, as the run's end kept it (EndData.stop):
  // `details.reason` output_limit or cap_cut.
  return { code: "run_failed", message: summary ?? "The run failed.", retryable: false, ...(stop && ANSWER_CUT_REASONS.includes(stop) ? { details: { reason: stop } } : {}) };
}

interface FailedRun {
  readonly failureCause?: FailureCause;
  /** Its end is the one a turn that lost its runner too often gets (EndData.runnerLost). */
  readonly runnerLost?: boolean;
  readonly launch: RunLaunch | undefined;
  readonly planLimit?: PlanLimit;
}

/** A plan's standing as a run's read says it (openapi planlimit/1): its reset time as a date. */
export const planLimitBody = ({ limit, status, usedPercent, resetsAt }: PlanLimit) => ({
  ...(limit === undefined ? {} : { limit }),
  status,
  ...(usedPercent === undefined ? {} : { used_percent: usedPercent }),
  ...(resetsAt === undefined ? {} : { resets_at: new Date(resetsAt).toISOString() }),
});

/** Beside `pending` kind stopped, where the run's model login stopped the turn and no person did (its end's summary starts
 *  with the login's code, modelLoginStop): the code, its words (`message`, undefined on a withheld run) and the plan's
 *  limit it reached. Empty for a person's stop. */
export function loginStopOf(run: FailedRun, summary: string | null, message: string | undefined): { reason?: string; message?: string; plan_limit?: ReturnType<typeof planLimitBody> } {
  const reason = run.launch?.modelAccess ? modelLoginStop(summary) : undefined;
  if (reason === undefined) return {};
  const limit = reason === MODEL_LOGIN_FAILURES.planLimit && run.planLimit?.status === "rejected" ? { plan_limit: planLimitBody(run.planLimit) } : {};
  return { reason, ...(message === undefined ? {} : { message }), ...limit };
}

/** Beside a run's model_error, harness_error or model_not_answering class, as data: the run's model as its start pinned it
 *  (`provider/model`), and the failure status its model request failed with, read from its harness's envelope at the start of the error it ended on
 *  (key-refusal.ts providerStatus), never from the provider's words. Either is left out when the run has none. */
function modelFailureOf(run: FailedRun, said: string | null): { model?: string; status?: number } {
  if (run.failureCause !== "model_error" && run.failureCause !== "harness_error" && run.failureCause !== "model_not_answering") return {};
  const pinned = run.launch?.model;
  const status = providerStatus(said ?? undefined);
  return { ...(pinned ? { model: `${pinned.provider}/${pinned.modelId}` } : {}), ...(status !== undefined ? { status } : {}) };
}

/** The class a failed run's end kept that withFailureReason serves on its error, when it serves one: none for a workflow
 *  with no error row of its own, which serves its own reason. errorOfRow reads the runner's end words for a class only
 *  when this is none. */
export const keptFailureCause = (workflow: boolean, errorRow: TimelineEvent | undefined, run: FailedRun): FailureCause | undefined =>
  workflow && errorRow === undefined ? undefined : run.failureCause;

/** Whether a failed run's error (errorOfRow) says its end's class as its reason: a plain run_failed with no reason of its
 *  own. A moderated run, one its cap ended or one whose answer was cut says its own code or reason, never the class. The
 *  timeline's error row asks the same (adapter-loop.ts writeEnd), so the two never differ. */
export const saysCause = (rowError: RowError): boolean => rowError.code === "run_failed" && rowError.details === undefined;

/** A workflow has its own reason only when its own summary supplied the words.
 *  Other generic failures can carry the cause recorded at the end of the run. A lost runner's end says so beside its
 *  class (`runner_lost`), from what that end kept, never from its words. */
export function withFailureReason(...args: Parameters<typeof reasonOf>): RowError {
  const error = reasonOf(...args);
  const details = error.details as { reason?: unknown } | undefined;
  return args[3].runnerLost && details?.reason === "platform" ? { ...error, details: { ...details, runner_lost: true } } : error;
}

function reasonOf(
  rowError: RowError,
  workflow: boolean,
  errorRow: TimelineEvent | undefined,
  run: FailedRun,
  failedReason: string | null,
): RowError {
  if (!saysCause(rowError)) return rowError;
  if (workflow && errorRow === undefined) return { ...rowError, details: { reason: WORKFLOW_FAILED_REASON } };
  if (!run.failureCause) return rowError;
  return { ...rowError, details: { reason: run.failureCause, ...modelFailureOf(run, failedReason) } };
}
