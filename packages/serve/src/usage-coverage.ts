import type { HostScope } from "./host-scope.js";
import { usageJournalSample } from "./run-usage.js";
import { watchUsage } from "./store/usage-wake.js";
import type { Store } from "./store/store.js";
import type { CoverageOwner, CoverageReport } from "./store/usage-snapshots.js";

export type UsageChanged = {
  readonly run_id: string;
  readonly host_scope: HostScope;
  readonly turn_id: string;
  readonly sequence: number;
};
type Receive = (report: CoverageReport) => Promise<"stored" | "duplicate" | "stale">;
type Subscribe = (receive: Receive, signal: AbortSignal) => void;
type Wake = (notice: UsageChanged, signal: AbortSignal) => Promise<void>;

/** Operators supply authenticated adapters. Each gets only its own receiver. No HTTP
 * request, run input, or tool argument can select a producer or supply a checkpoint. */
export interface UsageAdapters {
  readonly tools: Subscribe;
  readonly gateway: Subscribe;
  /** Resolve on acknowledgement. Repeated delivery of a run sequence must be harmless. */
  readonly usageChanged: Wake;
}

/** A wake is only a hint to read the latest cumulative cut. Replaying the durable head
 * at startup covers a crash on either side of acknowledgement, without a second ledger. */
export function usageDelivery(store: Store, wake: Wake, signal = new AbortController().signal) {
  const sent = new Map<string, number>();
  const active = new Map<string, Promise<void>>();
  const idle = new Map<string, number>();
  const deliver = async (id: string, now: number) => {
    const { live, cut } = await store.usageSnapshots.latest(id, now);
    if (!live || (sent.get(id) ?? -1) >= cut.sequence || signal.aborted) return;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(4000)]);
    const notice = { run_id: id, host_scope: cut.hostScope, turn_id: cut.turnId, sequence: cut.sequence };
    await new Promise<void>((resolve, reject) => {
      const cancel = () => reject(deadline.reason);
      deadline.addEventListener("abort", cancel, { once: true });
      wake(notice, deadline).then(resolve, reject).finally(() => deadline.removeEventListener("abort", cancel));
    });
    sent.set(id, Math.max(sent.get(id) ?? -1, cut.sequence));
  };
  const refresh = (id: string, now: number) => {
    const busy = active.get(id);
    if (busy) return busy;
    const done = (async () => {
      const { live, coverage, completedTurn } = await store.usageSnapshots.latest(id, now);
      if (signal.aborted) return;
      if (!live) { idle.set(id, -1); return; }
      const run = await store.runs.get(id);
      if (!run) return;
      const journal = coverage.find(part => part.source === "journal");
      // A closed journal does not need a heartbeat. In particular, a retry of the wake
      // must not increment the sequence or make an old measurement look fresh.
      if (run.purgedAt === null && (!journal || run.endedAt === null ||
          completedTurn !== run.epoch + "." + run.endedAt || Date.parse(journal.observed_through) < run.endedAt)) {
        const sample = await usageJournalSample(store, id, now);
        if (sample && !signal.aborted) await store.usageSnapshots.recordSource(sample);
      }
      await deliver(id, now);
      if (run.endedAt !== null && sent.has(id)) idle.set(id, sent.get(id)!);
    })().finally(() => active.delete(id));
    active.set(id, done);
    return done;
  };
  const scan = async (now: number, failed: (error: unknown) => void = error => { throw error; }) => {
    let after = "";
    while (!signal.aborted) {
      const page = await store.usageSnapshots.page(after);
      if (!page.length) return;
      for (let i = 0; i < page.length && !signal.aborted; i += 8) {
        const due = page.slice(i, i + 8).filter(row => {
          const previous = idle.get(row.run_id);
          return previous !== -1 && (row.ended_at === null || previous !== row.sequence);
        });
        await Promise.all(due.map(row => refresh(row.run_id, now).catch(failed)));
      }
      after = page[page.length - 1].run_id;
    }
  };
  return { deliver, refresh, scan, drain: () => Promise.allSettled([...active.values()]) };
}

export function startUsageCoverage(store: Store, adapters: UsageAdapters, signal: AbortSignal, failed: () => void) {
  const delivery = usageDelivery(store, adapters.usageChanged, signal);
  const receive = (owner: CoverageOwner): Receive => async report => {
    signal.throwIfAborted();
    const result = await store.usageSnapshots.reportCoverage(owner, report);
    if (result === "stored") void delivery.deliver(report.runId, Date.now()).catch(failed);
    return result;
  };
  adapters.tools(receive("tools"), signal);
  adapters.gateway(receive("gateway"), signal);
  let scanning: Promise<void> | undefined;
  const tick = () => {
    scanning ??= delivery.scan(Date.now(), failed).catch(failed).finally(() => { scanning = undefined; });
  };
  const changed = (id: string) => {
    if (!signal.aborted) void store.usageSnapshots.head(id).then(head => head && delivery.refresh(id, Date.now())).catch(failed);
  };
  const unwatch = watchUsage(store.where, (id, journal) => {
    if (journal) changed(id);
    else void delivery.deliver(id, Date.now()).catch(failed);
  });
  const timer = setInterval(tick, 5000);
  timer.unref();
  tick();
  return {
    changed,
    stop: async () => {
      unwatch();
      clearInterval(timer);
      await scanning;
      await delivery.drain();
    },
  };
}
