// A tool call can finish before its file is ready. The host remembers only jobs it submitted.
// Neither the original input nor a credential goes into a delivery entry.
import { setTimeout as delay } from "node:timers/promises";
import { createHash } from "node:crypto";
import { bookedIn, type PaidBooking } from "../paid-calls.js";
import { FAL_FINAL_COST_MS, falChargeKey, falFinalCost, untilStopped, type FalAnswer, type FalJobDeps } from "../fal-gateway.js";
import { logFalCounted } from "../fal-price.js";
import { RESTS } from "./journal-kinds.js";
import type { BillCharge } from "@parcha/agentrun-kernel";

export const FAL_DELIVERY = "agentrun.fal.delivery";
/** A job of the run with no price of its own, whose final cost a later step may ask for (FalDelivery.bills). */
export const FAL_UNPRICED = "agentrun.fal.unpriced";
/** How the time a computer kept through a delivery park spends between the run's claims is metered, named in this one
 *  place. "absorbed": as at every park, booked by no claim (compute-cost.ts: time no claim holds is on the usage read,
 *  unheld, and in no cap), so keeping the computer adds no charge; each claim books the time it holds the computer, as
 *  before. The gap is bounded by the delivery's own wait: 600 s from the first pending answer while a computer is held. */
export const FAL_KEPT_GAPS = "absorbed" as const;
const BACKOFF = 10_000;
type Pending = {
  run: string;
  call: string;
  epoch: number;
  model: string;
  id: string;
  scope: string;
  expires: number;
};
type RecordOfDelivery = Pending & { outcome?: string };
/** `scope`: the payer and workspace it was submitted under, the only ones its cost is asked for on. */
export type Unpriced = { run: string; model: string; id: string; scope: string };
type Read = () => Promise<FalJobDeps> | FalJobDeps;
type Job = (args: unknown, deps: FalJobDeps) => Promise<FalAnswer>;

function scope(deps: FalJobDeps, key: string | undefined): string | undefined {
  if (!key || !deps.runId || deps.workspace === undefined) return undefined;
  return createHash("sha256").update(JSON.stringify([deps.runId, deps.workspace, deps.route ?? "gateway", deps.base, key])).digest("hex");
}

const identity = (model: string, id: string) => JSON.stringify([model, id]);

/** One adapter pass. A later pass rebuilds the work from the root journal under its own claim. */
export class FalDelivery {
  private readonly pending = new Map<string, Pending>();
  private readonly completed = new Map<string, { scope: string; outcome: string; answer?: FalAnswer }>();
  private readonly reading = new Map<string, Promise<FalAnswer>>();
  private tool?: { read: Read; job: Job };
  private readonly unpriced = new Map<string, Unpriced>();
  private billing?: Promise<boolean>;

  constructor(private readonly host: {
    run: string;
    epoch: number;
    now: () => number;
    signal: AbortSignal;
    shortWait: () => boolean;
    current: () => boolean | Promise<boolean>;
    write: (record: RecordOfDelivery, summary: string) => Promise<void>;
    /** Keeps a job without a price for the run's later claims; answers false on a run whose cap reads no final cost. */
    keep?: (record: Unpriced) => Promise<boolean>;
  }) {}

  get outstanding(): boolean {
    return this.pending.size > 0;
  }

  /** The earliest end of a delivery still waited on (its first pending answer's wait), on the host's clock; undefined
   *  with none. A computer kept for the wake to collect it is kept no longer than this. */
  get deadline(): number | undefined {
    let end: number | undefined;
    for (const item of this.pending.values()) end = end === undefined ? item.expires : Math.min(end, item.expires);
    return end;
  }

  bind(read: Read, job: Job): void {
    this.tool = { read, job };
  }

  restore(entries: readonly { kind: string; data?: unknown }[], end: string): void {
    for (const entry of entries) {
      if (entry.kind === end) {
        this.pending.clear();
        this.completed.clear();
      }
      if (RESTS.has(entry.kind)) this.closeBills();
      if (entry.kind === FAL_UNPRICED) {
        const job = entry.data as Unpriced | undefined;
        if (job && job.run === this.host.run && [job.model, job.id, job.scope].every((said) => typeof said === "string" && said)) this.unpriced.set(identity(job.model, job.id), job);
      }
      if (entry.kind !== FAL_DELIVERY) continue;
      const item = entry.data as RecordOfDelivery | undefined;
      if (!item || item.run !== this.host.run || typeof item.model !== "string" || typeof item.id !== "string" ||
          !item.id || typeof item.call !== "string" || !Number.isSafeInteger(item.expires) || !Number.isSafeInteger(item.epoch)) continue;
      const name = identity(item.model, item.id);
      if (item.outcome) {
        this.pending.delete(name);
        this.completed.set(name, { scope: item.scope, outcome: item.outcome });
      } else if (!this.completed.has(name)) this.pending.set(name, item);
    }
  }

