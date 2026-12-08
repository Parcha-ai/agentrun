// The repair of an end written with its cost or metrics unknown for want of an answer (loop-contract.ts EndRepair): its
// read ran past its bound (loop.ts END_PATCH_MS) or failed every time, a store that stalled. The end is written at once,
// as before, its cost null (never $0); then its runner reads what it wrote unknown again, from the same sources once they
// answer, and writes it in place (Runs.repairEnd: only over the unknown, only at that end, with the run's ledger row
// written again in the same transaction, so no reader counts it twice).
//   - Its cost: the one rule every end and every heal stores by (metrics.ts endCostOf over the run's booking, as
//     runner.ts bookedOf and store-view.ts bookedCostOf read it), from the run's journal. A booking whose rule gives no
//     figure (a charge of no known cost) is the answer: nothing is written, and the run read says why (`unpriced`).
//   - Its metrics: the end's own read (EndRepair.metricsRead, the run's spec), while the loop ran in this process. A run
//     in a process of its own, or a repair a restart took over, has none: its metrics stay unknown, and it says so.
// On a bounded backoff (END_REPAIR_DELAYS_MS), each read bounded by END_PATCH_MS. Kept while it runs under a setting of
// its own (endRepairKey: pending, the runner, the end's epoch, what is left, until when), which the run read says
// (store-view.ts: `cost.repair`): removed once nothing is left, `gave_up` with why once the last read failed, each said
// in one log line. A runner's start takes up its own pending repairs again (resume), from the journal alone, so a
// restart never leaves one pending; one whose runner never comes back reads `gave_up` past its `until`.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { logLine } from "../print.js";
import { inLogOrder, isCliRecord } from "../store-reads/journal.js";
import { journalEntries } from "./journal-reader.js";
import type { EndRepair } from "./loop-contract.js";
import { type BoundTimer, END_PATCH_MS, END_REPAIR_DELAYS_MS, endRepairMs, REAL_TIMER } from "./loop.js";
import { cliModelWorked, type EndCost, endCostOf, runCostOf } from "./metrics.js";
import type { RunnerStore } from "./store-port.js";
import type { Settings } from "../store/store.js";

/** The settings namespace of the end repairs (EndRepairMark), one key a run. */
export const END_REPAIR_PREFIX = "end_repair:";
export const endRepairKey = (runId: string): string => `${END_REPAIR_PREFIX}${runId}`;

/** Why a repair can't read a run's metrics again: the end's own read went with its loop. */
export const METRICS_GONE_CHILD = "its metrics are read by its run's own process, which ended with the run";
export const METRICS_GONE_RESTART = "its runner restarted before its metrics were read again";

/** What a repair keeps under endRepairKey: `pending` while it runs, `gave_up` once it stopped with something still
 *  unknown (`reason`, why). `epoch`: the claim whose end it repairs (a later end is not its); `runner`, whose repair it
 *  is; `cost` and `metrics`, what is still unknown; `since`, when it began; `until`, the most it runs (endRepairMs);
 *  `tries`, the reads made. */
export interface EndRepairMark {
  readonly epoch: number;
  readonly state: "pending" | "gave_up";
  readonly runner: string;
  readonly cost: boolean;
  readonly metrics: boolean;
  readonly since: number;
  readonly until: number;
  readonly tries: number;
  readonly reason?: string;
}

/** A setting's value as an EndRepairMark, or undefined when it is none. */
export function endRepairMarkOf(value: unknown): EndRepairMark | undefined {
  const v = value as Partial<EndRepairMark> | null | undefined;
  if (!v || typeof v !== "object" || (v.state !== "pending" && v.state !== "gave_up")) return undefined;
  if (![v.epoch, v.since, v.until, v.tries].every((n) => typeof n === "number" && Number.isFinite(n)) || typeof v.runner !== "string") return undefined;
  if (typeof v.cost !== "boolean" || typeof v.metrics !== "boolean") return undefined;
  return v as EndRepairMark;
}

