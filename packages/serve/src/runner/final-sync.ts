// A synced folder's final sync, made before the run's end or park is written (the spec's beforeRelease), so it runs under
// the run's live claim: a failure, or a sync that did not finish within its deadline, is said on the run's root
// (FOLDER_SYNC_FAILED), where a release after the end could say it nowhere (the fence refuses every write once the claim
// is gone). The run goes on to its end or park whatever the sync answered: its outcome is the run's own. The release that
// lets the computer go after makes no second sync (resolve-computer.ts StartedComputer.final).
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { logLine } from "../print.js";
import { FOLDER_SYNC_FAILED } from "../timeline/index.js";
import type { ClaimComputer } from "../workspace/computer-for-claim.js";

/** How long the final sync has before the run's end or park goes on without it: well inside the release's bound
 *  (loop-contract.ts releaseBoundMs, 35 s by default), so the hooks after it (the computer's time booked, an MCP job's
 *  hold, a browser's release) keep their room. A sync still running then is left; the release lets the computer go. */
export const FINAL_SYNC_MS = 15_000;

type FinalSync = NonNullable<ClaimComputer["finalSync"]>;
type Told = { readonly runId: string; readonly log: (line: string) => void; readonly deadlineMs?: number };
type ReleaseHook = (harness: Pick<Harness, "commit">) => Promise<void>;

/** What the run's root says of a final sync that did not land: never the provider's words. */
const finalSyncFailedWords = (timedOutAfterMs: number | undefined): string =>
  timedOutAfterMs === undefined
    ? "The run's final sync failed, so files written in its computer since the last sync may be missing from the run's folder."
    : `The run's final sync did not finish within ${Math.round(timedOutAfterMs / 1000)} s, so files written in its computer since the last sync may be missing from the run's folder.`;

/** The beforeRelease hook of a claim's final sync: the sync, cut at its deadline; a failure or a cut said on the runner's
 *  log as one alertable line (`final_sync_failed`: the run, the provider and a code), then on the run's root in one commit
 *  under the claim. A claim lost by then has that commit refused by its fence, as any write, and it is not tried again
 *  (the loop's release says the refusal). A sync that finds its computer gone already says nothing. */
export function finalSyncRelease(final: FinalSync, told: Told): ReleaseHook {
  return async (harness) => {
    const deadlineMs = told.deadlineMs ?? FINAL_SYNC_MS;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"late">((resolve) => {
      timer = setTimeout(() => resolve("late"), deadlineMs);
      timer.unref();
    });
    // What it answered, by its code alone: a sync that throws answers `failed`.
    let answered: { readonly code?: string } | undefined | "late";
    try {
      const syncing = Promise.resolve()
        .then(() => final.sync())
        .then((synced): { readonly code?: string } | undefined => (synced === undefined ? undefined : synced.ok ? {} : { code: String(synced.error.code) }), () => ({ code: "failed" }));
      answered = await Promise.race([syncing, late]);
    } finally {
      clearTimeout(timer);
    }
    if (answered === undefined || (answered !== "late" && answered.code === undefined)) return;
    const timedOut = answered === "late";
    const code = answered === "late" ? "timeout" : answered.code!;
    told.log(logLine("final_sync_failed", { run: told.runId, provider: final.provider, level: "error", code, deadline_ms: deadlineMs }));
    const data = { words: finalSyncFailedWords(timedOut ? deadlineMs : undefined), code, timed_out: timedOut, deadline_ms: deadlineMs, provider: final.provider };
    await harness.commit(async (tx) => void (await tx.appendEntry(ROOT_CONVERSATION_ID, { kind: FOLDER_SYNC_FAILED, data })), BACKGROUND_CONTEXT);
  };
}

/** A claim's computer's part of the run's release, registered on the spec's beforeRelease in order: its synced folder's
 *  final sync first, so the booking after it holds the sync's time, then its time booked up to now (`settle`,
 *  compute-cost.ts). A computer with no synced folder registers its booking alone, as before the final sync moved here.
 *  `capturesProject`: the run captures a moved project at its end (the spec's projectCheckpoint), after these hooks. Its
 *  capture settles and syncs the folder itself (project-checkpoint.ts), and each of those waits behind any sync before it
 *  (synced-folder.ts syncOf): a final sync left at its deadline would hold the capture, and the run's end, forever. Such a
 *  run makes no final sync here; the capture's own sync is the folder's last before the end, a failure of it said in the
 *  checkpoint, and the release after the end syncs as before (resolve-computer.ts StartedComputer.final). */
export function registerComputerRelease(register: (hook: (harness: Harness) => void | Promise<void>) => void, computer: Pick<ClaimComputer, "finalSync" | "settle">, told: Told & { readonly capturesProject?: boolean }): void {
  const { finalSync, settle } = computer;
  if (finalSync && !told.capturesProject) register(finalSyncRelease(finalSync, told));
  if (settle) register(() => settle());
}