  /** Asks, all at once, for the final cost of every job of this run that has none yet, and has `count` take each one
   *  named: whether any job counts at less now. One round at a time: a caller that comes during one gets its answer. A job
   *  is asked for until its cost is named or closeBills. Never throws, and answers within `ms` and the time `count` takes to write. */
  bills(count: BillCharge, ms = FAL_FINAL_COST_MS): Promise<boolean> {
    return (this.billing ??= this.askBills(count, ms).catch(() => false).finally(() => (this.billing = undefined)));
  }

  /** The run ends or pauses (RESTS): the final cost of no job made so far is asked for, and each keeps the figure
   *  it counts at. An answer still on its way is dropped. Whether there was such a job. */
  closeBills(): boolean {
    const open = this.unpriced.size > 0;
    this.unpriced.clear();
    return open;
  }

  private async askBills(count: BillCharge, ms: number): Promise<boolean> {
    const { tool } = this;
    if (!tool || !this.unpriced.size) return false;
    const stop = AbortSignal.any([this.host.signal, AbortSignal.timeout(ms)]);
    const deps = await untilStopped(Promise.resolve(tool.read()), stop);
    const key = deps?.key?.();
    if (!deps || !key) return false;
    const mine = scope(deps, key);
    const asked = [...this.unpriced].filter(([, job]) => job.scope === mine);
    const fell = await Promise.all(asked.map(async ([name, job]) => {
      try {
        const usd = await falFinalCost(deps, key, job.model, job.id, stop);
        // Closed meanwhile, or the run is on another key by now (scope). What else ends it, the bill's own commit looks at.
        if (usd === undefined || this.unpriced.get(name) !== job || scope(deps, deps.key?.()) !== mine) return false;
        const counted = await count(falChargeKey(job.model, job.id), usd);
        this.unpriced.delete(name);
        if (!counted || counted.usd >= counted.wasUsd) return false;
        logFalCounted(this.host.run, "gateway", "final_bill", counted.usd, counted.wasUsd);
        return true;
      } catch {
        // Not read or not written: the job counts as it did, and is asked for again.
        return false;
      }
    }));
    return fell.includes(true);
  }

  /** Remembers a job submitted without a price. Kept in memory at least: a write that fails costs only a later claim's ask. */
  private async keep(job: { model: string; id: string }, scope: string | undefined): Promise<void> {
    if (!scope || !this.host.keep) return;
    const record = { run: this.host.run, ...job, scope };
    if (await this.host.keep(record).catch(() => true)) this.unpriced.set(identity(job.model, job.id), record);
  }

  async execute(args: unknown, deps: FalJobDeps, job: Job, call: string): Promise<FalAnswer> {
    const given = args as { model?: unknown; request_id?: unknown } | undefined;
    if (given?.request_id !== undefined) {
      if (typeof given.model !== "string" || typeof given.request_id !== "string") return job(args, deps);
      const name = identity(given.model, given.request_id);
      const previous = this.completed.get(name);
      if (previous) {
        if (previous.scope !== scope(deps, deps.key?.())) return { ok: false, model: given.model, refused: "The workspace or payer changed." };
        return previous.answer ?? { ok: false, model: given.model, refused: `This delivery is closed. ${previous.outcome}` };
      }
      const item = this.pending.get(name);
      return item ? this.collect(item, deps, job, false) : job(args, deps);
    }
    const key = deps.key?.();
    const answer = await job(args, { ...deps, key: () => key, unpriced: (made) => this.keep(made, scope(deps, key)) });
    if (!("pending" in answer) || !answer.request_id) return answer;
    const { run, epoch, now, shortWait, write } = this.host;
    const item = {
      run, epoch, call, model: answer.model, id: answer.request_id,
      scope: scope(deps, key) ?? "", expires: now() + (shortWait() ? 600_000 : 1_500_000),
    };
    await write(item, `Waiting for fal output from ${item.model}.`);
    this.pending.set(identity(item.model, item.id), item);
    return answer;
  }

  /** An owner holding the computer already keeps this claim live. Parking it would lose the hold.
   *  Check files during that wait, stopping on hand-back, a cut, or the original delivery deadline. */
  async duringHold<T>(paid: PaidBooking, released: Promise<T>): Promise<T> {
    const end = new AbortController();
    const wait = released.finally(() => end.abort());
    const signal = AbortSignal.any([this.host.signal, end.signal]);
    while (this.outstanding && !signal.aborted) {
      const wake = await this.finish(paid, signal);
      if (wake === undefined || signal.aborted) break;
      await delay(Math.max(1, wake - this.host.now()), undefined, { signal }).catch(error => {
        if (!signal.aborted) throw error;
      });
    }
    return wait;
  }

