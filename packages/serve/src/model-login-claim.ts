// The server's check of a `model_login` ask (learning-judge.ts) against its own records, made before the launch hook's
// host is asked and again before the host's answer is handed on. An ask goes to the host only while the claim that made it
// (its run and epoch) still holds the run, only for the connection and generation the run's launch names, and only under
// the one worker key that claim first asked with. So a runner that lost the run, a run that ended, and a second worker in
// one claim are each refused, in words. The claim is read by the store's own fence (store/fence.ts), in the transaction
// that keeps the key, so it is held exactly where the runner's own writes for the run would be. A new claim of the run
// brings its own key, which takes the earlier claim's place.
//
// A consistency check, not a boundary against a runner that is itself compromised: every runner shares the server's store,
// where these records are, so what they say is only as good as the runners that write them.
import { modelLoginKeyOf } from "./model-access.js";
import type { ModelLoginQuestion } from "./learning-judge.js";
import { readLaunchBody } from "./run-launch.js";
import type { Claim, Store } from "./store/store.js";

/** Why the server does not put `ask` to the host, or hand on its answer, in words; undefined where it may. Never throws. */
export type ModelLoginCheck = (ask: ModelLoginQuestion) => Promise<string | undefined>;

/** The key a claim asked with, kept under modelLoginKeyOf until the run is purged or deleted. */
type KeptKey = { readonly v: 1; readonly epoch: number; readonly key: string };

export function modelLoginCheck(store: { readonly settings: Pick<Store["settings"], "get" | "putIfAbsent" | "replaceIf">; readonly runs: Pick<Store["runs"], "launch"> }): ModelLoginCheck {
  return async (ask) => {
    try {
      const access = readLaunchBody((await store.runs.launch(ask.run_id)).body)?.modelAccess;
      if (!access || access.provider !== ask.provider || access.connectionId !== ask.connection_id || access.generation !== ask.generation) return "the run is not on that model login";
      const slot = modelLoginKeyOf(ask.run_id);
      // The fence reads the run and the epoch alone (store/fence.ts claimFence).
      const claim: Claim = { runId: ask.run_id, epoch: ask.epoch, runner: "", until: 0, from: "running" };
      const mine: KeptKey = { v: 1, epoch: ask.epoch, key: ask.worker_public_key };
      const same = (kept: KeptKey) => kept.epoch === mine.epoch && kept.key === mine.key;
      let kept = (await store.settings.get(slot)) as KeptKey | undefined;
      if (kept === undefined) {
        kept = (await store.settings.putIfAbsent(slot, mine, undefined, claim)) as KeptKey;
        if (same(kept)) return undefined;
      }
      // A repeat of the claim's own ask writes its row again as it is: the write is what checks the claim.
      if (kept.epoch !== mine.epoch || same(kept)) {
        if (await store.settings.replaceIf(slot, kept, mine, claim)) return undefined;
        return "another ask for the run came at the same time";
      }
      return "this claim of the run already asked with another worker key";
    } catch (error) {
      if ((error as { kind?: unknown } | null)?.kind === "fenced") return "the claim that asked no longer holds the run (the run ended, or another claim took it)";
      return "the claim that asked could not be checked";
    }
  };
}
