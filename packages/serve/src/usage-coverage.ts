import type { HostScope } from "./host-scope.js";
import { flushToolOutcomes, type ToolHost } from "./tool-admission.js";
import { absorbedProviders } from "./absorbed.js";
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
  /** Trusted receipt sink for protected MCP calls, including after the runner exits. */
  readonly mcpOutcomeHost?: Pick<ToolHost, "toolOutcome">;
  /** Independent trusted destination for direct web receipts. */
  readonly webOutcomeHost?: Pick<ToolHost, "toolOutcome">;
  readonly tools: Subscribe;
  readonly gateway: Subscribe;
  /** Resolve on acknowledgement. Repeated delivery of a run sequence must be harmless. */
  readonly usageChanged: Wake;
}

/** A wake is only a hint to read the latest cumulative cut. Replaying the durable head
 * at startup covers a crash on either side of acknowledgement, without a second ledger.
 * `absorbed`: the providers this server pays for itself, as its start resolved them (none: every line is the cap's). */
export function usageDelivery(store: Store, wake: Wake, signal = new AbortController().signal, absorbed: ReadonlySet<string> = new Set()) {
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
      // A racing adapter advances the sequence even when its checkpoint says
      // nothing about the journal. Observe again before sending or retiring the run.
      for (let attempt = 0; attempt < 3; attempt++) {
        const { live, cut, closed, completedTurn, held } = await store.usageSnapshots.latest(id, now);
        if (signal.aborted) return;
        if (!live) { idle.set(id, -1); return; }
        const run = await store.runs.get(id);
        if (!run) return;
        const final = closed && run.endedAt !== null && completedTurn === run.epoch + "." + run.endedAt;
        // A different runner can append a late charge without a local wake.
        const idleAt = final || run.purgedAt !== null ? cut.sequence : undefined;
        if (idleAt === undefined && !held) {
          const sample = await usageJournalSample(store, id, now, absorbed);
          if (!sample || signal.aborted) return;
          if (await store.usageSnapshots.recordSource(sample) === "stale") continue;
        }
        await deliver(id, now);
        if (idleAt !== undefined && sent.get(id) === idleAt) idle.set(id, idleAt);
        return;
      }
      throw new Error("Journal refresh lost the usage revision. Retry on the next scan.");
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
  // The server's own absorbed providers, read once here at its start: no run, runner or later change of the
  // environment widens what its samples leave out of a cap.
  const delivery = usageDelivery(store, adapters.usageChanged, signal, absorbedProviders(process.env));
  // A lost acknowledgement need not advance usage. Scan the outbox separately
  // so idle runs still retry and a slow sink cannot delay usage notifications.
  const scanReceipts = async (carrier: "mcp" | "web") => {
    const host = carrier === "mcp" ? adapters.mcpOutcomeHost : adapters.webOutcomeHost;
    if (!host) return;
    const journal = store.toolAdmissions;
    let after = { run_id: "", turn_id: "" };
    while (!signal.aborted) {
      const turns = await journal.pendingOutcomeTurns(after, carrier);
      if (!turns.length || signal.aborted) return;
      await Promise.all(turns.map(async key => {
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(4000)]);
        await flushToolOutcomes(journal, host, key, deadline, console.warn, carrier);
      }));
      after = turns[turns.length - 1]!;
    }
  };
  const notify = async (id: string) => {
    const run = await store.runs.get(id);
    if (run?.endedAt != null) await delivery.refresh(id, Date.now());
    else await delivery.deliver(id, Date.now());
  };
  const receive = (owner: CoverageOwner): Receive => async report => {
    signal.throwIfAborted();
    const result = await store.usageSnapshots.reportCoverage(owner, report);
    if (result === "stored") void notify(report.runId).catch(failed);
    return result;
  };
  adapters.tools(receive("tools"), signal);
  adapters.gateway(receive("gateway"), signal);
  let scanning: Promise<void> | undefined;
  const receipts: Partial<Record<"mcp" | "web", Promise<void>>> = {};
  const tick = () => {
    for (const carrier of ["mcp", "web"] as const) {
      receipts[carrier] ??= scanReceipts(carrier).catch(failed).finally(() => { delete receipts[carrier]; });
    }
    scanning ??= delivery.scan(Date.now(), failed).catch(failed).finally(() => { scanning = undefined; });
  };
  const changed = (id: string) => {
    if (!signal.aborted) void store.usageSnapshots.head(id).then(head => head && delivery.refresh(id, Date.now())).catch(failed);
  };
  const unwatch = watchUsage(store.where, (id, journal) => {
    if (journal) changed(id);
    else void notify(id).catch(failed);
  });
  const timer = setInterval(tick, 5000);
  timer.unref();
  tick();
  return {
    changed,
    stop: async () => {
      unwatch();
      clearInterval(timer);
      await Promise.all([scanning, ...Object.values(receipts)]);
      await delivery.drain();
    },
  };
}
