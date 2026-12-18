// A person's attach to a parked pane (agent-attach.ts paneAttach) is the one wake a person makes: a pane parks only once
// nothing has worked for its idle time and no TUI is attached, so a working agent never reaches it. With turn budgets,
// that wake also opens the run's next usage turn (store runs.wakeTurn), after its usage is observed again here: a parked
// run's time is not otherwise sampled, so its last cut has gone stale. Each step that fails or runs past its time leaves
// the wake as before, on the same turn, and an observation past its time writes nothing more once its next step comes;
// a write already under way is checked against the head and the claim it read, so one a claim has passed is stale.
// No part of the request reaches the store: only the run id the route checked.
import { usageJournalSample } from "./run-usage.js";
import type { Store } from "./store/store.js";
import { sampleTime } from "./usage-sampler.js";

/** How long an attach waits for the parked run's usage to be observed before it wakes it on its current turn: what a
 *  person's first attach after a park may wait beyond today's wake. */
export const PANE_WAKE_SAMPLE_MS = 1_000;

export function paneWake(store: Store, env: NodeJS.ProcessEnv, now: () => number = Date.now, sampleMs = PANE_WAKE_SAMPLE_MS): (runId: string) => Promise<boolean> {
  return async (runId) => {
    const head = await store.usageSnapshots.head(runId).catch(() => undefined);
    if (!head?.turnBudgetV1) return store.runs.wake(runId);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let late = false;
    const observed = await Promise.race([
      (async () => {
        const sample = await usageJournalSample(store, runId, now());
        if (late || !sample) return false;
        await store.usageSnapshots.recordSource(sample);
        if (late) return false;
        // Bound to the epoch the journal was read at: a claim taken since makes the time sample write nothing.
        await sampleTime(store, runId, now, env, sample.claimEpoch);
        return true;
      })().catch(() => false),
      new Promise<false>((resolve) => (timer = setTimeout(() => {
        late = true;
        resolve(false);
      }, sampleMs))),
    ]);
    clearTimeout(timer);
    if (!observed) return store.runs.wake(runId);
    return (await store.runs.wakeTurn(runId)).woken;
  };
}
