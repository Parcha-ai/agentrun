// One paid await. The durable boundary is the intent, before falJob can send a POST.
// Even if we die immediately after that write we can only ask the gateway for a receipt.
import { createHash } from "node:crypto";
import { modelPortFor, RUNNER_RECORDS, sessionSpendOf, type SessionWriter } from "@parcha/agentrun-kernel";
import { falChargeKey, falJob, falResultStatus, inputRefusalOf, isQueueApp, refusedAsUnserved, refusedByContentPolicy, refusedForEmptyPrompt, submittedUnpriced, FAL_REQUESTS_PATH, type FalAnswer, type FalJobDeps } from "../fal-gateway.js";
import { falModelIdIssue } from "../fal-gateway-models.js";
import { roomLeftUsd } from "@parcha/agentrun-kernel/kernel/cap";
import { bookedIn, type LedgerRefusal, type PaidBooking, roomOf } from "../paid-calls.js";
import { permanentDeliveryFailure } from "../tool-admission.js";
import { lookupMedia, MediaLookupWait, recoverRejectedMedia, submitMedia, MediaWait, type MediaTools } from "../media-tools.js";
import { MediaProblem } from "./media-failure.js";

// `unsaved`: why the job's last collection saved no output (unsavedReasons), the host's bounded words alone.
/** `failures`: the job's result reads that failed and were made again, at most 5 in a row (a pending answer starts it
 *  again); `saveFailures`: its collections whose outputs could not be saved and were made again, at most 3 in all
 *  (media-effects.ts), kept through every park. Two counts, so neither spends the other's. */
type Intent = { turn_id?: string; decision_id?: string; step: string; index: number; digest: string; model: string; failures?: number; saveFailures?: number; unsaved?: readonly string[] };
/** `unpricedSubmit`: this step's own submit made the job unpriced and the gateway stated no charge for it
 *  (submittedUnpriced), journaled with the receipt this claim wrote: its collection books a completed result with no price
 *  evidence at $0 (FalJobDeps.receiptUnpriced), freeing its unpriced hold on the cap. Never read from a gateway's receipt
 *  lookup: a recovered submit's receipt has no mark and stays unknown. */
export type MediaReceipt = Intent & { request_id: string; usd: number | null; app?: string; unpricedSubmit?: true };

/** The most media jobs of one run whose unpriced hold a completed result may free (unpricedSubmit): past them, each new
 *  unpriced job keeps its hold on the cap as before, so the run's cap still bounds its unpriced media work (at most this
 *  many holds of FAL_UNPRICED_HOLD_USD freed, then the cap). */
export const MEDIA_UNPRICED_MARKS = 5;
export type MediaJobState = Intent | (MediaReceipt & { wakeAt: number; polls: number });
type Collected = Extract<FalAnswer, { ok: true }>;
type JobResult = { state: "parked"; wakeAt: number } | { state: "complete"; receipt: MediaReceipt; answer: Collected };

/** The end a refused submit gives its run: the caller's own call by its kind (an empty prompt, a model the agent does not
 *  list, input fields its schema does not take, any other refusal of its input), the gateway's answer that fal does not
 *  serve the model, else this server's or the gateway's own refusal (gateway_refused). Each says on the runner's log which
 *  refusal it was: an input refusal by its fixed name and the model id (never the input), one of ours by its own words. */
export function refusalOf(answer: Extract<FalAnswer, { refused: string }>, model: string, key?: string): MediaProblem {
  // The run's model key never reaches the log or the run's end: a model id holding it is not named, and any words that
  // carry it have it cut out.
  const cut = (words: string) => (key ? words.split(key).join("[the run's key]") : words);
  const input = inputRefusalOf(answer);
  if (input) {
    // The id is named only where it reads as one: a malformed id is the caller's text, not a model's name.
    const valid = falModelIdIssue(model) === undefined;
    // A valid id that holds the run's key keeps its kind, and its guidance, but is not named.
    const id = valid && !(key && model.includes(key)) ? model : undefined;
    const said = `input=${input.kind}${input.status !== undefined ? ` status=${input.status}` : ""}${id ? ` model=${id}` : ""}`;
    if (refusedForEmptyPrompt(answer)) return new MediaProblem({ kind: "prompt_empty" }, undefined, said);
    if (valid && (input.kind === "model_not_listed" || input.kind === "input_fields")) return new MediaProblem({ kind: input.kind, ...(id ? { model: id } : {}) }, undefined, said);
    return new MediaProblem({ kind: "submission" }, undefined, said);
  }
  if (refusedAsUnserved(answer)) return new MediaProblem({ kind: "model_unserved" });
  return new MediaProblem({ kind: "gateway_refused" }, undefined, cut(answer.refused));
}

