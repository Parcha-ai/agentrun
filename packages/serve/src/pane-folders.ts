// EXPERIMENTAL (pane-names.ts paneFoldersOn): the folders of an agent's named panes, wt/<agent>/<name> (paths.ts
// paneFolderKey), on the disk its panes work on: under this machine's data directory in Mode 1, on its workspace's disk
// (else its own) in Mode 2 (archil-routes.ts paneFolders). A folder outlives its pane, so the next pane of the name finds
// its checkout and branch. It goes in two ways, never while a pane of its name has not ended, nor while its sandbox (which
// mounts the folder) is still being let go after its end:
// - DELETE /agents/{agent_id}/panes/{name} (deleteAgentPane): 409 pane_not_deletable while that pane is live or stopping
//   (its sandbox's release among it), and for main, whose folder is the agent's own workspace; else the folder and the
//   store's row of the name go.
// - the janitor (sweepPaneFolders, jobs/pane-folder-janitor.ts): a folder whose pane has ended, or that has none, and that
//   neither its pane nor anything else changed for the days the operator keeps them (AGENTRUN_PANE_FOLDER_DAYS); a
//   sync.json left beside no folder the same way.
// Each removes the name's folder with its exec spill folder and its sync.json beside it (removeFolder), and takes the name
// only while its row is the run whose end and release it checked. A link where the folders are (Mode 1's wt or wt/<agent>)
// is never followed: both refuse it (localPaneFolders).
// Both take the name in the store first (Runs.forgetPane, under the agent's pane lock, only once its run has ended): a
// mark that refuses every start of the name while the folder and its exec spill folder beside it (archil.ts
// spillFolderOf) are removed, so no pane mounts a folder under removal. The mark goes once both are (Runs.releasePane). A
// removal cut short keeps it: the name's next DELETE, or the janitor's next sweep, finishes the removal.
import { lstat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ApiError } from "./errors.js";
import { PANE_MAIN, PANE_NAME, PANES_PER_AGENT_ENV, paneFoldersOn } from "./pane-names.js";
import { isFinalRunState } from "./store/run-states.js";
import type { KeptPane, Store } from "./store/index.js";
import { localWorkspace } from "./workspace/local.js";
import { DISK_DIR, paneFoldersKey } from "./workspace/paths.js";
import { type Entry, isWorkspaceError, type Workspace } from "./workspace/workspace.js";

/** Agent `agentId`'s folder of named pane folders (wt/<agent>) as a Workspace; undefined where no disk holds it yet. */
export type PaneFoldersOf = (agentId: string) => Promise<Workspace | undefined>;

/** Mode 1's: under this machine's data directory, `<data>/disk/wt/<agent>`; undefined while it is not there (no pane of
 *  the agent has had a folder yet). A link at `wt` or at `wt/<agent>` is never followed (a removal through it would remove
 *  what it points at): it is thrown, as any other failure to read it (a folder it can't open, a disk's error) is. */
export const localPaneFolders = (data: string): PaneFoldersOf => async (agentId) => {
  const wt = join(data, DISK_DIR, paneFoldersKey(agentId));
  for (const path of [dirname(wt), wt]) {
    const found = await lstat(path).catch((error: unknown) => ((error as NodeJS.ErrnoException)?.code === "ENOENT" ? undefined : Promise.reject(error)));
    if (found === undefined) return undefined;
    if (found.isSymbolicLink()) throw new Error(`${path} is a link, which pane folders are never removed through`);
  }
  return localWorkspace(wt);
};

const SPILL = ".exec-out";
/** A pane folder's sync.json beside it (archil.ts syncMetaOf: `<root>.sync.json`): its modes and links, which a synced
 *  sandbox's claim records and a later one of the name would read again. */
const SYNC_META = ".sync.json";

/** What is in `folders` (wt/<agent>): nothing when it is not there yet. */
async function listed(folders: Workspace): Promise<Entry[]> {
  return folders.list("").catch((error: unknown) => {
    if (isWorkspaceError(error, "NOT_FOUND")) return [];
    throw error;
  });
}

/** Pane `name`'s spill folder and its sync.json, then its folder, removed: whole trees, no link in them followed; one not
 *  there is gone. Its own two beside it, never another name's: a pane started again in the name finds no link an earlier
 *  synced claim recorded, which would take a regular file of the new checkout for that link. The folder last, so a
 *  removal cut short leaves the folder a DELETE asked again still finds. */
async function removeFolder(folders: Workspace, name: string): Promise<void> {
  await folders.remove(`${name}${SPILL}`, { recursive: true, force: true });
  await folders.remove(`${name}${SYNC_META}`, { recursive: true, force: true });
  await folders.remove(name, { recursive: true, force: true });
}

/** Everything in agent `agentId`'s wt/<agent> removed, at the agent's purge: its panes' folders and their spill folders. */
export async function removePaneFolders(folders: Workspace): Promise<void> {
  for (const entry of await listed(folders)) await folders.remove(entry.name, { recursive: true, force: true });
}

