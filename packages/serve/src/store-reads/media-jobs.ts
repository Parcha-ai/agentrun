// A media program's jobs as Timeline rows, read from what its run already journals (runner/media-effects.ts): each paid
// media.run is one call, its `tool_use` row at the job's intent and its `tool_result` row at the answer that closed it, or
// at the run's end when none did. Nothing is sent, asked or replayed to make them, and no writer changes: the rows are a
// projection of the intent, receipt and answer entries the runner keeps for its own recovery, and of the paid-tools
// ledger's record of the job's charge.
//
// Never on a row: the program's code, a call's input (the journal keeps only its digest), fal's answer (`data`), a request
// id, a file's reference, path or URL, or any vendor or error text. A result's words are fixed here; a reason is one of the
// host's named kinds (runner/media-failure.ts), and only when a persisted entry names it.
import { RUNNER_RECORDS } from "@parcha/agentrun-kernel";
import { TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { CALL_ENDED_WITH_RUN, CALL_REFUSED, type EntryLike, type MediaJobRow, type TimelineEvent } from "../timeline/index.js";
import { KINDS, type EndData } from "../runner/journal-kinds.js";
import type { MediaEntry } from "../runner/media-effects.js";

/** The kind every media program entry is journaled under (runner/media-loop.ts). */
export const MEDIA_ENTRY = "agentrun.media";
/** The tool a job's rows name: the program's own call. Its charge row keeps the ledger's tool name (fal). */
export const MEDIA_RUN_TOOL = "media.run";

/** A job's call id: the paid-tools ledger books the job under this same call (media-job.ts `media-<step>`), so its charge
 *  row and its trace span join this call by it. Stable across polls, a replay and a reclaim: the step is the run's and the
 *  call's index, hashed. */
export const mediaCallId = (step: string): string => `media-${step}`;

// The refusals a job can meet after its intent is journaled (media-job.ts persists the intent before its paid admission and
// its submit): the cap's room (budget), the refusal of its input (submission; prompt_empty, a prompt its model requires
// left empty; model_not_listed, a model the agent does not list; input_fields, fields its schema does not take; input_file,
// a file it was given that can't be used), and the gateway's answer that fal does not serve the model (model_unserved).
// Each says no job was made.
const REFUSED_AFTER_INTENT: ReadonlySet<string> = new Set(["budget", "submission", "prompt_empty", "model_not_listed", "input_fields", "input_file", "model_unserved"]);
// The failures a job with a receipt can meet while it is collected: fal's refusal of its input (422), its provider's
// content policy's refusal of it (422, content_policy), and an output fal made that could not be saved to the run's files (output_unsaved, media-effects.ts).
const FAILED_AFTER_RECEIPT: ReadonlySet<string> = new Set(["model_input", "content_policy", "output_unsaved"]);

const STEP = /^[a-f0-9]{64}$/;
const isIndex = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
const text = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);

type Job = {
  readonly step: string;
  readonly index: number;
  readonly digest: string;
  readonly model: string;
  /** The entry the job's intent is: its `tool_use` row sits there. */
  readonly at: EntryLike;
  /** Its newest request id, from a receipt (a submit's answer or a reclaim's lookup). Never shown. */
  requestId?: string;
  row: MediaJobRow;
  /** Where its `tool_result` row sits: its answer, or the run's end. */
  closedAt?: EntryLike;
};

/** For tests: called once each time a run's media jobs are read (mediaJobsOf). */
export const mediaJobReads: { seen?: () => void } = {};

/** The run's media jobs in the order it made them, each as its row says it, and where each row's entries go. The history
 *  is read as the runner replays it (media-effects.ts): a job's index follows the calls answered before it, and an answer
 *  closes the job it names by its index, its digest and its newest receipt. The first entry that breaks that order ends the
 *  read: a run whose history the runner itself would refuse shows the jobs before it, never a guess past it. */
export function mediaJobsOf(entries: readonly EntryLike[]): Job[] {
  mediaJobReads.seen?.();
  const jobs: Job[] = [];
  let answered = 0;
  let open: Job | undefined;
  let cancelled = false;
  for (const entry of entries) {
    if (entry.kind === KINDS.end) {
      if (open) close(open, entry, endOf(entry.data as EndData | undefined, open, cancelled));
      open = undefined;
      continue;
    }
    if (entry.kind !== MEDIA_ENTRY) continue;
    const media = entry.data as MediaEntry | undefined;
    if (!media || typeof media !== "object") break;
    if (media.type === "cancel") cancelled = true;
    if (media.type === "job") {
      const job = media.job as Partial<Record<string, unknown>> | undefined;
      const [step, digest, model] = [text(job?.step), text(job?.digest), text(job?.model)];
      if (!job || !step || !STEP.test(step) || !digest || !model || !isIndex(job.index) || job.index !== answered + 1) break;
      if (open && (open.step !== step || open.index !== job.index || open.digest !== digest || open.model !== model)) break;
      if (!open) {
        open = { step, index: job.index, digest, model, at: entry, row: { index: job.index, model, status: "running", meter: "none" } };
        jobs.push(open);
      }
      const requestId = text(job.request_id);
      if (requestId) open.requestId = requestId;
    }
    if (media.type === "answer") {
      const record = media.record as Partial<Record<string, unknown>> | undefined;
      if (!record || !isIndex(record.index) || record.index !== answered + 1) break;
      if (record.kind === "run") {
        const receipt = text((media.receipt as { request_id?: unknown } | undefined)?.request_id);
        if (!open || open.index !== record.index || open.digest !== record.digest || !open.requestId || receipt !== open.requestId) break;
        const files = (record.result as { files?: unknown } | null | undefined)?.files;
        close(open, entry, { status: "completed", outputs: Array.isArray(files) ? files.length : 0 });
        open = undefined;
      } else if (open) break;
      answered += 1;
    }
  }
  return jobs;
}