/** What a refused step had available under cap `capUsd` (its spent and held `figures`): what the run has left, or, on a
 *  run with allowances, its provider's allowance and the pool (roomLeftUsd) where that is less. `by: "allowance"` where it
 *  is less: the rest of the run's budget is held in another provider's allowance, so the split refused the step, not the
 *  run's own budget. */
export function budgetRoom(capUsd: number, figures: { spentUsd: number; heldUsd?: number; allowance?: Parameters<typeof roomLeftUsd>[0]; step?: { holdUsd: number } }): { available: number; by?: "allowance" } {
  const left = capUsd - figures.spentUsd - (figures.heldUsd ?? 0);
  const room = figures.allowance ? roomLeftUsd(figures.allowance) : Infinity;
  // Compared in whole micro-dollars, the ledger's unit: a float sum one ulp under what the run has left is no split. The
  // split refused the step only where the run's own budget would have held it: a hold past what the run has left is the
  // run's own limit, whatever the split, and its words say to raise the cap.
  const micros = (usd: number) => Math.round(usd * 1e6);
  const hold = figures.step?.holdUsd;
  const split = micros(room) < micros(left) && (hold === undefined || micros(hold) <= micros(left));
  return { available: Math.max(0, Math.min(left, room)), ...(split ? { by: "allowance" as const } : {}) };
}

/** A local admission refusal, before any submit. Only this typed outcome
 * allows a protected run to park and try the intent after a raise. */
export class MediaBudget extends MediaProblem {
  constructor(readonly step: string, readonly refusal: LedgerRefusal, hold: number, available: number, by?: "allowance") {
    super({ kind: "budget", hold, available, ...(by ? { by } : {}) });
  }
}

export class MediaUsageWait extends MediaWait {
  constructor(readonly unsent: string) { super("retry", "Waiting for current usage."); }
}

export interface MediaJob {
  runId: string;
  index: number;
  digest: string;
  model: string;
  /** Resolve and stage files only on the first claim. A reclaim needs no live input URLs. */
  input(): Promise<Record<string, unknown>>;
  gateway: Omit<FalJobDeps, "submitOnly" | "deadlineMs">;
  paid: PaidBooking;
  tools?: MediaTools;
  capUsd?: number;
  signal: AbortSignal;
  prior?: MediaJobState;
  /** How many more of the run's jobs may be marked unpricedSubmit (MEDIA_UNPRICED_MARKS less the run's answered jobs that
   *  carry the mark). Undefined or 0: this job is never marked, and its unpriced hold stays on the cap. */
  unpricedMarksLeft?: number;
  /** A fenced journal commit and flush. A failure stops this claim. */
  persist(state: MediaJobState): Promise<void>;
}

const UNKNOWN = "Media submit outcome unknown. No receipt could be verified. The job was not sent again.";

function receiptOf(intent: Intent, value: unknown): MediaReceipt {
  const read = value as Partial<MediaReceipt> | null;
  if (!read || read.model !== intent.model || read.step !== intent.step ||
      typeof read.request_id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9-]{7,63}$/.test(read.request_id) ||
      (read.usd !== null && (typeof read.usd !== "number" || !Number.isFinite(read.usd) || read.usd < 0))) throw new Error(UNKNOWN);
  if (read.app !== undefined && !isQueueApp(read.app)) throw new Error(UNKNOWN);
  return { ...intent, request_id: read.request_id, usd: read.usd, ...(read.app ? { app: read.app } : {}) };
}

