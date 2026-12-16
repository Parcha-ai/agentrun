import { randomUUID } from "node:crypto";
import { wakeCommands } from "./store/command-wake.js";
import { type ReleaseRecord, type Resource, sameResource } from "./store/balance-control.js";
import type { Store } from "./store/store.js";

export interface ReleaseClock {
  now(): number;
  monotonic(): number;
  processId: string;
}
export const releaseClock: ReleaseClock = { now: Date.now, monotonic: () => performance.now(), processId: randomUUID() };

export function releaseStart(clock = releaseClock) {
  return { startedAt: clock.now(), tick: clock.monotonic(), processId: clock.processId };
}

export function signalRelease(store: Store, runId: string) {
  wakeCommands(store.where, { runId, what: "written" });
  requestRelease(store);
}

/** Idempotently release this exact generation. Acknowledgement of deletion
 * leaves the result undefined until the provider confirms billing stopped. */
export type ReleaseResource = (input: {
  runId: string; turnId: string; releaseId: string; pauseId?: string; resource: Readonly<Resource>; signal: AbortSignal;
}) => Promise<{ resource: Resource; billingStoppedAt: number } | undefined>;

export async function releasePending(store: Store, release?: ReleaseResource, clock = releaseClock) {
  const pending = await store.balance.pending();
  await Promise.all(pending.map(async ({ runId, pause, taken }) => {
    if (!taken) await store.balance.recover(runId);
    const open = pause.resources.filter(r => r.closedAt === undefined);
    if (!open.length) return store.balance.confirm(runId, pause.release_id, undefined);
    if (!release) return;
    // Keep provider work parallel. Publish confirmations in arrival order
    // so the samples of a wide release do not all race the same revision.
    let publishing = Promise.resolve();
    await Promise.all(open.map(async resource => {
      const controller = new AbortController();
      let timer: NodeJS.Timeout | undefined;
      try {
        const result = await Promise.race([
          release({ runId, turnId: pause.turn_id, releaseId: pause.release_id, pauseId: pause.pause_id, resource: { ...resource }, signal: controller.signal }),
          new Promise<undefined>(resolve => { timer = setTimeout(() => { controller.abort(); resolve(undefined); }, 2000); }),
        ]);
        if (!result || !sameResource(result.resource, resource)) return;
        const elapsedMs = clock.processId === pause.processId ? clock.monotonic() - pause.tick : clock.now() - pause.startedAt;
        clearTimeout(timer);
        publishing = publishing.catch(() => {}).then(() => store.balance.confirm(runId, pause.release_id,
          { ...resource, closedAt: result.billingStoppedAt, elapsedMs }));
        await publishing;
      } catch {
        console.warn("Balance release remains unconfirmed. Retrying.");
      } finally { clearTimeout(timer); }
    }));
  }));
}

const watchers = new WeakMap<Store, () => void>();
export function requestRelease(store: Store) { watchers.get(store)?.(); }

export function watchReleases(store: Store, release?: ReleaseResource) {
  let active: Promise<void> | undefined;
  let again = false;
  const poll = () => {
    if (active) { again = true; return; }
    active = releasePending(store, release).catch(() => {
      console.warn("Unable to reconcile balance releases. Retrying.");
    }).finally(() => {
      active = undefined;
      if (again && watchers.has(store)) { again = false; poll(); }
    });
  };
  watchers.set(store, poll);
  poll();
  const timer = setInterval(poll, 1000).unref();
  return async () => { clearInterval(timer); watchers.delete(store); await active; };
}

/** Group trials by provider, class and concurrency before summarizing. A
 * partial set never contributes a duration or certifies a bound. */
export function releaseStats(trials: readonly ReleaseRecord[]) {
  const values = trials.flatMap(t => t.finished && t.resources.length && t.resources.every(r => r.elapsedMs !== undefined)
    ? [Math.max(...t.resources.map(r => r.elapsedMs!))] : []).sort((a, b) => a - b);
  const count = values.length;
  const p99Ms = values[Math.ceil(count * 0.99) - 1] ?? null;
  return { count, unresolved: trials.filter(t => !t.finished || t.resources.length).length - count, p99Ms, maximumMs: values.at(-1) ?? null,
    tailMs: p99Ms === null ? [] : values.filter(ms => ms > p99Ms) };
}
