import { hostname } from "node:os";
import { keepPresence, type Presence, refusedEnd } from "../runner/presence.js";
import type { Store } from "../store/index.js";

export function startRefusedSweep(
  store: Pick<Store, "runners" | "runs">, refusedNow: () => Promise<string | undefined>, intervalMs: number,
) {
  let refusedSweep: Promise<void> = Promise.resolve();
  let refusedStopped = false;
  const sweepRefused = () => {
    refusedSweep = refusedSweep.then(async () => {
      if (refusedStopped) return;
      const words = await refusedNow();
      if (words !== undefined && !refusedStopped) await store.runs.failUnclaimed(refusedEnd(words));
    }).catch((error: Error) => void process.stderr.write(`agentrun-serve: the runs queued while no runner here can take them could not be failed: ${error.message}\n`));
    return refusedSweep;
  };
  const refusedTimer = setInterval(() => void sweepRefused(), intervalMs);
  refusedTimer.unref();

  // The runner beside this server, when its run isolation was refused (cli.ts): its word, kept in this store until the stop.
  let refusedBeside: Presence | undefined;
  return {
    refuseRuns: (words: string) => {
      if (refusedBeside || refusedStopped) return;
      refusedBeside = keepPresence(store.runners, `${hostname()}:${process.pid}:beside`, words, { warn: (line) => void process.stderr.write(`agentrun-serve: ${line}\n`) });
      // The runs it left queued fail now, not at the next sweep.
      void sweepRefused();
    },
    cancel() {
      refusedStopped = true;
      clearInterval(refusedTimer);
    },
    get current() { return refusedSweep; },
    get beside() { return refusedBeside; },
  };
}
