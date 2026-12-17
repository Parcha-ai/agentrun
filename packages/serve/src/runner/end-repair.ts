// The repair of an end written with its cost or metrics unknown for want of an answer (loop-contract.ts EndRepair): its
// read ran past its bound (loop.ts END_PATCH_MS) or failed every time, a store that stalled. The end is written at once,
// as before, its cost null (never $0), with its repair's mark pending in the same commit (RunPatch.endRepair); then its
// runner reads what it wrote unknown again, from the same sources once they answer, and writes it in place
// (Runs.repairEnd: only over the unknown, only at that end, with the run's ledger row written again in the same
// transaction, so no reader counts it twice).
//   - Its cost: the one rule every end and every heal stores by (metrics.ts endCostOf over the run's booking, as
//     runner.ts bookedOf and store-view.ts bookedCostOf read it), from the run's journal. A booking whose rule gives no
//     figure (a charge of no known cost) is the answer: nothing is written, and the run read says why (`unpriced`).
//   - Its metrics: the end's own read (EndRepair.metricsRead, the run's spec), while the loop ran in this process. A run
//     in a process of its own, or a repair a restart took over, has none: its metrics stay unknown, and it says so.
// On a bounded backoff (END_REPAIR_DELAYS_MS) under one deadline (endRepairMs: no step is waited for past it). Kept while
// it runs under its mark (store/end-repair-mark.ts: pending, the runner, the end's epoch, what is left, until when), which
// the run read says (store-view.ts: `cost.repair`): removed once nothing is left, `gave_up` with why once the last read
// failed, each said in one log line. Every write of the mark is a compare-and-set over the one this repair last saw, so a
// later end's mark (a run reopened and ended again) is never overwritten or removed by an earlier end's repair, which
// stops there. A runner's start takes up its own pending repairs again (resume), from the journal alone, and so do its
// sweeps after it (every RUNNER_STALE_MS) with the pending repairs of a runner that is gone (no word that it is there
// within RUNNER_STALE_MS: a restart runs under a new name), never a live runner's; a repair taken up so gives its metrics
// up at once, said, as only the gone loop could read them. With no runner left to take one up, it reads `gave_up` past
// its `until`.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { logLine } from "../print.js";
import { inLogOrder, isCliRecord } from "../store-reads/journal.js";
import { journalEntries } from "./journal-reader.js";
import type { EndRepair } from "./loop-contract.js";
import { type BoundTimer, END_PATCH_MS, END_REPAIR_DELAYS_MS, endRepairMs, REAL_TIMER } from "./loop.js";
import { cliModelWorked, type EndCost, endCostOf, keyMeteredOf, runCostOf } from "./metrics.js";
import type { RunnerStore } from "./store-port.js";
import { RUNNER_STALE_MS, type Settings } from "../store/store.js";
import { END_REPAIR_PREFIX, endRepairKey, type EndRepairMark, endRepairMarkOf, pendingEndRepairMark } from "../store/end-repair-mark.js";

export { END_REPAIR_PREFIX, endRepairKey, type EndRepairMark, endRepairMarkOf } from "../store/end-repair-mark.js";

/** Why a repair can't read a run's metrics again: the end's own read went with its loop. */
export const METRICS_GONE_CHILD = "its metrics are read by its run's own process, which ended with the run";
export const METRICS_GONE_RESTART = "its runner restarted before its metrics were read again";
export const METRICS_GONE_RUNNER = "its runner was gone before its metrics were read again";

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
   *  `ended.epoch`: the ended row's epoch (its claim's one on: an ending patch moves it). A repair of an earlier end of
   *  the run still under way is stopped for it; one of the same end or a later one stays, and this is dropped. */
  start(ended: { readonly runId: string; readonly epoch: number }, repair: EndRepair): void;
  /** Takes up this runner's pending repairs again (its start), and a gone runner's, from the journal alone; then sweeps
   *  for them again every `sweepMs` until stop(). */
  resume(): Promise<void>;
  /** Every repair under way, settled (for a test, and the runner's close after stop()). */
  idle(): Promise<void>;
  /** Stops waiting: each repair under way ends at once (its pause, its read, its write, its mark's write let go), its
   *  mark left pending for the next start. */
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
  /** How often resume() sweeps again for a gone runner's pending repairs (RUNNER_STALE_MS: a runner that died is gone
   *  that long after its last word), and what that sweep is armed on (REAL_TIMER). */
  readonly sweepMs?: number;
  readonly sweepTimer?: BoundTimer;
  /** Whether this runner holds run `runId` now, its end included until it has handed that end's repair to start(): a
   *  sweep never takes a held run's mark (the runner's own repair, with its metrics' reader, is about to begin). Given,
   *  every sweep takes this runner's own pending marks of runs it does not hold (its last process's, under the same
   *  name, whenever a sweep first reads them); absent, only the first sweep that reads the marks takes its own. */
  readonly holds?: (runId: string) => boolean;
}

