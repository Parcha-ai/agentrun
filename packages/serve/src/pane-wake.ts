// A person's attach to a parked pane (agent-attach.ts paneAttach) is the one wake a person makes: a pane parks only once
// nothing has worked for its idle time and no TUI is attached, so a working agent never reaches it. With turn budgets,
// that wake also opens the run's next usage turn (store runs.wakeTurn), after its usage is observed again here: a parked
// run's time is not otherwise sampled, so its last cut has gone stale. Each step that fails or runs past its time leaves
// the wake as before, on the same turn, and an observation past its time writes nothing more once its next step comes;
// a write already under way is checked against the head and the claim it read, so one a claim has passed is stale.
// No part of the request reaches the store: only the run id the route checked.
import { usageJournalSample } from "./run-usage.js";
import type { Store } from "./store/store.js";
import { enabled as liveUsage, sampleTime } from "./usage-sampler.js";

/** How long an attach waits for the parked run's usage to be observed before it wakes it on its current turn: what a
 *  person's first attach after a park may wait beyond today's wake. */
export const PANE_WAKE_SAMPLE_MS = 1_000;

export function paneWake(store: Store, env: NodeJS.ProcessEnv, now: () => number = Date.now, sampleMs = PANE_WAKE_SAMPLE_MS): (runId: string, signal?: AbortSignal) => Promise<boolean> {
  return async (runId, signal) => {
    // One bound for the whole wake, the sampling and the turn's wake both: past it, or once the attach gives up (`signal`),
    // the pane is woken on its turn. A turn's wake still waiting on the run's commands then finds `gone` aborted under
    // its locks and opens no turn.
    const gone = new AbortController();
    // Listened to before anything can abort it: an attach that gave up already ends the wait at once.
    const bound = new Promise<undefined>((resolve) => gone.signal.addEventListener("abort", () => resolve(undefined), { once: true }));
    const timer = setTimeout(() => gone.abort(), sampleMs);
    const quit = () => gone.abort();
    signal?.addEventListener("abort", quit, { once: true });
    if (signal?.aborted) gone.abort();
    const late = () => gone.signal.aborted;
    try {
      // The bound covers every read from the attach on, the run's own head and launch among them.
      const observed = await Promise.race([
        (async () => {
          const head = await store.usageSnapshots.head(runId);
          // Only a protected run whose usage is sampled live opens its next turn: any other run's time is never sampled,
          // and sampling it here would start a browser index its later browser entries never reach.
          if (late() || !head?.turnBudgetV1 || !await liveUsage(store, runId)) return false;
          const sample = await usageJournalSample(store, runId, now());
          if (late() || !sample) return false;
          // A journal sample another producer superseded refreshed nothing: the turn stays as it is.
          if (await store.usageSnapshots.recordSource(sample) === "stale" || late()) return false;
          // Bound to the epoch the journal was read at: a claim taken since makes the time sample write nothing.
          await sampleTime(store, runId, now, env, sample.claimEpoch);
          return true;
        })().catch(() => false),
        bound,
      ]);
      if (!observed || late()) return await store.runs.wake(runId);
      // A turn's wake the store refuses (busy with the run's commands, say), or one past the bound, wakes the pane on its
      // current turn.
      const turned = await Promise.race([store.runs.wakeTurn(runId, gone.signal).then(({ woken }) => woken, () => undefined), bound]);
      return turned ?? await store.runs.wake(runId);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", quit);
    }
  };
}
