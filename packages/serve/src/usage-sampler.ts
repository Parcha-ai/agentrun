import type { BoundTimer } from "./runner/loop.js";
import type { RunnerStore } from "./runner/store-port.js";
import { StoreLaunchMissing, type Store } from "./store/store.js";
import type { ReleaseRecord } from "./store/balance-control.js";
import type { TimeSource } from "./store/usage-snapshots.js";

const PERIOD_MS = 5000;
const STALE_MS = 15000;
type Clock = BoundTimer & { now(): number };
type Reader = Pick<Store, "usageSnapshots" | "snapshot"> & {
  readonly runs: Pick<Store["runs"], "get" | "launch">;
};

async function enabled(store: Reader, runId: string) {
  try {
    const { body } = await store.runs.launch(runId);
    return (body as { features?: { live_usage_v1?: boolean } } | null)?.features?.live_usage_v1 === true;
  } catch (error) {
    if (error instanceof StoreLaunchMissing) return false;
    throw error;
  }
}

/** Browser custody and charge records live only on the root. A broken read
 * must leave the last evidence alone, never replace it with an empty list. */
export async function browserEntries(store: Store, runId: string) {
  const entries = await store.usageSnapshots.browserEntries(runId);
  // A journal end can mean only that deletion was requested. During
  // balance cleanup use the provider proof, including after a runner crash.
  if (!entries.length) return entries;
  const ends = new Map<string, number | undefined>();
  for (const command of await store.commands(runId, 0)) {
    if (command.kind !== "balance_pause" && command.kind !== "resource_release") continue;
    for (const r of (command.body as ReleaseRecord).resources ?? []) {
      if (r.kind === "browser" && ends.get(r.id) === undefined) ends.set(r.id, r.closedAt);
    }
  }
  if (!ends.size) return entries;
  const kind = "agentrun.browser_session_ended";
  // Keep the first journal end's session evidence. Only the billing
  // boundary belongs to the provider, including while confirmation is pending.
  const seen = new Set<string>();
  const result: typeof entries[number][] = [];
  for (const entry of entries) {
    const data = entry.data as { tag: string };
    if (entry.kind !== kind || !ends.has(data.tag)) {
      result.push(entry);
      continue;
    }
    if (seen.has(data.tag)) continue;
    seen.add(data.tag);
    const at = ends.get(data.tag);
    result.push({ ...entry, data: { ...data, ended_at: at === undefined ? null : new Date(at).toISOString() } });
  }
  for (const [tag, at] of ends) if (at !== undefined && !seen.has(tag)) {
    result.push({ ...entries[0]!, kind, data: { tag, ended_at: new Date(at).toISOString() } });
  }
  return result;
}

// The release record owns the admitted amount. Never infer it again
// from the delivered model, a later room reading or the provider bill.
async function exceptions(store: Store, runId: string) {
  return (await store.commands(runId, 0)).flatMap(command =>
    command.kind === "resource_release" || command.kind === "balance_pause"
      ? ((command.body as ReleaseRecord).resources ?? []).filter(r => r.unexpected_variant) : []);
}

async function publish(store: Reader, runId: string, source: TimeSource, now: () => number, env: NodeJS.ProcessEnv, epoch?: number) {
  const { browserTime, computeTime } = await import("./usage-time.js");
  for (let tries = 0; tries < 3; tries++) {
    const usage = store.usageSnapshots;
    const head = await usage.head(runId);
    if (!head) throw new Error("Missing live usage head.");
    const run = await store.runs.get(runId);
    if (!run || (epoch !== undefined && run.epoch !== epoch)) return false;
    const turns = await usage.turns(runId);
    if (source === "browser_time") await usage.prepareBrowser(runId, now());
    const { observation, pending } = await store.snapshot(async snapshot => {
      const pending = await snapshot.usageSnapshots.pendingTime(runId, source);
      const through = now();
      const attempts = await snapshot.runAttempts.forRun(runId);
      const history = { attempts, turns, through, env };
      const evidence = source === "compute_time"
        ? computeTime({ ...history, exceptions: await exceptions(snapshot, runId), holds: await snapshot.usageSnapshots.computeHolds(runId),
          activeEpoch: run.claimedUntil != null && run.claimedUntil >= through ? run.epoch : null },
          await snapshot.computerIntervals.forRun(runId))
        : browserTime(history, await browserEntries(snapshot, runId));
      return { observation: { ...evidence, observedThrough: new Date(through).toISOString() }, pending };
    });
    // A failed compare requires an entirely new observation, including time.
    const age = now() - Date.parse(observation.observedThrough);
    try {
      const result = await usage.recordTimeSample({
        ...observation, complete: observation.complete && age >= 0 && age < STALE_MS,
        runId, turnId: head.turnId, revision: head.sequence + 1, source, claimEpoch: run.epoch,
      }, pending);
      if (result !== "stale") return true;
    } catch (error) {
      // A release and the periodic producer may both observe the same
      // predecessor. Only retry once a new revision is actually durable.
      const latest = await usage.head(runId);
      if (!latest || latest.sequence <= head.sequence) throw error;
    }
  }
  throw new Error("Time observation superseded repeatedly.");
}

