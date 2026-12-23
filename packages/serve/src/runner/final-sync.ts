// A synced folder's final sync, made before the run's end or park is written (the spec's beforeRelease), so it runs under
// the run's live claim: a failure, or a sync that did not finish within its deadline, is said on the run's root
// (FOLDER_SYNC_FAILED), where a release after the end could say it nowhere (the fence refuses every write once the claim
// is gone). The run goes on to its end or park whatever the sync answered: its outcome is the run's own. The release that
// lets the computer go after makes no second sync (resolve-computer.ts StartedComputer.final).
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Result } from "@parcha/agentrun-computer";
import { type Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { FOLDER_SYNC_FAILED } from "../timeline/index.js";
import type { ClaimComputer } from "../workspace/computer-for-claim.js";
import type { SettleHook } from "./loop/release.js";
import { FINAL_SYNC_MS, finalSyncFailedLine, type LostCopy, lostWithin } from "../workspace/synced-folder.js";

/** How long the final sync has (workspace/synced-folder.ts FINAL_SYNC_MS, where a park's keep reads it too). */
export { FINAL_SYNC_MS };

type FinalSync = NonNullable<ClaimComputer["finalSync"]>;
type Told = { readonly runId: string; readonly log: (line: string) => void; readonly deadlineMs?: number };
type ReleaseHook = (harness: Pick<Harness, "commit">) => Promise<void>;

/** What the run's root says of a final sync that did not land: never the provider's words. */
const finalSyncFailedWords = (timedOutAfterMs: number | undefined): string =>
  timedOutAfterMs === undefined
    ? "The run's final sync failed, so files written in its computer since the last sync may be missing from the run's folder."
    : `The run's final sync did not finish within ${Math.round(timedOutAfterMs / 1000)} s, so files written in its computer since the last sync may be missing from the run's folder.`;

/** `lost` said on the run's root, in one commit under the claim (FOLDER_SYNC_FAILED). */
async function sayLost(lost: LostCopy, provider: string, deadlineMs: number, harness: Pick<Harness, "commit">): Promise<void> {
  const timedOut = lost.code === "timeout";
  const data = { words: finalSyncFailedWords(timedOut ? deadlineMs : undefined), code: lost.code, timed_out: timedOut, deadline_ms: deadlineMs, provider, at: Date.now() };
  await harness.commit(async (tx) => void (await tx.appendEntry(ROOT_CONVERSATION_ID, { kind: FOLDER_SYNC_FAILED, data })), BACKGROUND_CONTEXT);
}

/** A hook that makes one copy of the claim's folder, cut at its deadline; a failure or a cut said on the runner's log as
 *  one alertable line (`final_sync_failed`: the run, the provider and a code), then on the run's root in one commit under
 *  the claim. A claim lost by then has that commit refused by its fence, as any write, and it is not tried again (the
 *  loop's release says the refusal). A copy that finds its computer gone already says nothing. */
function copyHook(copy: () => Promise<Result<void> | undefined>, provider: string, told: Told): ReleaseHook {
  return async (harness) => {
    const deadlineMs = told.deadlineMs ?? FINAL_SYNC_MS;
    const lost = await lostWithin(async () => (await copy()) ?? { ok: true, value: undefined }, deadlineMs);
    if (!lost) return;
    told.log(finalSyncFailedLine({ run: told.runId, provider, code: lost.code, deadlineMs }));
    await sayLost(lost, provider, deadlineMs, harness);
  };
}

/** The beforeRelease hook of a claim's final sync. */
export const finalSyncRelease = (final: Pick<FinalSync, "provider" | "sync">, told: Told): ReleaseHook => copyHook(() => final.sync(), final.provider, told);

/** The park's keep as a spec hands it to the loop (AdapterRunSpec.keep): the computer's own (ClaimComputer.keepRow), and
 *  when the copy it makes of a synced folder did not land, that said on the run's root under the claim, before the park's
 *  seal: the computer goes, and with it what was written there since the final sync. Its log line is the keep's own. A
 *  keep refused for any other reason says nothing. Undefined where the computer keeps nothing. */
export function keepOf(computer: Pick<ClaimComputer, "keeps" | "keepRow" | "finalSync">): ((deadline: number | undefined, harness: Pick<Harness, "commit">) => Promise<boolean>) | undefined {
  if (!computer.keeps || !computer.keepRow) return undefined;
  return async (deadline, harness) => {
    if (await computer.keepRow!(deadline)) return true;
    const lost = await computer.finalSync?.lostAtKeep();
    if (lost) await sayLost(lost, computer.finalSync!.provider, FINAL_SYNC_MS, harness);
    return false;
  };
}

/** A claim's computer's part of the run's release: its synced folder's final sync on the spec's beforeRelease, a copy of
 *  that folder before a job's end is kept for the run's look-back (beforeJobEnd: every reader serves the run as ended
 *  from then, and its final sync comes only after the look-back, so a run read as ended says a copy that failed), and its
 *  time booked up to now on its settle (`settle`, compute-cost.ts), registered after the final sync and run after it,
 *  so the booking holds the sync's time. At the run's end the settle comes after the project capture, still before the
 *  end's cost is read, so the capture's time is the run's too; the meter's stretches stop when the end begins
 *  (`ending`), so a refused stretch never pauses a run that is ending (adapter-loop.ts HostLifecycle.settle). */
export function registerComputerRelease(register: { beforeRelease(hook: (harness: Harness) => void | Promise<void>): void; beforeJobEnd(hook: (harness: Harness) => void | Promise<void>): void; settle(hook: SettleHook): void }, computer: Pick<ClaimComputer, "finalSync" | "settle" | "ending">, told: Told): void {
  const { finalSync, settle, ending } = computer;
  if (finalSync) {
    register.beforeJobEnd(copyHook(() => finalSync.copy(), finalSync.provider, told));
    register.beforeRelease(finalSyncRelease(finalSync, told));
  }
  if (settle) register.settle({ ending: () => ending?.(), settle: () => settle() });
}