/** A repair's mark is no longer its own: a later end of the run wrote one, or someone removed it. */
class Superseded extends Error {}

/** The repairs of one runner (EndRepairs). */
export function endRepairs(deps: EndRepairDeps): EndRepairs {
  const { store, runner } = deps;
  const delays = deps.delaysMs ?? END_REPAIR_DELAYS_MS;
  const log = deps.log ?? ((line: string) => console.warn(line));
  const now = deps.now ?? Date.now;
  const timer = deps.timer ?? REAL_TIMER;
  const sweepMs = deps.sweepMs ?? RUNNER_STALE_MS;
  const sweepTimer = deps.sweepTimer ?? REAL_TIMER;
  const settings = store.settings;
  const redact = deps.redact ?? ((text: string) => text);
  const said = (error: unknown) => redact((error as Error)?.message ?? String(error));
  /** Each run's repair under way: the end's epoch it repairs, and its own stop. */
  const running = new Map<string, { readonly epoch: number; readonly abort: AbortController; readonly task: Promise<void> }>();
  const stopping = new AbortController();
  /** The next sweep's timer (resume), cleared at stop(). */
  let sweeping: unknown;

  /** A timer armed on `on` (`deps.timer`), never one that keeps the process up by itself (a repair's pause can be minutes). */
  const arm = (fn: () => void, ms: number, on: BoundTimer = timer): unknown => {
    const handle = on.setTimeout(fn, ms);
    (handle as { unref?: () => void } | undefined)?.unref?.();
    return handle;
  };

  /** Waits `ms`, or until `signal`: false when stopped. */
  const pause = (ms: number, signal: AbortSignal) =>
    new Promise<boolean>((resolve) => {
      if (signal.aborted) return resolve(false);
      const handle = arm(() => {
        signal.removeEventListener("abort", stopped);
        resolve(true);
      }, ms);
      const stopped = () => {
        timer.clearTimeout(handle);
        resolve(false);
      };
      signal.addEventListener("abort", stopped, { once: true });
    });

  /** `read`'s answer, or a throw past END_PATCH_MS, past `until` (the repair's deadline), or at `signal`: a store that
   *  still stalls fails this step, never holds the repair past its deadline, nor the runner's close. Its bound is armed on
   *  `on`: `deps.timer` for the reads (a test's fires when its case says), the real clock for the store's writes (stored). */
  const bounded = async <T>(read: () => Promise<T>, signal: AbortSignal, until = Number.POSITIVE_INFINITY, on: BoundTimer = timer): Promise<T> => {
    const ms = Math.min(END_PATCH_MS, until - now());
    if (ms <= 0) throw new Error("no time left before its deadline");
    let handle: unknown;
    let stopped: (() => void) | undefined;
    try {
      return await Promise.race([
        read(),
        new Promise<never>((_, reject) => {
          handle = arm(() => reject(new Error(ms < END_PATCH_MS ? "no answer before its deadline" : `no answer within ${END_PATCH_MS / 1000} s`)), ms, on);
          stopped = () => reject(new Error("the runner is closing"));
          if (signal.aborted) stopped();
          else signal.addEventListener("abort", stopped, { once: true });
        }),
      ]);
    } finally {
      on.clearTimeout(handle);
      if (stopped) signal.removeEventListener("abort", stopped);
    }
  };

  /** The run's cost by the one rule its end stores by, from its journal (runner.ts bookedOf, without its booking of cuts:
   *  the end did that before it was written). */
  const costOf = async (runId: string, epoch: number): Promise<EndCost> => {
    const entries = inLogOrder(await journalEntries(store.journal({ runId, runner, epoch, until: 0, from: "ended" }), BACKGROUND_CONTEXT));
    // By what the end it repairs decided (keyMeteredOf), never a new decision: an end written with its cost unknown kept
    // no mark, so its repair reads every key-metered job unknown, as before the rule.
    return endCostOf(runCostOf(entries, { unbooked: isCliRecord(entries) && cliModelWorked(entries), keyMetered: keyMeteredOf(entries) }));
  };

  const repair = async (runId: string, epoch: number, wanted: EndRepair, first: readonly number[], signal: AbortSignal, gone?: string): Promise<void> => {
    const key = endRepairKey(runId);
    const since = now();
    const until = since + endRepairMs(first);
    let cost = wanted.cost;
    // A metrics read this repair cannot make (its loop's process ended, or a restart) is given up at once, and said.
    let metrics = wanted.metrics && wanted.metricsRead !== undefined;
    const metricsGone = wanted.metrics && wanted.metricsRead === undefined ? (gone ?? METRICS_GONE_CHILD) : undefined;
    let tries = 0;
    const markOf = (state: EndRepairMark["state"], reason?: string): EndRepairMark => ({ ...pendingEndRepairMark(epoch, runner, cost, metrics || metricsGone !== undefined, since, until, tries), state, ...(reason ? { reason } : {}) });
    // The mark as this repair last saw it: every write of it is a compare-and-set over this one (Superseded when it moved).
    let held: unknown;
    /** A step on the store's rows (the mark, the run's row), bounded as a read is, its bound on the real clock. */
    const stored = <T>(step: () => Promise<T>, by: number): Promise<T> => bounded(step, signal, by, REAL_TIMER);
    /** Whether a mark is this repair's own: its end, its runner, its start (a write of it whose answer was let go may
     *  still have landed). */
    const ours = (mark: EndRepairMark | undefined) => mark !== undefined && mark.epoch === epoch && mark.runner === runner && mark.since === since;
    /** The mark as the store holds it now when it is this repair's own (held again from it), else Superseded. */
    const heldAgain = async (by: number): Promise<void> => {
      const there = await stored(() => settings!.get(key), by);
      if (!ours(endRepairMarkOf(there))) throw new Superseded();
      held = there;
    };
    /** Saves `mark` in place of the one this repair holds, bounded (by END_PATCH_MS, and its stop). A mark that moved to
     *  another end's or runner's is no longer this repair's: Superseded. A store that refused the write is said, never
     *  thrown: the repair goes on, and saves it again at its next step. */
    const keep = async (mark: EndRepairMark, by = until): Promise<void> => {
      // Past the deadline the mark reads `gave_up` by its `until`: only the giving up (unbounded `by`) still writes it.
      if (!settings || now() >= by) return;
      try {
        if (held === undefined) {
          // Not taken yet: the end's commit wrote the mark (RunPatch.endRepair), or an earlier start of this repair did,
          // or none is there (a store that writes none with its end). A mark of a later end is not this repair's.
          const there = await stored(() => settings.get(key), by);
          const was = endRepairMarkOf(there);
          if (was && was.epoch > epoch) throw new Superseded();
          if (was) held = there;
          else {
            const saved = await stored(() => settings.putIfAbsent(key, mark), by);
            if (!ours(endRepairMarkOf(saved))) throw new Superseded();
            held = saved;
          }
        }
        if (!(await stored(() => settings.replaceIf(key, held, mark), by))) {
          // Not the one it held: its own write landed after its answer was let go, or another end's took the key.
          await heldAgain(by);
          if (!(await stored(() => settings.replaceIf(key, held, mark), by))) throw new Superseded();
        }
      } catch (error) {
        if (error instanceof Superseded) throw error;
        if (!signal.aborted) log(`[runner] run ${runId}: its end repair's state could not be saved: ${said(error)}`);
        return;
      }
      held = JSON.parse(JSON.stringify(mark));
    };
    const drop = async (): Promise<void> => {
      if (!settings || held === undefined) return;
      // A mark left behind reads as nothing once what it repairs is known (endRepairStateOf).
      try {
        if (await stored(() => settings.removeIf(key, held), Number.POSITIVE_INFINITY)) return;
        await heldAgain(Number.POSITIVE_INFINITY);
        await stored(() => settings.removeIf(key, held), Number.POSITIVE_INFINITY);
      } catch {
        // Another end's mark (Superseded), or a store that refused: either way not this repair's to remove now.
      }
    };
    // Its mark taken for this repair, pending (a store that refused is said, and it is taken at the next step).
    try {
      await keep(markOf("pending"));
    } catch {
      return;
    }
    let last: string | undefined;
    for (const ms of first) {
      if (!cost && !metrics) break;
      if (!(await pause(ms, signal))) return;
      if (now() >= until) break;
      tries += 1;
      const patch: { cost?: { costUsd: number; costUpperBound: boolean }; metrics?: unknown } = {};
      // Both parts read side by side, each bounded alike: one that answers is written, one that fails is read again at
      // the next try.
      const [costAnswer, metricsAnswer] = await Promise.allSettled([
        cost ? bounded(() => costOf(runId, epoch), signal, until) : Promise.resolve(undefined),
        metrics && wanted.metricsRead ? bounded(wanted.metricsRead, signal, until) : Promise.resolve(undefined),
      ]);
      // A close meanwhile: the mark stays pending, for this runner's next start.
      if (signal.aborted) return;
      const costRead = cost && costAnswer.status === "fulfilled" ? (costAnswer.value as EndCost) : undefined;
      if (cost && costAnswer.status === "rejected") last = `its cost: ${said(costAnswer.reason)}`;
      if (costRead && costRead.costUsd !== null) patch.cost = { costUsd: costRead.costUsd, costUpperBound: costRead.costUpperBound };
      const metricsRead = metrics && metricsAnswer.status === "fulfilled";
      if (metrics && metricsAnswer.status === "rejected") last = `its metrics: ${said(metricsAnswer.reason)}`;
      if (metricsRead && metricsAnswer.value !== undefined && metricsAnswer.value !== null) patch.metrics = metricsAnswer.value;
      try {
        if (costRead !== undefined || metricsRead) {
          try {
            const wrote = await stored(() => store.runs.repairEnd!(runId, epoch, patch), until);
            // Not ended at that end any more (reopened, claimed again, purged): what its next end writes is the answer.
            if (wrote === undefined) {
              await drop();
              return;
            }
            // Read: written, or found known already (a run read or the start's sweep healed it), or unknown by the
            // booking's own rule (a charge of no known cost), which the run read says (`unpriced`).
            if (costRead !== undefined) cost = false;
            if (metricsRead) metrics = false;
          } catch (error) {
            if (signal.aborted) return;
            last = `its write: ${said(error)}`;
          }
        }
        if (cost || metrics) await keep(markOf("pending"));
      } catch (error) {
        if (error instanceof Superseded) return;
        throw error;
      }
    }
    if (signal.aborted) return;
    try {
      if (cost || metrics) {
        const left = [cost ? "cost" : "", metrics ? "metrics" : ""].filter(Boolean).join(" and ");
        const reason = `its ${left} could not be read again in ${tries} tries over ${Math.round((now() - since) / 1000)} s${last ? `, last: ${last}` : ""}`;
        // Past the deadline: the mark reads `gave_up` by its `until` already; this says why.
        await keep(markOf("gave_up", reason), Number.POSITIVE_INFINITY);
        log(logLine("end_repair", { run: runId, state: "gave_up", left, tries, reason, level: "warn" }));
        return;
      }
      if (metricsGone) {
        await keep(markOf("gave_up", metricsGone), Number.POSITIVE_INFINITY);
        log(logLine("end_repair", { run: runId, state: "gave_up", left: "metrics", tries, reason: metricsGone, level: "warn" }));
        return;
      }
    } catch (error) {
      if (error instanceof Superseded) return;
      throw error;
    }
    await drop();
    log(logLine("end_repair", { run: runId, state: "repaired", tries }));
  };

  const begin = (runId: string, epoch: number, wanted: EndRepair, first: readonly number[], gone?: string) => {
    if (!store.runs.repairEnd || stopping.signal.aborted) return;
    const under = running.get(runId);
    if (under && under.epoch >= epoch) return;
    // A repair of an earlier end of the run stops for this one: that end is no longer the run's.
    under?.abort.abort();
    const abort = new AbortController();
    const signal = AbortSignal.any([stopping.signal, abort.signal]);
    const task: Promise<void> = (async () => {
      // The earlier end's repair lets go first, so it never writes over this one's mark (its writes compare-and-set too).
      if (under) await under.task;
      await repair(runId, epoch, wanted, first, signal, gone);
    })()
      .catch((error: unknown) => log(`[runner] run ${runId}: its end repair stopped: ${said(error)}`))
      .finally(() => {
        if (running.get(runId)?.task === task) running.delete(runId);
      });
    running.set(runId, { epoch, abort, task });
  };

  /** Whether a sweep has read the marks yet: until one has, its own marks are its last process's (absent `deps.holds`). */
  let readOnce = false;
  /** Takes up each pending repair whose mark is a gone runner's: one with no word that it is there within RUNNER_STALE_MS
   *  (Runners.live). A live runner's is never taken. With no word of who is there (a store without runners, or one that
   *  did not answer), no other runner's. This runner's own pending marks (its last process's, under the same name): those
   *  of runs it does not hold (deps.holds), at any sweep, so a start whose read failed takes them at a later one; a held
   *  run's never, as its end's repair is about to begin in start() with its metrics' reader. Absent `deps.holds`, only at
   *  the first sweep that reads them. A repair taken up is a new one of this runner (its mark's compare-and-set takes the
   *  mark, so two runners never both take it), from the journal. */
  const sweep = async (when: string): Promise<void> => {
    if (!settings?.all || stopping.signal.aborted) return;
    let rows;
    try {
      rows = await settings.all({ prefix: END_REPAIR_PREFIX });
    } catch (error) {
      log(`[runner] its end repairs could not be read ${when}: ${said(error)}`);
      return;
    }
    const ownToo = !readOnce || deps.holds !== undefined;
    readOnce = true;
    const marks = rows.flatMap((row) => {
      const mark = endRepairMarkOf(row.value);
      return mark && mark.state === "pending" ? [{ runId: row.key.slice(END_REPAIR_PREFIX.length), mark }] : [];
    });
    const others = marks.some(({ mark }) => mark.runner !== runner);
    const live = others && store.runners ? await store.runners.live(RUNNER_STALE_MS).then((rows) => new Set(rows.map((one) => one.runner)), () => undefined) : undefined;
    for (const { runId, mark } of marks) {
      const own = mark.runner === runner;
      if (own ? !ownToo || deps.holds?.(runId) === true : live === undefined || live.has(mark.runner)) continue;
      // Read at once, then on the same backoff: the store answers again by now, most likely.
      begin(runId, mark.epoch, { cost: mark.cost, metrics: mark.metrics }, [0, ...delays], own ? METRICS_GONE_RESTART : METRICS_GONE_RUNNER);
    }
  };

  return {
    start(ended, wanted) {
      if (!wanted.cost && !wanted.metrics) return;
      begin(ended.runId, ended.epoch, wanted, delays);
    },
    async resume() {
      if (!settings?.all || !store.runs.repairEnd) return;
      await sweep("at its start");
      // Again every sweepMs (unref'd, until stop()): a runner that died just before this one started is still there by
      // its last word for up to RUNNER_STALE_MS, and one may die later.
      const again = (): void => {
        if (stopping.signal.aborted) return;
        sweeping = arm(() => void sweep("in a sweep").finally(again), sweepMs, sweepTimer);
      };
      again();
    },
    async idle() {
      while (running.size > 0) await Promise.allSettled([...running.values()].map((each) => each.task));
    },
    stop() {
      stopping.abort();
      sweepTimer.clearTimeout(sweeping);
    },
  };
}