function close(job: Job, entry: EntryLike, ended: Pick<MediaJobRow, "status" | "reason" | "outputs">): void {
  job.closedAt = entry;
  job.row = { index: job.index, model: job.model, ...ended, meter: job.row.meter };
}

/** How a job the run's end found open ended, from what the end persisted alone. A stop or a cancel is the run's own: the
 *  job stopped with it, which says nothing of fal's charge. A job with no receipt is refused only where the end names a
 *  refusal that comes after an intent; one with a receipt failed only where the end names fal's refusal of its input or
 *  an output that could not be saved. Any
 *  other end (a fault, a lost answer, a time out) says nothing of this job: its outcome is unknown. */
function endOf(end: EndData | undefined, job: Job, cancelled: boolean): Pick<MediaJobRow, "status" | "reason"> {
  if (end?.state === "stopped" || cancelled) return { status: "stopped" };
  if (end?.state !== "failed") return { status: "unknown" };
  const kind = end.mediaFailure?.kind;
  if (!job.requestId) {
    if (kind !== undefined && REFUSED_AFTER_INTENT.has(kind)) return { status: "refused", reason: kind };
    // A submission this server or its gateway refused (gateway_refused): refused, by no kind of the caller's. An end kept
    // before that kind was named says it by the runner's own sentence: `refused`, with no named kind.
    if (kind === "gateway_refused" || (kind === undefined && end.cause === "refused")) return { status: "refused" };
    return { status: "unknown" };
  }
  if (kind !== undefined && FAILED_AFTER_RECEIPT.has(kind)) return { status: "failed", reason: kind };
  return { status: "unknown" };
}

/** What the result row of a job says, in fixed words: never an amount, a vendor's words or an error's text. */
function resultWords(row: MediaJobRow): string {
  switch (row.status) {
    case "completed": return `Completed with ${row.outputs ?? 0} output file${row.outputs === 1 ? "" : "s"}.`;
    case "refused": return `Refused before a job was made${row.reason ? ` (${row.reason})` : ""}. Nothing was submitted for this call.`;
    case "failed": return `Failed${row.reason ? ` (${row.reason})` : ""}.`;
    case "stopped": return "Stopped with the run.";
    default: return "The run ended before this job's outcome was recorded.";
  }
}

/** The run's entries with each media job shaped as a recorded call (store-reads/journal.ts piShaped's shape): its intent a
 *  `media.run` call naming its model alone, its answer (or the run's end, placed just before it) the call's result in fixed
 *  words. Every other entry, the media entries the rows are read from included, passes through as it is (none renders). */
export function mediaShaped(entries: readonly EntryLike[], jobs: readonly Job[] = mediaJobsOf(entries)): EntryLike[] {
  if (!jobs.length) return [...entries];
  // When each job's charge was admitted, as its ledger request says (its `at`): the time its call is dated by, so a trace
  // orders the jobs as they were sent. The media entries carry no time; a job with no admission carries none either.
  const sent = ledgerOf(entries, new Set(jobs.map((job) => mediaCallId(job.step))));
  const uses = new Map<EntryLike, Job>(jobs.map((job) => [job.at, job]));
  const results = new Map<EntryLike, Job>(jobs.flatMap((job) => (job.closedAt ? [[job.closedAt, job] as const] : [])));
  return entries.flatMap((entry) => {
    const use = uses.get(entry);
    if (use) {
      const at = Date.parse(sent.get(mediaCallId(use.step))?.at ?? "");
      return [entry, { id: `media:${use.step}` as unknown as number, conversationId: entry.conversationId, kind: "pi.assistant", recordedCall: true, model: [{ role: "assistant", stopReason: "tool_use", content: [{ type: "toolCall", id: mediaCallId(use.step), name: MEDIA_RUN_TOOL, arguments: { model: use.model } }], ...(Number.isFinite(at) ? { timestamp: at } : {}) }] } as EntryLike];
    }
    const done = results.get(entry);
    if (!done) return [entry];
    const { status } = done.row;
    const marks = status === "refused" ? { details: { [CALL_REFUSED]: true } } : status === "stopped" || status === "unknown" ? { details: { [CALL_ENDED_WITH_RUN]: true } } : {};
    const result = { id: `media:${done.step}:result` as unknown as number, conversationId: done.at.conversationId, kind: "pi.tool-result", model: [{ role: "tool", toolCallId: mediaCallId(done.step), content: resultWords(done.row), ...(status === "completed" ? {} : { isError: true }), ...marks }] } as EntryLike;
    // An answer closes its call where it is; the run's end is closed after the call it ends, so its own entry follows.
    return entry.kind === KINDS.end ? [result, entry] : [entry, result];
  });
}