export async function sampleTime(store: Reader, runId: string, now: () => number, env: NodeJS.ProcessEnv, epoch?: number) {
  if (await publish(store, runId, "compute_time", now, env, epoch)) {
    await publish(store, runId, "browser_time", now, env, epoch);
  }
}

/** Resource closure can follow a park or even the run's end. Read the epoch
 * again after the durable confirmation. Never borrow a later claim's epoch
 * for an earlier sample. */
export async function sampleReleased(store: Reader, runId: string, now: () => number, env: NodeJS.ProcessEnv) {
  if (await enabled(store, runId)) await sampleTime(store, runId, now, env);
}

export async function startTimeSampler(store: RunnerStore, claim: { runId: string; epoch: number }, clock: Clock,
  env: NodeJS.ProcessEnv = process.env, failed: (error: unknown) => void, shutdown?: AbortSignal) {
  const reader = timeReader(store);
  if (!reader || shutdown?.aborted) return;
  const { runId, epoch } = claim;
  let timer: unknown;
  let finished = false;
  let pending: Promise<void> | undefined;

  const stop = () => {
    finished = true;
    clock.clearTimeout(timer);
  };
  const tick = async () => {
    const started = clock.now();
    pending = sampleTime(reader, runId, () => clock.now(), env, epoch).catch(failed);
    await pending;
    if (!finished) timer = clock.setTimeout(tick, Math.max(0, PERIOD_MS - (clock.now() - started)));
  };
  if (!await enabled(reader, runId) || shutdown?.aborted) return;
  // A loop may outlive the runner's bounded close. Register before the
  // first observation so even a delayed read cannot rearm its timer.
  shutdown?.addEventListener("abort", stop, { once: true });
  await tick();
  return {
    async finish() {
      shutdown?.removeEventListener("abort", stop);
      stop();
      await pending;
      if (shutdown?.aborted) return;
      await sampleTime(reader, runId, () => clock.now(), env).catch(failed);
    },
  };
}

function timeReader(store: RunnerStore): Reader | undefined {
  if (!store.usageSnapshots || !store.snapshot || !store.runs.launch || !store.runs.get) return;
  return { usageSnapshots: store.usageSnapshots, snapshot: store.snapshot.bind(store),
    runs: { get: store.runs.get.bind(store.runs), launch: store.runs.launch.bind(store.runs) } };
}

/** Poll only runs that still have an open interval or a browser without
 * release evidence. An intervening claim invalidates the captured epoch. */
export function watchReleasedTime(store: RunnerStore, clock: Clock, env: NodeJS.ProcessEnv = process.env, failed: (error: unknown) => void) {
  const reader = timeReader(store);
  const list = store.runs.timeSources?.bind(store.runs);
  if (!reader || !list) return () => {};
  let stopped = false;
  let timer: unknown;
  const tick = async () => {
    const start = clock.now();
    try {
      const runs = await list();
      await Promise.all(runs.map(async ({ runId, epoch }) => {
        try {
          if (!stopped && await enabled(reader, runId)) await sampleTime(reader, runId, () => clock.now(), env, epoch);
        } catch (error) { failed(error); }
      }));
    } catch (error) { failed(error); }
    if (!stopped) timer = clock.setTimeout(tick, Math.max(0, PERIOD_MS - (clock.now() - start)));
  };
  timer = clock.setTimeout(tick, PERIOD_MS);
  return () => { stopped = true; clock.clearTimeout(timer); };
}