/** The refusal of pane `name`'s delete while its run has not ended: stopping (retryable, once it has) or live. */
function stillLive(name: string, pane: Pick<KeptPane, "runId" | "stopping">): ApiError {
  const { runId, stopping } = pane;
  return stopping
    ? new ApiError("pane_not_deletable", `The pane ${name} (run ${runId}) is still stopping: delete it once it has ended (agentrun runs get ${runId} shows it).`, { retryable: true, details: { reason: "stopping", run_id: runId } })
    : new ApiError("pane_not_deletable", `The pane ${name} (run ${runId}) is live, working in its folder: stop it first (\`agentrun runs stop ${runId}\`), then delete it.`, { details: { reason: "live", run_id: runId } });
}

/** The refusal of pane `name`'s delete once its run has ended while a computer of it is not yet let go (stillHeld). */
function stillReleasing(name: string, runId: string): ApiError {
  return new ApiError("pane_not_deletable", `The pane ${name} (run ${runId}) has ended and its sandbox, which mounts its folder, is still being let go: delete it again in a moment.`, { retryable: true, details: { reason: "stopping", run_id: runId } });
}

/** Whether a computer run `runId` made is not let go yet: one whose delete its provider has not answered ok (store
 *  computer_intervals, ended_at null). A pane's run ends before its sandbox's release does (runner/pane-loop.ts makeBox),
 *  and that sandbox mounts the pane's folder until then. One whose delete failed stays open until the run's end sweep or
 *  the computer janitor ends it. */
async function stillHeld(store: PaneFolderDeps["store"], runId: string): Promise<boolean> {
  return (await store.computerIntervals.forRun(runId)).some((one) => one.endedAt === null);
}

export interface PaneFolderDeps {
  readonly store: { readonly runs: Pick<Store["runs"], "keptPanes" | "forgetPane" | "releasePane" | "removingPanes">; readonly computerIntervals: Pick<Store["computerIntervals"], "forRun"> };
  readonly folders: PaneFoldersOf;
}

/** The refusal of pane `name`'s delete when the name's row is no longer the one its checks read (`read`): a pane of the
 *  name started since. Live, as stillLive; ended (its sandbox's release not checked) or gone, retryable: asked again, the
 *  delete checks what the name is now. */
function nameMoved(name: string, now: KeptPane | undefined, read: KeptPane | undefined): ApiError {
  if (now !== undefined && !isFinalRunState(now.state)) return stillLive(name, now);
  const runId = now?.runId ?? read?.runId;
  return new ApiError("pane_not_deletable", `The pane ${name} changed while it was being deleted (a pane of the name started since): delete it again to remove it as it is now.`, { retryable: true, details: { reason: "stopping", ...(runId !== undefined ? { run_id: runId } : {}) } });
}

/** DELETE /agents/{agent_id}/panes/{name}: pane `name`'s folder of agent `agentId` (already read) removed, with the store's
 *  row of the name, once no pane of it is live or stopping. 404 pane_not_found where names have no folders (`env`), and for
 *  a name with neither a row nor a folder; 409 for main, for a pane that has not ended, and (retryable) for one whose
 *  sandbox is still being let go (stillHeld); 424 when the disk can't be read
 *  or does not remove it (the name stays taken, refusing its starts, until a delete asked again finishes). */
export async function deleteAgentPane(deps: PaneFolderDeps & { readonly env: NodeJS.ProcessEnv }, agentId: string, name: string): Promise<void> {
  if (!paneFoldersOn(deps.env)) throw new ApiError("pane_not_found", `This server gives pane names no folders of their own (${PANES_PER_AGENT_ENV} is 1): every pane works in the agent's one workspace, so there is no pane folder to delete.`);
  if (name === PANE_MAIN) throw new ApiError("pane_not_deletable", "The pane main works in the agent's own workspace, which outlives every pane: it is never deleted here.", { details: { reason: "main" } });
  const unknown = () => new ApiError("pane_not_found", `This agent has no pane named ${JSON.stringify(name)}, nor a folder of one (GET /agents/${agentId}/panes lists its live panes).`);
  if (!PANE_NAME.test(name)) throw unknown();
  const kept = (await deps.store.runs.keptPanes(agentId)).find((one) => one.name === name);
  if (kept && !isFinalRunState(kept.state)) throw stillLive(name, kept);
  if (kept && (await stillHeld(deps.store, kept.runId))) throw stillReleasing(name, kept.runId);
  const failed = (what: string) => (error: unknown): never => {
    throw new ApiError("upstream_failed", `The pane ${name}'s folder ${what}: ${String((error as Error)?.message ?? error).slice(0, 300)}. Delete it again to finish.`);
  };
  // Only a folder the disk says is not there is absent (no root of the agent's folders: none of them is): a disk that
  // can't be read is 424, never a 404.
  const folders = await deps.folders(agentId).catch(failed("could not be read"));
  const there = folders === undefined ? false : (await folders.stat(name).catch(failed("could not be read"))) !== undefined;
  const removing = (await deps.store.runs.removingPanes(agentId)).includes(name);
  if (kept === undefined && !there && !removing) throw unknown();
  // Taken only while the name's row is still the run whose end and release were checked above (none, or a removal's
  // mark, as read): a pane of the name started since, ended or not, keeps its folder.
  if ((await deps.store.runs.forgetPane(agentId, name, kept?.runId ?? (removing ? "" : null))) === "live") {
    throw nameMoved(name, (await deps.store.runs.keptPanes(agentId)).find((one) => one.name === name), kept);
  }
  if (folders !== undefined) await removeFolder(folders, name).catch(failed("was not removed"));
  await deps.store.runs.releasePane(agentId, name);
}