/** The repair's state a reader of run `row` says (store-view.ts `cost.repair`), from its mark: `pending` while it runs and
 *  something it repairs is still unknown on the row, `gave_up` once it gave up (or its `until` passed: its runner is gone)
 *  with that still so; undefined when there is no mark of this end, or what it repairs is known now (a run read or the
 *  start's sweep healed the cost: `costKnown`). */
export function endRepairStateOf(mark: EndRepairMark | undefined, row: { readonly epoch: number; readonly costUsd: number | null; readonly costAtMostUsd: number | null; readonly metrics: unknown }, now: number, costKnown = false): "pending" | "gave_up" | undefined {
  if (!mark || mark.epoch !== row.epoch) return undefined;
  const cost = mark.cost && !costKnown && row.costUsd === null && row.costAtMostUsd === null;
  const metrics = mark.metrics && (row.metrics === null || row.metrics === undefined);
  if (!cost && !metrics) return undefined;
  return mark.state === "pending" && now <= mark.until ? "pending" : "gave_up";
}

/** Whether ended run `row`'s end repair is still `pending` (endRepairStateOf): a reader that keeps what it reads of the
 *  run for good (a check's decision over its replay runs, an audit's row) waits for it, as for a run still at work, so it
 *  never keeps an unknown the repair is about to fill. A mark that can't be read is none. */
export async function endRepairPending(settings: Pick<Settings, "get"> | undefined, row: { readonly id: string; readonly epoch: number; readonly costUsd: number | null; readonly costAtMostUsd: number | null; readonly metrics: unknown }, now: number = Date.now()): Promise<boolean> {
  if (!settings || !((row.costUsd === null && row.costAtMostUsd === null) || row.metrics === null)) return false;
  const mark = await settings.get(endRepairKey(row.id)).catch(() => undefined);
  return endRepairStateOf(endRepairMarkOf(mark), row, now) === "pending";
}

export interface EndRepairs {
  /** Repairs what the end of run `ended.runId` wrote unknown (`repair`), in the background: never waited on by the run.
   *  `ended.epoch`: the ended row's epoch (its claim's one on: an ending patch moves it). */
  start(ended: { readonly runId: string; readonly epoch: number }, repair: EndRepair): void;
  /** Takes up this runner's pending repairs again (its start), from the journal alone. */
  resume(): Promise<void>;
  /** Every repair under way, settled (for a test, and the runner's close after stop()). */
  idle(): Promise<void>;
  /** Stops waiting: each repair under way ends at its next pause, its mark left pending for the next start. */
  stop(): void;
}

export interface EndRepairDeps {
  readonly store: RunnerStore;
  /** This runner's name: whose repairs it keeps and takes up again. */
  readonly runner: string;
  /** The pauses before each read (END_REPAIR_DELAYS_MS). */
  readonly delaysMs?: readonly number[];
  /** Where its lines go (console.warn). */
  readonly log?: (line: string) => void;
  /** The runner's redactor: an error's text it says or keeps may echo a secret. */
  readonly redact?: (text: string) => string;
  readonly now?: () => number;
  /** What its pauses and its reads' bound are armed on (REAL_TIMER); a test's fires when its case says. */
  readonly timer?: BoundTimer;
}