  /** A single GET pass per pending job. Only a live computer hold prevents parking between attempts. `lastEnds`: the
   *  park keeps a computer no later than the delivery's end (adapter-loop.ts keepsThroughDelivery), so a job still pending
   *  after its last poll, a second before the end, expires at that poll, under this claim, instead of at a wake at the
   *  end itself that would find the computer let go. That wake polls nothing (it expires the job on sight), so the
   *  outcome is the same. Without it (no computer kept, or a hold), the wait is as before. */
  async finish(paid: PaidBooking, holding?: AbortSignal, lastEnds = false): Promise<number | undefined> {
    const { epoch, now } = this.host;
    const signal = holding ?? this.host.signal;
    const polled: Pending[] = [];
    for (const item of this.pending.values()) {
      if (signal.aborted) break;
      if (now() >= item.expires) await this.done(item, "delivery expired before the output was saved");
      else if (holding || item.epoch !== epoch) {
        const tool = this.tool;
        if (!tool) await this.done(item, "delivery stopped because the tool is unavailable");
        else {
          const deps = await tool.read();
          if (signal.aborted) break;
          const read = holding
            ? { ...deps, signal: deps.signal ? AbortSignal.any([holding, deps.signal]) : holding }
            : deps;
          await bookedIn({ call: item.call, paid }, () => this.collect(item, read, tool.job, true));
          polled.push(item);
        }
      }
    }
    if (lastEnds && !holding) {
      for (const item of polled) {
        if (signal.aborted) break;
        if (this.pending.get(identity(item.model, item.id)) === item && now() >= item.expires - 1_000) await this.done(item, "delivery expired before the output was saved");
      }
    }
    if (!this.pending.size) return undefined;
    let wake = now() + BACKOFF;
    // Allow a last poll one second before expiry even if the next full interval would miss it.
    for (const item of this.pending.values()) {
      const last = item.expires - 1_000;
      wake = Math.min(wake, now() < last ? last : item.expires);
    }
    return wake;
  }

  private collect(item: Pending, deps: FalJobDeps, job: Job, once: boolean): Promise<FalAnswer> {
    const name = identity(item.model, item.id);
    const active = this.reading.get(name);
    if (active) return active;
    const read = this.read(item, deps, job, once).finally(() => this.reading.delete(name));
    this.reading.set(name, read);
    return read;
  }

  private async read(item: Pending, deps: FalJobDeps, job: Job, once: boolean): Promise<FalAnswer> {
    const { signal, current, now } = this.host;
    const args = { model: item.model, request_id: item.id };
    const key = deps.key?.();
    if (scope(deps, key) !== item.scope) {
      const refused = "delivery stopped because the workspace or payer changed";
      await this.done(item, refused);
      return { ok: false, ...args, refused };
    }
    // Each status and result GET already has its own timeout. Downloads use web_save's
    // file limit with the remaining delivery time as an outer bound.
    const timeout = AbortSignal.timeout(Math.max(0, item.expires - now()));
    const stop = AbortSignal.any([signal, timeout, ...(deps.signal ? [deps.signal] : [])]);
    const checkDelivery = async () => {
      stop.throwIfAborted();
      if (!await current() || now() >= item.expires || deps.key?.() !== key) throw new Error("delivery stopped");
      stop.throwIfAborted();
    };
    const answer = await job(args, {
      ...deps, key: () => key, signal: stop, checkDelivery, ...(once ? { deadlineMs: 0 } : {}),
      fetch: async (url, init) => {
        if (init?.method !== "GET") throw new Error("Only reads are allowed during delivery");
        await checkDelivery();
        return (deps.fetch ?? fetch)(url, init);
      },
    });
    if (signal.aborted || deps.signal?.aborted) return answer;
    if ("pending" in answer && ["CANCELLED", "CANCELED", "FAILED"].includes(answer.status)) {
      await this.done(item, answer.status === "FAILED" ? "delivery failed" : "delivery cancelled");
    } else if (answer.ok && answer.files.length) {
      await this.done(item, `saved ${answer.files.map(f => f.path).join(", ")}${answer.unsaved ? " (some outputs not saved)" : ""}`);
    } else if (now() >= item.expires) await this.done(item, "delivery expired before the output was saved");
    else if (!timeout.aborted && !("pending" in answer) && !("retryable" in answer && answer.retryable)) {
      await this.done(item, answer.ok ? "output not saved" : "delivery failed");
    }
    const completed = this.completed.get(identity(item.model, item.id));
    if (completed && !once) completed.answer = answer;
    return answer;
  }

  private async done(item: Pending, result: string): Promise<void> {
    const outcome = `fal ${item.model} — ${result}.`;
    await this.host.write({ ...item, outcome }, outcome);
    const name = identity(item.model, item.id);
    this.pending.delete(name);
    this.completed.set(name, { scope: item.scope, outcome });
  }
}