/** What the paid-tools ledger says of each job's charge, by its call (store-reads/journal.ts withPaidCosts reads the same
 *  records for the charge rows). Runner accounting, never a bill: `metered` is a charge the runner booked at a figure the
 *  record shows it was told (`runner_metered_usd`, $0 included); `pending`, a job admitted and not yet booked while the run
 *  is live; `unknown`, one booked at no figure, cut, at its hold, or at a figure the record can't tell from its hold (the
 *  runner books a job at its hold where the gateway states no charge: fal-gateway.ts takenAt), and one a run ended with
 *  unbooked; `none`, no charge admitted, or its hold given back unused. */
type Ledger = { held?: number; at?: string; booked?: Record<string, unknown> };

/** Each job call's paid-tools ledger records (the kernel cap's TOOL_SESSION): its request, admitted at its hold (`heldUsd`)
 *  and sent at `at`, and its booking (its runner.turn), where one is written. */
function ledgerOf(entries: readonly EntryLike[], calls: ReadonlySet<string>): Map<string, Ledger> {
  const out = new Map<string, Ledger>();
  const session = entries.find((e) => e.kind === KINDS.sessionKey && (e.data as { key?: unknown } | undefined)?.key === TOOL_SESSION);
  const conv = session ? (session.data as { conversation?: unknown }).conversation : undefined;
  if (typeof conv !== "number") return out;
  const byTurn = new Map<number, Ledger>();
  for (const e of entries) {
    if (e.conversationId !== conv) continue;
    const d = (e.data ?? {}) as Record<string, unknown>;
    if (typeof d.turn !== "number") continue;
    if (e.kind === RUNNER_RECORDS.request && typeof d.call === "string" && calls.has(d.call)) {
      const ledger: Ledger = { ...(typeof d.heldUsd === "number" && Number.isFinite(d.heldUsd) ? { held: d.heldUsd } : {}), ...(typeof d.at === "string" ? { at: d.at } : {}) };
      byTurn.set(d.turn, ledger);
      out.set(d.call, ledger);
    } else if (e.kind === RUNNER_RECORDS.turn) {
      const ledger = byTurn.get(d.turn);
      if (ledger) ledger.booked = d;
    }
  }
  return out;
}

function metersOf(entries: readonly EntryLike[], calls: ReadonlySet<string>, ended: boolean): Map<string, Pick<MediaJobRow, "meter" | "runner_metered_usd">> {
  const meters = new Map<string, Pick<MediaJobRow, "meter" | "runner_metered_usd">>();
  for (const [call, { held, booked }] of ledgerOf(entries, calls)) {
    const usd = booked?.usd;
    meters.set(call,
      !booked ? { meter: ended ? "unknown" : "pending" }
      : booked.givenBack === true ? { meter: "none" }
      : typeof usd !== "number" || !Number.isFinite(usd) || usd < 0 || booked.cut === true || booked.stopped === true || booked.rule !== undefined || booked.heldUsd !== undefined || (usd > 0 && usd === held)
        ? { meter: "unknown" }
        : { meter: "metered", runner_metered_usd: usd });
  }
  return meters;
}

/** `rows` with each media job's `tool_use` row carrying what its job is (`media_job`): its index among the program's calls,
 *  its model (through `redact` when given: the run's cut), how it ended, why where a persisted entry names it, its output
 *  files' count, and its meter. */
export function withMediaJobs(rows: TimelineEvent[], entries: readonly EntryLike[], jobs: readonly Job[] = mediaJobsOf(entries), redact?: (text: string) => string): TimelineEvent[] {
  if (!jobs.length) return rows;
  const ended = entries.some((entry) => entry.kind === KINDS.end);
  const meters = metersOf(entries, new Set(jobs.map((job) => mediaCallId(job.step))), ended);
  const byCall = new Map(jobs.map((job) => [mediaCallId(job.step), job]));
  return rows.map((row) => {
    const job = row.kind === "tool_use" && row.tool_name === MEDIA_RUN_TOOL && row.tool_use_id ? byCall.get(row.tool_use_id) : undefined;
    if (!job) return row;
    const meter = meters.get(mediaCallId(job.step)) ?? { meter: "none" as const };
    // The model is the program's own text, so it goes through the run's cut as the row's summary does.
    return { ...row, media_job: { ...job.row, model: redact ? redact(job.row.model) : job.row.model, ...meter } };
  });
}
