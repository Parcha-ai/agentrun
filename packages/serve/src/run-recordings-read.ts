// GET /runs/{id}/recordings: which computer a run has, by its kind, and the videos recorded of it, as the run read lists
// them (store-view.ts), for a caller that needs nothing else of the run. It reads the run's row, launch, revision and
// recordings, and the run's cut, never its timeline, so it costs the same however long the run grew. It is made anew at
// each read, never from a kept answer (kept-answers.ts).
import { ApiError } from "./errors.js";
import type { ComputerKind } from "./computer-setting.js";
import { type RunCut, underCut } from "./run-cut.js";
import { readLaunchBody } from "./run-launch.js";
import { type RecordingView, shownRecordings } from "./run-recordings.js";
import type { ViewDeps } from "./store-view.js";
import { type Store, StoreLaunchMissing } from "./store/store.js";
import { runKindAndState } from "./store-reads/runs.js";
import { settingOf } from "./workspace/computer-for-claim.js";

export type RunRecordings = { run_id: string; computer: { kind: Exclude<ComputerKind, "none"> } | null; recordings: RecordingView[] };

export interface RunRecordingsDeps {
  readonly recordings: NonNullable<ViewDeps["recordings"]>;
  /** The run's cut (run-cut.ts runCutValues). */
  cut(runId: string): Promise<RunCut>;
  /** What a deleted run is refused with. */
  purged(row: NonNullable<Awaited<ReturnType<Store["runs"]["get"]>>>): ApiError;
}

/** The kind this run's claim reads (settingOf): the revision's it runs on, never its agent's newest, else its start's place. */
async function kindOf(store: Store, runId: string, revisionId: string): Promise<ComputerKind | undefined> {
  const place = await store.runs.launch(runId).then((row) => readLaunchBody(row.body)?.place, (error: unknown) => {
    if (error instanceof StoreLaunchMissing) return undefined;
    throw error;
  });
  return (await settingOf({ revisionId, ...(place ? { place } : {}) }, store))?.kind as ComputerKind | undefined;
}

/** Run `runId`'s computer and recordings; undefined when there is no such run. A run whose cut can't be read lists no
 *  recording, as its run read lists none. */
export async function runRecordings(store: Store, runId: string, deps: RunRecordingsDeps): Promise<RunRecordings | undefined> {
  const run = await store.runs.get(runId);
  if (!run) return undefined;
  if (run.purgedAt !== null) throw deps.purged(run);
  const kind = await kindOf(store, runId, run.revisionId);
  const recordings = await underCut(() => deps.cut(runId), async (cut) => {
    if (cut === "unreadable") return [];
    // Its state as the run read says it (readRun): a run a person stopped may go on, so its files are not over yet.
    const row = await store.runs.get(runId);
    const now = await runKindAndState(store, runId);
    if (!row || !now) return [];
    return shownRecordings(await deps.recordings(row.agentId, runId, now.state === "running" ? null : (row.endedAt ?? Date.now())), cut.values);
  });
  // A delete that landed while this read went is answered as one, never with what it removed.
  const after = await store.runs.get(runId);
  if (!after) return undefined;
  if (after.purgedAt !== null) throw deps.purged(after);
  return { run_id: runId, computer: kind === undefined || kind === "none" ? null : { kind }, recordings };
}
