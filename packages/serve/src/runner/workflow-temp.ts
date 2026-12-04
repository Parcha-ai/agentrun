// A workflow run's own folder under the machine's temporary folder (workspace/paths.ts runTempFolder): where the run
// works when its server keeps no run folder on this machine and it has no documents folder (workflow-spec.ts
// workFolderOf). It is the server user's alone (0700): private to that user, not to the run, so any process of that user
// on the machine can read it. It goes when the run ends (workflow-spec.ts, the spec's `ended`), when the run is deleted
// or purged (server.ts forgetRun), and at a runner's start for a run that ended with no runner left to remove it.
import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { FINAL_STATES, type Store } from "../store/index.js";
import { RUN_TEMP_PREFIX, runTempFolder } from "../workspace/paths.js";

const words = (error: unknown): string => (error as Error)?.message ?? String(error);

/** Removes `folder` when it is this user's own folder: whether it did. A folder not there is none, and a link there or
 *  another user's folder is left as it is. Inside a folder of this user's that is 0700 (or one under the temporary
 *  folder's sticky bit), nothing of another user's can be swapped in while it goes. */
async function removeOwn(folder: string): Promise<boolean> {
  const there = await lstat(folder).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  const uid = process.getuid?.();
  if (!there?.isDirectory() || (uid !== undefined && there.uid !== uid)) return false;
  await rm(folder, { recursive: true, force: true });
  return true;
}

/** Run `runId`'s own folder under `root` (a machine's temporary folder), removed when it is this user's own: whether it
 *  was. */
export const removeWorkflowTemp = (root: string, runId: string): Promise<boolean> => removeOwn(runTempFolder(root, runId));

export type WorkflowTempSwept = { readonly examined: number; readonly swept: number; readonly kept: number; readonly failed: number };

/**
 * At a runner's start: each run's own folder under `root` (a machine's temporary folder) whose run the store has and has
 * ended, this user's own, removed; a runner that died before the run's end, or a run ended while no runner held it,
 * left it. One of a run still going is its claims'. One of a run this store doesn't know is left too: another server on
 * this machine, with a store of its own, may be running that run. Each failure is said through `log`, never thrown.
 */
export async function sweepEndedWorkflowTemp(store: Pick<Store, "runs">, root: string, options: { log?: (line: string) => void } = {}): Promise<WorkflowTempSwept> {
  const log = options.log ?? (() => {});
  let examined = 0;
  let swept = 0;
  let kept = 0;
  let failed = 0;
  let names: string[];
  try {
    names = await readdir(root);
  } catch (error) {
    log(`workflow temp sweep: ${root} could not be read: ${words(error)}`);
    return { examined, swept, kept, failed: 1 };
  }
  for (const name of names) {
    if (!name.startsWith(RUN_TEMP_PREFIX)) continue;
    const runId = name.slice(RUN_TEMP_PREFIX.length);
    // A name that is no run's id is no run's folder.
    try {
      if (runTempFolder(root, runId) !== join(root, name)) continue;
    } catch {
      continue;
    }
    examined += 1;
    try {
      const row = await store.runs.get(runId);
      if (row && FINAL_STATES.includes(row.state) && (await removeOwn(join(root, name)))) swept += 1;
      else kept += 1;
    } catch (error) {
      failed += 1;
      log(`workflow temp sweep: run ${runId}'s folder ${join(root, name)} could not be swept: ${words(error)}`);
    }
  }
  if (swept > 0) log(`workflow temp sweep: ${swept} ended run${swept === 1 ? "'s folder" : "s' folders"} under ${root} removed`);
  return { examined, swept, kept, failed };
}
