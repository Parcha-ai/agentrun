// A start's `files_from_run` (RunCreate, a server token's alone): the new run begins with the whole folder of an earlier
// run of the same agent, in the same workspace, that has ended. Here is the server's half: which run may be named, and
// what goes along with its files, so nothing the earlier run's reads cut is served uncut of the new one. The runner's
// half, the copy itself, is runner/earlier-folder.ts.
//
// - A run that is not there, another agent's, another workspace's or out of the caller's scope: one and the same answer.
// - The run is named with its epoch as it ended (FilesFromRun): one that went on since is not the run the start named.
// - What cuts the earlier run's files goes along: its census (run-census.ts), which says where the secrets its caller
//   handed it sat, and the values still known (what its person typed, its sign-in's pointers), sealed in the new launch as
//   values that are only cut (store/seal.ts `retired`). Both are in the new run's launch row from the moment it is made,
//   and stay there when the earlier run is deleted.
import { ApiError, invalid } from "./errors.js";
import { launchOf, RETIRED_MAX } from "./handed-values.js";
import { carriedCensus } from "./run-census.js";
import { runCutValues } from "./run-cut.js";
import type { FilesFromRun, RunLaunch } from "./run-launch.js";
import type { SignInReader } from "./run-view.js";
import { openRunLaunch, sealRunLaunch } from "./store/seal.js";
import { FINAL_STATES, type RunRow, CENSUS_UNSCANNED, type Store, StoreLaunchMissing } from "./store/store.js";
import { readKept } from "./workspace/computer-kept.js";
import { earlierFolderKey, folderFinished, folderGoingKey } from "./workspace/earlier-folder-row.js";

const FIELD = "files_from_run";
/** Whether `run`, or its folder, was deleted, whole or in part. */
export const folderGone = async (store: Pick<Store, "settings">, run: Pick<RunRow, "id" | "purgedAt">): Promise<boolean> => run.purgedAt !== null || (await store.settings.get(folderGoingKey(run.id))) !== undefined;

/** Why the folder of `run` can't be taken now: it has not ended, or its computer is still kept or being saved. */
export async function notAtRest(store: Pick<Store, "settings">, run: Pick<RunRow, "id" | "state">): Promise<"earlier_run_busy" | "earlier_run_saving" | undefined> {
  if (!FINAL_STATES.includes(run.state)) return "earlier_run_busy";
  const kept = await readKept(store.settings, run.id);
  return kept !== undefined && !kept.ending && !kept.ended ? "earlier_run_saving" : undefined;
}

const refused = (reason: string, message: string, retryable: boolean): ApiError => new ApiError("agent_not_runnable", message, { retryable, details: { reason, field: FIELD } });

export type EarlierRuns = {
  /** The run a start names, as its launch keeps it; refused in words when it can't be taken. */
  readonly named: (agentId: string, id: string) => Promise<FilesFromRun>;
  /** The launch row's sealed part and census for run `runId` started with `from`'s files, over what the start sealed. */
  readonly carried: (runId: string, from: FilesFromRun, sealed: Uint8Array | null | undefined) => Promise<{ readonly sealed?: Uint8Array | null; readonly census?: string }>;
};

export function earlierRuns({ store, sealKey, signIns, outOfScope }: { readonly store: Store; readonly sealKey: Buffer | undefined; readonly signIns?: SignInReader; readonly outOfScope: (runId: string) => Promise<boolean> }): EarlierRuns {
  return {
    named: async (agentId, id) => {
      const run = await store.runs.get(id);
      const same = run !== undefined && run.purgedAt === null && run.agentId === agentId && !(await outOfScope(id)) && ((await store.runs.workspace(id)) ?? null) === ((await store.agents.workspace(agentId)) ?? null);
      if (!same) throw invalid([{ field: FIELD, reason: "not_found", message: `This agent has no run ${id} here to take files from.` }]);
      const why = await notAtRest(store, run);
      if (why === "earlier_run_busy") throw refused(why, `Run ${id} has not ended, so its files can't be taken yet: start again once it has.`, true);
      if (why) throw refused(why, `Run ${id}'s last files are still being saved: start again in a moment.`, true);
      const launch: RunLaunch | undefined = await launchOf(store, id);
      const none = run.epoch === 0 || (await folderGone(store, run)) || !launch || launch.pane !== undefined || launch.existingComputer !== undefined || launch.hold?.agent === false || launch.native !== undefined;
      if (none) throw refused("earlier_run_no_folder", `Run ${id} has no folder of its own to take files from.`, false);
      if (launch.filesFromRun && !folderFinished(await store.settings.get(earlierFolderKey(id)))) {
        throw refused("earlier_run_no_folder", `Run ${id} never had all the files it was started with, so its folder is not taken.`, false);
      }
      return { run: id, epoch: run.epoch };
    },
    carried: async (runId, from, sealed) => {
      const cut = await runCutValues({ serverSecrets: () => [], ...(signIns ? { signIns } : {}), sealKey }, store, from.run);
      if (cut === "unreadable") return { census: CENSUS_UNSCANNED };
      const census = carriedCensus(await store.runs.launchWithCensus(from.run).then((row) => row.census, (error: unknown) => {
        if (error instanceof StoreLaunchMissing) return null;
        throw error;
      }));
      const said = [...new Set(cut.values)];
      if (!said.length) return census !== undefined ? { census } : {};
      if (!sealKey) return { census: CENSUS_UNSCANNED };
      const held = openRunLaunch(sealKey, runId, sealed ?? null);
      if (!held) return { census: CENSUS_UNSCANNED };
      const retired = [...new Set([...(held.retired ?? []), ...said])];
      return { sealed: sealRunLaunch(sealKey, runId, { ...held, ...(retired.length > RETIRED_MAX ? { lost: true as const } : { retired }) }), ...(census !== undefined ? { census } : {}) };
    },
  };
}
