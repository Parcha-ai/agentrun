import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { BoundTimer } from "./runner/loop.js";
import type { RunnerStore } from "./runner/store-port.js";
import { StoreLaunchMissing, type Store } from "./store/store.js";
import type { ReleaseRecord } from "./store/balance-control.js";
import type { TimeSource } from "./store/usage-snapshots.js";
import type { EntryLike } from "./timeline/index.js";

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
async function browserEntries(store: Store, runId: string) {
  const journal = store.readJournal(runId, { light: true, keep: 256 });
  const entries: EntryLike[] = [];
  try {
    // A new claim may have no root conversation yet.
    if (!await journal.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)) return entries;
    let cursor;
    do {
      const page = await journal.scanEntries({ conversationId: ROOT_CONVERSATION_ID, order: "ascending" }, 500, cursor, BACKGROUND_CONTEXT);
      for (const entry of page.items) if (entry.kind.startsWith("agentrun.browser")) entries.push(entry as EntryLike);
      cursor = page.next;
    } while (cursor !== undefined);
  } finally {
    await journal.close(BACKGROUND_CONTEXT);
  }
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
  const result = entries.filter(e => e.kind !== kind || !ends.has((e.data as { tag: string }).tag));
  for (const [tag, at] of ends) if (at !== undefined) {
    result.push({ ...entries[0]!, kind, data: { tag, ended_at: new Date(at).toISOString() } });
  }
  return result;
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
    const observation = await store.snapshot(async snapshot => {
      const through = now();
      const attempts = await snapshot.runAttempts.forRun(runId);
      const history = { attempts, turns, through, env };
      const evidence = source === "compute_time"
        ? computeTime(history, await snapshot.computerIntervals.forRun(runId))
        : browserTime(history, await browserEntries(snapshot, runId));
      return { ...evidence, observedThrough: new Date(through).toISOString() };
    });
    // A failed compare requires an entirely new observation, including time.
    const age = now() - Date.parse(observation.observedThrough);
    try {
      const result = await usage.recordTimeSample({
        ...observation, complete: observation.complete && age >= 0 && age < STALE_MS,
        runId, turnId: head.turnId, revision: head.sequence + 1, source, claimEpoch: run.epoch,
      });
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
  env: NodeJS.ProcessEnv = process.env, failed: (error: unknown) => void) {
  const reader = timeReader(store);
  if (!reader) return;
  const { runId, epoch } = claim;
  let timer: unknown;
  let finished = false;
  let pending: Promise<void> | undefined;

  const tick = async () => {
    const started = clock.now();
    pending = sampleTime(reader, runId, () => clock.now(), env, epoch).catch(failed);
    await pending;
    if (!finished) timer = clock.setTimeout(tick, Math.max(0, PERIOD_MS - (clock.now() - started)));
  };
  if (!await enabled(reader, runId)) return;
  await tick();
  return {
    async finish() {
      finished = true;
      clock.clearTimeout(timer);
      await pending;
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