/** The repairs of one runner (EndRepairs). */
export function endRepairs(deps: EndRepairDeps): EndRepairs {
  const { store, runner } = deps;
  const delays = deps.delaysMs ?? END_REPAIR_DELAYS_MS;
  const log = deps.log ?? ((line: string) => console.warn(line));
  const now = deps.now ?? Date.now;
  const timer = deps.timer ?? REAL_TIMER;
  const settings = store.settings;
  const redact = deps.redact ?? ((text: string) => text);
  const said = (error: unknown) => redact((error as Error)?.message ?? String(error));
  const running = new Map<string, Promise<void>>();
  const stopping = new AbortController();

  /** A timer armed on `deps.timer`, never one that keeps the process up by itself (a repair's pause can be minutes). */
  const arm = (fn: () => void, ms: number): unknown => {
    const handle = timer.setTimeout(fn, ms);
    (handle as { unref?: () => void } | undefined)?.unref?.();
    return handle;
  };

  /** Waits `ms`, or until stop(): false when stopped. */
  const pause = (ms: number) =>
    new Promise<boolean>((resolve) => {
      if (stopping.signal.aborted) return resolve(false);
      const handle = arm(() => {
        stopping.signal.removeEventListener("abort", stopped);
        resolve(true);
      }, ms);
      const stopped = () => {
        timer.clearTimeout(handle);
        resolve(false);
      };
      stopping.signal.addEventListener("abort", stopped, { once: true });
    });

  /** `read`'s answer, or a throw past END_PATCH_MS or at stop(): a store that still stalls fails this try, never holds
   *  the repair, nor the runner's close. */
  const bounded = async <T>(read: () => Promise<T>): Promise<T> => {
    let handle: unknown;
    let stopped: (() => void) | undefined;
    try {
      return await Promise.race([
        read(),
        new Promise<never>((_, reject) => {
          handle = arm(() => reject(new Error(`no answer within ${END_PATCH_MS / 1000} s`)), END_PATCH_MS);
          stopped = () => reject(new Error("the runner is closing"));
          if (stopping.signal.aborted) stopped();
          else stopping.signal.addEventListener("abort", stopped, { once: true });
        }),
      ]);
    } finally {
      timer.clearTimeout(handle);
      if (stopped) stopping.signal.removeEventListener("abort", stopped);
    }
  };

  /** The run's cost by the one rule its end stores by, from its journal (runner.ts bookedOf, without its booking of cuts:
   *  the end did that before it was written). */
  const costOf = async (runId: string, epoch: number): Promise<EndCost> => {
    const entries = inLogOrder(await journalEntries(store.journal({ runId, runner, epoch, until: 0, from: "ended" }), BACKGROUND_CONTEXT));
    return endCostOf(runCostOf(entries, { unbooked: isCliRecord(entries) && cliModelWorked(entries) }));
  };

  /** Saves `mark` (said, never thrown: the repair goes on without it, and saves it again at its next read). */
  const keep = async (runId: string, mark: EndRepairMark): Promise<void> => {
    try {
      await settings?.put(endRepairKey(runId), mark);
    } catch (error) {
      log(`[runner] run ${runId}: its end repair's state could not be saved: ${said(error)}`);
    }
  };
  const drop = async (runId: string): Promise<void> => {
    try {
      await settings?.remove(endRepairKey(runId));
    } catch {
      // A mark left behind reads as nothing once what it repairs is known (endRepairStateOf).
    }
  };

  const repair = async (runId: string, epoch: number, wanted: EndRepair, first: readonly number[], gone?: string): Promise<void> => {
    const since = now();
    let cost = wanted.cost;
    // A metrics read this repair cannot make (its loop's process ended, or a restart) is given up at once, and said.
    let metrics = wanted.metrics && wanted.metricsRead !== undefined;
    const metricsGone = wanted.metrics && wanted.metricsRead === undefined ? (gone ?? METRICS_GONE_CHILD) : undefined;
    let tries = 0;
    const markOf = (state: EndRepairMark["state"], reason?: string): EndRepairMark => ({ epoch, state, runner, cost, metrics: metrics || metricsGone !== undefined, since, until: since + endRepairMs(first), tries, ...(reason ? { reason } : {}) });
    await keep(runId, markOf("pending"));
    let last: string | undefined;
    for (const ms of first) {
      if (!cost && !metrics) break;
      if (!(await pause(ms))) return;
      tries += 1;
      const patch: { cost?: { costUsd: number; costUpperBound: boolean }; metrics?: unknown } = {};
      // Each part read on its own: one that answers is written, one that fails is read again at the next try.
      let costRead: EndCost | undefined;
      if (cost) {
        try {
          costRead = await bounded(() => costOf(runId, epoch));
          if (costRead.costUsd !== null) patch.cost = { costUsd: costRead.costUsd, costUpperBound: costRead.costUpperBound };
        } catch (error) {
          last = `its cost: ${said(error)}`;
        }
      }
      let metricsRead = false;
      if (metrics && wanted.metricsRead) {
        try {
          const read = await bounded(wanted.metricsRead);
          metricsRead = true;
          if (read !== undefined && read !== null) patch.metrics = read;
        } catch (error) {
          last = `its metrics: ${said(error)}`;
        }
      }
      // A close meanwhile: the mark stays pending, for this runner's next start.
      if (stopping.signal.aborted) return;
      if (costRead === undefined && !metricsRead) {
        await keep(runId, markOf("pending"));
        continue;
      }
      try {
        const wrote = await bounded(() => store.runs.repairEnd!(runId, epoch, patch));
        // Not ended at that end any more (reopened, claimed again, purged): what its next end writes is the answer.
        if (wrote === undefined) {
          await drop(runId);
          return;
        }
        // Read: written, or found known already (a run read or the start's sweep healed it), or unknown by the booking's
        // own rule (a charge of no known cost), which the run read says (`unpriced`).
        if (costRead !== undefined) cost = false;
        if (metricsRead) metrics = false;
      } catch (error) {
        last = `its write: ${said(error)}`;
      }
      if (cost || metrics) await keep(runId, markOf("pending"));
    }
    if (cost || metrics) {
      const left = [cost ? "cost" : "", metrics ? "metrics" : ""].filter(Boolean).join(" and ");
      const reason = `its ${left} could not be read again in ${tries} tries over ${Math.round((now() - since) / 1000)} s${last ? `, last: ${last}` : ""}`;
      await keep(runId, markOf("gave_up", reason));
      log(logLine("end_repair", { run: runId, state: "gave_up", left, tries, reason, level: "warn" }));
      return;
    }
    if (metricsGone) {
      await keep(runId, markOf("gave_up", metricsGone));
      log(logLine("end_repair", { run: runId, state: "gave_up", left: "metrics", tries, reason: metricsGone, level: "warn" }));
      return;
    }
    await drop(runId);
    log(logLine("end_repair", { run: runId, state: "repaired", tries }));
  };

  const begin = (runId: string, epoch: number, wanted: EndRepair, first: readonly number[], gone?: string) => {
    if (!store.runs.repairEnd || running.has(runId) || stopping.signal.aborted) return;
    const task = repair(runId, epoch, wanted, first, gone)
      .catch((error: unknown) => log(`[runner] run ${runId}: its end repair stopped: ${said(error)}`))
      .finally(() => running.delete(runId));
    running.set(runId, task);
  };

  return {
    start(ended, wanted) {
      if (!wanted.cost && !wanted.metrics) return;
      begin(ended.runId, ended.epoch, wanted, delays);
    },
    async resume() {
      if (!settings?.all || !store.runs.repairEnd) return;
      let rows;
      try {
        rows = await settings.all({ prefix: END_REPAIR_PREFIX });
      } catch (error) {
        log(`[runner] its end repairs could not be read at its start: ${said(error)}`);
        return;
      }
      for (const row of rows) {
        const mark = endRepairMarkOf(row.value);
        if (!mark || mark.state !== "pending" || mark.runner !== runner) continue;
        // Read at once, then on the same backoff: the store answers again by now, most likely.
        begin(row.key.slice(END_REPAIR_PREFIX.length), mark.epoch, { cost: mark.cost, metrics: mark.metrics }, [0, ...delays], METRICS_GONE_RESTART);
      }
    },
    async idle() {
      while (running.size > 0) await Promise.allSettled([...running.values()]);
    },
    stop() {
      stopping.abort();
    },
  };
}