export interface SweepDeps extends PaneFolderDeps {
  readonly store: PaneFolderDeps["store"] & { readonly agents: Pick<Store["agents"], "list"> };
  /** How long a folder is kept with no live pane and no change (pane-names.ts paneFolderKeepMsOf). */
  readonly keepMs: number;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

/** One sweep of every agent's named pane folders: each whose pane has ended (or that has none) and whose last use (its
 *  pane's end, the folder's own change) is more than `keepMs` ago is removed, taken in the store first under the agent's
 *  pane lock (Runs.forgetPane), so a pane that is live or stopping, or started since, keeps its folder. A removal an earlier
 *  delete or sweep left unfinished (its name still taken) is finished whatever its age. Answers what it removed, as
 *  `<agent>/<name>`. A disk that can't be read or a folder that can't be removed is logged and left for the next sweep. */
export async function sweepPaneFolders(deps: SweepDeps): Promise<string[]> {
  const now = deps.now?.() ?? Date.now();
  const removed: string[] = [];
  const agents = [...(await deps.store.agents.list({ archived: false })), ...(await deps.store.agents.list({ archived: true }))];
  for (const { id } of agents) {
    let folders: Workspace | undefined;
    let entries: Entry[];
    try {
      folders = await deps.folders(id);
      entries = folders === undefined ? [] : await listed(folders);
    } catch (error) {
      deps.log?.(`the pane folders of agent ${id} could not be read: ${(error as Error)?.message ?? error}`);
      continue;
    }
    const removing = new Set(await deps.store.runs.removingPanes(id));
    if (folders === undefined || (entries.length === 0 && removing.size === 0)) continue;
    const kept = new Map((await deps.store.runs.keptPanes(id)).map((one) => [one.name, one]));
    // Each pane name with a folder, a spill folder or a sync.json here (main has none: a sync.json beside no folder is
    // one a removal before it kept), and each whose removal is unfinished.
    const names = new Map<string, number>();
    for (const entry of entries) {
      const meta = entry.kind === "file" && entry.name.endsWith(SYNC_META);
      if (entry.kind !== "dir" && !meta) continue;
      const name = meta ? entry.name.slice(0, -SYNC_META.length) : entry.name.endsWith(SPILL) ? entry.name.slice(0, -SPILL.length) : entry.name;
      if (name !== PANE_MAIN && PANE_NAME.test(name)) names.set(name, Math.max(names.get(name) ?? 0, entry.mtimeMs));
    }
    for (const name of removing) names.set(name, 0);
    for (const [name, listedAt] of names) {
      const pane = kept.get(name);
      // A pane of the name that has not ended (live, parked or stopping) works in it: never touched.
      if (pane !== undefined && !isFinalRunState(pane.state)) continue;
      // Nor while a sandbox of its ended pane is still let go: it mounts the folder until then (stillHeld).
      if (pane !== undefined && (await stillHeld(deps.store, pane.runId))) continue;
      if (!removing.has(name)) {
        // Its last use: its pane's end, and the latest change the disk tells of it, its checkout's git files among them (a
        // disk's file API lists a folder with no time). An age nothing tells (no pane's end, no time) is never old.
        const last = Math.max(listedAt, pane?.endedAt ?? 0, ...(await Promise.all([".git/index", ".git/logs/HEAD"].map((file) => folders!.stat(`${name}/${file}`).then((stat) => stat?.mtimeMs ?? 0, () => 0)))));
        if (last === 0 || now - last < deps.keepMs) continue;
      }
      // Taken only while the name's row is still what this read (a pane started and ended since keeps its folder).
      if ((await deps.store.runs.forgetPane(id, name, pane?.runId ?? (removing.has(name) ? "" : null))) === "live") continue;
      try {
        await removeFolder(folders, name);
        await deps.store.runs.releasePane(id, name);
        removed.push(`${id}/${name}`);
      } catch (error) {
        deps.log?.(`the pane folder ${name} of agent ${id} could not be removed: ${(error as Error)?.message ?? error}`);
      }
    }
  }
  return removed;
}