// Receipt reads have no model or input to submit. A missing receipt, including on an older
// gateway without the lookup route, can never prove the job was not made.
async function reconcile(job: Pick<MediaJob, "gateway" | "signal" | "tools">, intent: Intent): Promise<MediaReceipt> {
  const { gateway, signal } = job;
  if (job.tools) return receiptOf(intent, { ...intent, ...await lookupMedia(job.tools, intent.model, intent.step, signal, intent.decision_id) });
  try {
    const key = gateway.key?.();
    if (!key) throw new Error(UNKNOWN);
    const answer = await (gateway.fetch ?? fetch)(`${gateway.base}${FAL_REQUESTS_PATH}/media-receipts/${intent.step}`, {
      method: "GET", redirect: "error", headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    if (!answer.ok || !answer.body) throw new Error(UNKNOWN);
    const reader = answer.body.getReader();
    const data = Buffer.alloc(2048);
    let length = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return receiptOf(intent, JSON.parse(data.toString("utf8", 0, length)));
        if (length + value.length > data.length) throw new Error(UNKNOWN);
        data.set(value, length);
        length += value.length;
      }
    } finally {
      void reader.cancel().catch(() => {});
    }
  } catch {
    signal.throwIfAborted();
    throw new Error(UNKNOWN);
  }
}

// An unknown charge takes its result's report. A known one is lowered by the job's failure alone.
const awaiting = (r: MediaReceipt) => ({ awaitingCharge: { key: falChargeKey(r.model, r.request_id, r.step), ...(r.usd === null ? {} : { ceilingUsd: r.usd, failedOnly: true as const }) } });

/** Before opening the cap (which books cut requests), finish an interrupted submit on
 *  its original tool turn. An already answered turn can never be settled a second time. */
export async function recoverMediaTurn(writer: SessionWriter, job: Pick<MediaJob, "gateway" | "signal" | "tools">, state: MediaJobState): Promise<MediaReceipt | undefined> {
  const records = await writer.read();
  const { answered } = sessionSpendOf(records);
  const request = records.findLast((row) => row.kind === RUNNER_RECORDS.request &&
    (row.data as { call?: unknown } | null)?.call === "media-" + state.step);
  const turn = (request?.data as { turn?: unknown } | undefined)?.turn;
  if (typeof turn !== "number" || answered.has(turn)) return;
  // A keyed intent may already be in flight. Let the cap keep it pending
  // until submit recovery sees acceptance or an acknowledged retirement.
  if (job.tools && !("request_id" in state) && records.some(row =>
    row.kind === "runner.pending" && (row.data as { turn?: unknown } | null)?.turn === turn)) return;
  // A paid runner.request may outlive an unused approval. Close its local
  // turn at zero and let submitMedia retire the old generation before staging.
  const receipt = "request_id" in state ? receiptOf(state, state) : job.tools ? undefined : await reconcile(job, state);
  const booking = await modelPortFor(writer, { key: writer.key, label: writer.key, records });
  await booking.models.afterRequest({ input: 0, output: 0, cacheRead: 0, usd: job.tools ? 0 : receipt!.usd,
    ...(!job.tools && receipt && receipt.usd !== 0 ? awaiting(receipt) : {}),
  }, { turn });
  await writer.sync();
  return receipt;
}

