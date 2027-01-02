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
// - A run that can't be exported (given-place.ts) can't be started from: asked here, and by the copy before and after it.
// - A run whose last files could not all be saved is taken, and the start's answer says so (`warnings`).
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { ApiError, type InputIssue, invalid } from "./errors.js";
import { holdsPlace } from "./given-place.js";
import { launchOf, RETIRED_MAX } from "./handed-values.js";
import { runCutValues } from "./run-cut.js";
import type { FilesFromRun, RunLaunch } from "./run-launch.js";
import type { SignInReader } from "./run-view.js";
import { openRunLaunch, sealRunLaunch } from "./store/seal.js";
import { FINAL_STATES, type RunRow, CENSUS_UNSCANNED, type Store, StoreLaunchMissing } from "./store/store.js";
import { FOLDER_SYNC_FAILED, FOLDER_SYNC_LANDED, unlandedOf } from "./timeline/timeline.js";
import { packState } from "./workspace/packed-folder.js";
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

/** Whether a last copy of run `id`'s folder did not land (its view's `folder_sync_failed`). `between`: awaited between two
 *  pages of the scan. */
export async function filesMayBeMissing(store: Pick<Store, "readJournal">, id: string, between?: () => Promise<void>): Promise<boolean> {
  const journal = store.readJournal(id, { withoutState: true });
  try {
    if ((await journal.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)) === undefined) return false;
    const notes: { readonly kind?: string; readonly data?: unknown }[] = [];
    let cursor: Parameters<typeof journal.scanEntries>[2];
    do {
      const page = await journal.scanEntries({ conversationId: ROOT_CONVERSATION_ID, order: "ascending" }, 500, cursor, BACKGROUND_CONTEXT);
      notes.push(...page.items.filter(({ kind }) => kind === FOLDER_SYNC_FAILED || kind === FOLDER_SYNC_LANDED));
      cursor = page.next;
      if (cursor !== undefined) await between?.();
    } while (cursor !== undefined);
    return unlandedOf(notes).length > 0;
  } finally {
    await journal.close(BACKGROUND_CONTEXT);
  }
}

/** What a create's answer says of a run started with `from`'s files where some may be missing. */
export const missingFilesWarning = (from: FilesFromRun): InputIssue => ({
  field: FIELD, reason: "files_may_be_missing",
  message: `Run ${from.run}'s last files could not all be saved, so files it wrote last may be missing from this run's folder too.`,
});

const refused = (reason: string, message: string, retryable: boolean): ApiError => new ApiError("agent_not_runnable", message, { retryable, details: { reason, field: FIELD } });

export type EarlierRuns = {
  /** The run a start names, as its launch keeps it; refused in words when it can't be taken. */
  readonly named: (agentId: string, id: string) => Promise<FilesFromRun>;
  /** The launch row's sealed part and census for run `runId` started with `from`'s files, over what the start sealed. */
  readonly carried: (runId: string, from: FilesFromRun, sealed: Uint8Array | null | undefined) => Promise<{ readonly sealed?: Uint8Array | null; readonly census?: string }>;
};

/** Why a run started with an earlier run's files that does not have them all can't be exported, as its view and its export say it. */
export const FILES_INCOMPLETE = "files_incomplete";

/** Whether run `runId` was started with an earlier run's files and never had them all: its launch names that run, or its
 *  copy was begun, and the copy never came to its end (runner/earlier-folder.ts). */
export async function filesUnfinished(store: Pick<Store, "runs" | "settings">, runId: string, launch?: RunLaunch): Promise<boolean> {
  const row = await store.settings.get(earlierFolderKey(runId));
  return !folderFinished(row) && (row !== undefined || (launch ?? (await launchOf(store, runId)))?.filesFromRun !== undefined);
}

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
      if (await filesUnfinished(store, id)) {
        throw refused("earlier_run_no_folder", `Run ${id} never had all the files it was started with, so its folder is not taken.`, false);
      }
      if (await holdsPlace(store, id)) throw refused("earlier_run_not_exportable", `Run ${id} can't be exported, so no run can be started from it.`, false);
      const saved = await packState(store.settings, run);
      const missing = launch.filesFromRun?.missing || (saved && (!saved.pack || saved.incomplete)) || await filesMayBeMissing(store, id);
      return { run: id, epoch: run.epoch, ...(missing ? { missing: true as const } : {}) };
    },
    carried: async (runId, from, sealed) => {
      const cut = await runCutValues({ serverSecrets: () => [], ...(signIns ? { signIns } : {}), sealKey }, store, from.run);
      if (cut === "unreadable") return { census: CENSUS_UNSCANNED };
      // That run's census goes along as it is, whatever it says: each file is cut where that run's end counted it, and any
      // other is withheld, as in a later turn of the same run. The folder may hold what came after the count.
      const census = await store.runs.launchWithCensus(from.run).then((row) => row.census ?? undefined, (error: unknown) => {
        if (error instanceof StoreLaunchMissing) return undefined;
        throw error;
      });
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
