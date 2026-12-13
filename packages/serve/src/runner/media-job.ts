// One paid await. The durable boundary is the intent, before falJob can send a POST.
// Even if we die immediately after that write we can only ask the gateway for a receipt.
import { createHash } from "node:crypto";
import { falJob, FAL_REQUESTS_PATH, type FalAnswer, type FalJobDeps } from "../fal-gateway.js";
import { bookedIn, type PaidBooking } from "../paid-calls.js";

type Intent = { step: string; index: number; digest: string; model: string };
export type MediaReceipt = Intent & { request_id: string; usd: number };
export type MediaJobState = Intent | (MediaReceipt & { wakeAt: number; polls: number });
type Collected = Extract<FalAnswer, { ok: true }>;
type JobResult = { state: "parked"; wakeAt: number } | { state: "complete"; receipt: MediaReceipt; answer: Collected };

export interface MediaJob {
  runId: string;
  index: number;
  digest: string;
  model: string;
  /** Resolve and stage files only on the first claim. A reclaim needs no live input URLs. */
  input(): Promise<Record<string, unknown>>;
  gateway: Omit<FalJobDeps, "submitOnly" | "deadlineMs">;
  paid: PaidBooking;
  signal: AbortSignal;
  prior?: MediaJobState;
  /** A fenced journal commit and flush. A failure stops this claim. */
  persist(state: MediaJobState): Promise<void>;
}

const UNKNOWN = "Media submit outcome unknown. No receipt could be verified. The job was not sent again.";

function receiptOf(intent: Intent, value: unknown): MediaReceipt {
  const read = value as Partial<MediaReceipt> | null;
  if (!read || read.model !== intent.model || read.step !== intent.step ||
      typeof read.request_id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9-]{7,63}$/.test(read.request_id) ||
      typeof read.usd !== "number" || !Number.isFinite(read.usd) || read.usd < 0) throw new Error(UNKNOWN);
  return { ...intent, request_id: read.request_id, usd: read.usd };
}

// Receipt reads have no model or input to submit. A missing receipt, including on an older
// gateway without the lookup route, can never prove the job was not made.
async function reconcile(job: MediaJob, intent: Intent): Promise<MediaReceipt> {
  const { gateway, signal } = job;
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

export async function driveMediaJob(job: MediaJob): Promise<JobResult> {
  const { runId, index, digest, model, prior, signal, gateway } = job;
  signal.throwIfAborted();
  if (!runId || !Number.isSafeInteger(index) || index < 1 || !digest) throw new Error("Invalid media step.");
  if (gateway.route !== "gateway" || !gateway.base || !gateway.key?.()) throw new Error("Media requires a model gateway and the run's own key.");
  const step = createHash("sha256").update(JSON.stringify([runId, index])).digest("hex");
  const intent = { step, index, digest, model };
  if (prior && (prior.step !== step || prior.index !== index || prior.digest !== digest || prior.model !== model)) {
    throw new Error("Media replay diverged before a paid call.");
  }
  const now = gateway.now ?? Date.now;
  const park = async (receipt: MediaReceipt, polls: number): Promise<JobResult> => {
    const wakeAt = now() + Math.min(30_000, 2_000 * 2 ** Math.min(polls, 4));
    await job.persist({ ...receipt, wakeAt, polls });
    return { state: "parked", wakeAt };
  };
  if (prior && "request_id" in prior) {
    const receipt = receiptOf(intent, prior);
    if (prior.wakeAt > now()) return { state: "parked", wakeAt: prior.wakeAt };
    const answer = await falJob({ model, request_id: receipt.request_id }, { ...gateway, signal, deadlineMs: 0 });
    signal.throwIfAborted();
    if (answer.ok) return { state: "complete", receipt, answer };
    if ("pending" in answer) return park(receipt, prior.polls + 1);
    // Never include provider bodies or asset URLs in task errors.
    throw new Error("Media collection failed. The submitted job has a receipt and was not sent again.");
  }
  if (prior) return park(await reconcile(job, intent), 0);

  const input = await job.input();
  signal.throwIfAborted();
  await job.persist(intent);
  signal.throwIfAborted();
  const answer = await bookedIn({ call: `media-${step}`, paid: job.paid, raises: "never" }, () =>
    falJob({ model, input }, { ...gateway, signal, submitOnly: { step } }));
  if (!answer.ok && "refused" in answer) throw new Error("Media submission refused by the run budget, model or input policy.");
  if (!answer.ok && "pending" in answer) return park(receiptOf(intent, { ...answer, step }), 0);
  // This also covers a response lost after the broker recorded the paid job.
  return park(await reconcile(job, intent), 0);
}