export async function driveMediaJob(job: MediaJob): Promise<JobResult> {
  const { runId, index, digest, model, prior, signal, gateway } = job;
  signal.throwIfAborted();
  if (!runId || !Number.isSafeInteger(index) || index < 1 || !digest) throw new Error("Invalid media step.");
  if (gateway.route !== "gateway" || !gateway.base || !gateway.key?.()) throw new Error("Media requires a model gateway and the run's own key.");
  const step = createHash("sha256").update(JSON.stringify([runId, index])).digest("hex");
  const intent: Intent = { step, index, digest, model, ...(job.tools ? { turn_id: job.tools.key.turn_id } : {}),
    ...(prior?.decision_id ? { decision_id: prior.decision_id } : {}) };
  if (prior && prior.turn_id !== intent.turn_id) throw new Error("Media turn binding changed.");
  if (prior && (prior.step !== step || prior.index !== index || prior.digest !== digest || prior.model !== model)) {
    throw new Error("Media replay diverged before a paid call.");
  }
  const now = gateway.now ?? Date.now;
  const park = async (receipt: MediaReceipt, polls: number): Promise<JobResult> => {
    const wakeAt = now() + Math.min(30_000, 2_000 * 2 ** Math.min(polls, 4));
    await job.persist({ ...receipt, wakeAt, polls });
    return { state: "parked", wakeAt };
  };
  if (job.tools && job.tools.key.run_id !== runId) throw new Error("Invalid media run binding.");
  if (job.tools?.rejectedCall) {
    // Even an interrupted intent may already have a provider receipt. A
    // rejection permits only collection of that exact job, never submit.
    if (!prior) throw new Error("Media receipt rejected.");
    if (!("request_id" in prior)) {
      if (!intent.decision_id) throw new Error("Missing media decision.");
      const handle = await recoverRejectedMedia(job.tools, model, step, intent.decision_id, job.paid, signal);
      return park(receiptOf(intent, { ...intent, ...handle }), 0);
    }
  } else if (job.tools && prior?.decision_id) {
    const saved = await job.tools.journal.lookup({ ...job.tools.key, call_id: "media-" + step });
    if (!saved) throw new Error("Media decision binding changed.");
    if (saved.candidate.decision_id !== prior.decision_id) {
      if ("request_id" in prior || !await job.tools.journal.unusedReplacement(
        saved.candidate, prior.decision_id, job.tools.key.claim_epoch)) throw new Error("Media decision binding changed.");
      // A crash after begin left history one generation behind. Save that
      // exact successor before retiring it or starting another generation.
      intent.decision_id = saved.candidate.decision_id;
      await job.persist({ ...intent });
    }
  }
  if (prior && "request_id" in prior) {
    const refresh = async () => {
      try { return await reconcile(job, intent); }
      catch (error) {
        signal.throwIfAborted();
        if (permanentDeliveryFailure(error) || (error instanceof Error && error.message === "tool receipt conflict")) throw error;
        return undefined;
      }
    };
    // The mark comes from this run's own journal (prior), never from the gateway's receipt lookup (reconcile).
    const receipt = job.tools ? await refresh() : { ...receiptOf(intent, prior), ...(prior.unpricedSubmit === true ? { unpricedSubmit: true as const } : {}) };
    if (!receipt) return park(prior, prior.polls + 1);
    if (receipt.request_id !== prior.request_id) throw new Error("Media receipt changed.");
    if (prior.wakeAt > now()) return { state: "parked", wakeAt: prior.wakeAt };
    const answer = await bookedIn({ call: `media-${step}`, paid: job.paid }, () =>
      falJob({ model, request_id: receipt.request_id }, {
        ...gateway, signal, deadlineMs: 0, receiptStep: step, ...(receipt.app ? { receiptApp: receipt.app } : {}),
        ...(receipt.unpricedSubmit ? { receiptUnpriced: true as const } : {}),
      }));
    signal.throwIfAborted();
    // The result read can itself publish metering. Reconcile that evidence
    // before moving past the step, using the original handle and decision.
    if (job.tools && (answer.ok || !("pending" in answer)) && !await refresh()) return park(prior, prior.polls + 1);
    if (answer.ok) return { state: "complete", receipt, answer };
    // Pending: the read count starts again (a slow job polls IN_PROGRESS for long), the save count never does.
    if ("pending" in answer) return park({ ...receipt, ...(prior.saveFailures ? { saveFailures: prior.saveFailures } : {}) }, prior.polls + 1);
    if ("retryable" in answer && answer.retryable && (prior.failures ?? 0) < 5) {
      // The receipt is made from the intent: the save count it had is carried over, so a failed read never resets it.
      return park({ ...receipt, failures: (prior.failures ?? 0) + 1, ...(prior.saveFailures ? { saveFailures: prior.saveFailures } : {}) }, prior.polls + 1);
    }
    // Never include provider bodies or asset URLs in task errors. fal's 422 is its refusal of the caller's input: say so
    // by its kind alone, as its body can quote that input.
    if (falResultStatus(answer) === 422) throw new MediaProblem({ kind: refusedByContentPolicy(answer) ? "content_policy" : "model_input" });
    throw new Error("Media collection failed. The submitted job has a receipt and was not sent again.");
  }
  if (job.tools) {
    if (!prior) await job.persist(intent);
    const tools = job.tools;
    const handle = await submitMedia({ ...tools, rememberDecision: async id => {
      intent.decision_id = id;
      await job.persist({ ...intent });
    } }, model, step, job.input, job.paid, signal).catch(async error => {
      // A denial can arrive before either the reply or the local settlement.
      if (tools.rejectedCall && intent.decision_id) {
        const key = { ...tools.key, call_id: "media-" + step, decision_id: intent.decision_id };
        if (await tools.journal.mediaForLookup(key) || (await tools.journal.history(key)).some(e =>
          e.decision_id === key.decision_id && e.outcome === "accepted" && e.provider_request_id)) throw new MediaLookupWait();
      }
      throw error;
    });
    return park(receiptOf(intent, { ...intent, ...handle }), 0);
  }
  if (prior) return park(await reconcile(job, intent), 0);

  const input = await job.input();
  signal.throwIfAborted();
  await job.persist(intent);
  signal.throwIfAborted();
  // Hold the existing settlement until the gateway can supply a lost receipt. The admission
  // and booking ID are the original ones, including when the reported amount exceeds the hold.
  let settlement: Parameters<PaidBooking["settle"]> | undefined;
  let budget: MediaProblem | MediaUsageWait | undefined;
  const paid: PaidBooking = {
    async admit(request) {
      try {
        return await job.paid.admit(request);
      } catch (error) {
        // The runner channel preserves the error name, not its prototype.
        if (error instanceof Error && error.name === "UsageCutUnavailable") budget = new MediaUsageWait(step);
        // Capture only the ledger's numbers before paidStep turns the refusal into tool text.
        const refusal = roomOf(error);
        const figures = refusal?.figures;
        if (figures?.step && job.capUsd !== undefined) {
          const { available, by } = budgetRoom(job.capUsd, figures);
          budget = new MediaBudget(step, refusal!, figures.step.holdUsd, available, by);
        }
        throw error;
      }
    },
    async settle(...args) { settlement = args; },
  };
  const answer = await bookedIn({ call: `media-${step}`, paid, raises: "never" }, () =>
    falJob({ model, input }, { ...gateway, runId, signal, submitOnly: { step } }));
  let receipt: MediaReceipt | undefined;
  try {
    // Only a refusal of the call's own input, or the gateway's answer that fal does not serve the model, is the program's;
    // one of this server's or the gateway's (its prices, keys, caps, a route it lacks) stays ours.
    if (!answer.ok && "refused" in answer) {
      if (answer.gate) throw new MediaProblem({ kind: "submission", gate: answer.gate });
      throw budget ?? refusalOf(answer, model, gateway.key?.());
    }
    receipt = !answer.ok && "pending" in answer
      ? { ...receiptOf(intent, { ...answer, step }), ...(submittedUnpriced(answer) && job.unpricedMarksLeft !== undefined && job.unpricedMarksLeft > 0 ? { unpricedSubmit: true as const } : {}) }
      : await reconcile(job, intent);
    // A cut submit can still give a charge in its headers. Otherwise only reconciliation may know the job id.
    if (receipt.usd === null && settlement) {
      receipt.usd = settlement[1];
      if (receipt.usd === null && !settlement[2]?.awaitingCharge) settlement[2] = { ...settlement[2], ...awaiting(receipt) };
    }
  } finally {
    // Leave an interrupted claim's still-open turn for recovery on its successor.
    if (settlement && !signal.aborted) await job.paid.settle(settlement[0], receipt?.usd ?? settlement[1], settlement[2]);
  }
  return park(receipt, 0);
}
