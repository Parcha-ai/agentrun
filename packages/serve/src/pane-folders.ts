// EXPERIMENTAL (pane-names.ts paneFoldersOn): the folders of an agent's named panes, wt/<agent>/<name> (paths.ts
// paneFolderKey), on the disk its panes work on: under this machine's data directory in Mode 1, on its workspace's disk
// (else its own) in Mode 2 (archil-routes.ts paneFolders). A folder outlives its pane, so the next pane of the name finds
// its checkout and branch. It goes in two ways, never while a pane of its name has not ended:
// - DELETE /agents/{agent_id}/panes/{name} (deleteAgentPane): 409 pane_not_deletable while that pane is live or stopping,
//   and for main, whose folder is the agent's own workspace; else the folder and the store's row of the name go.
// - the janitor (sweepPaneFolders, jobs/pane-folder-janitor.ts): a folder whose pane has ended, or that has none, and that
//   neither its pane nor anything else changed for the days the operator keeps them (AGENTRUN_PANE_FOLDER_DAYS).
// Both take the name from the store first (Runs.forgetPane, under the agent's pane lock, only once its run has ended), then
// remove the folder and its exec spill folder beside it (archil.ts spillFolderOf). A start of the name after that take makes
// a new pane, which clones into the folder at its claim, after the removal on any runner that claims it later than this.
import { join } from "node:path";
import { ApiError } from "./errors.js";
import { PANE_MAIN, PANE_NAME, PANES_PER_AGENT_ENV, paneFoldersOn } from "./pane-names.js";
import { isFinalRunState } from "./store/run-states.js";
import type { KeptPane, Store } from "./store/index.js";
import { localWorkspace } from "./workspace/local.js";
import { DISK_DIR, paneFoldersKey } from "./workspace/paths.js";
import { type Entry, isWorkspaceError, type Workspace } from "./workspace/workspace.js";

/** Agent `agentId`'s folder of named pane folders (wt/<agent>) as a Workspace; undefined where no disk holds it yet. */
export type PaneFoldersOf = (agentId: string) => Promise<Workspace | undefined>;

/** Mode 1's: under this machine's data directory, `<data>/disk/wt/<agent>`. */
export const localPaneFolders = (data: string): PaneFoldersOf => async (agentId) => localWorkspace(join(data, DISK_DIR, paneFoldersKey(agentId)));

/** Each pane's folder in `folders`, by name: a spill folder (`<name>.exec-out`) is its pane's, and main has none here. A
 *  folder of named panes that is not there yet holds none. */
async function namedFolders(folders: Workspace): Promise<Entry[]> {
  const entries = await folders.list("").catch((error: unknown) => {
    if (isWorkspaceError(error, "NOT_FOUND")) return [];
    throw error;
  });
  return entries.filter((entry) => entry.kind === "dir" && entry.name !== PANE_MAIN && PANE_NAME.test(entry.name));
}

/** Pane `name`'s folder and its spill folder removed: whole trees, no link in them followed; one not there is gone. */
async function removeFolder(folders: Workspace, name: string): Promise<void> {
  await folders.remove(name, { recursive: true, force: true });
  await folders.remove(`${name}.exec-out`, { recursive: true, force: true });
}

/** The refusal of pane `name`'s delete while its run has not ended: stopping (retryable, once it has) or live. */
function stillLive(name: string, pane: Pick<KeptPane, "runId" | "stopping">): ApiError {
  const { runId, stopping } = pane;
  return stopping
    ? new ApiError("pane_not_deletable", `The pane ${name} (run ${runId}) is still stopping: delete it once it has ended (agentrun runs get ${runId} shows it).`, { retryable: true, details: { reason: "stopping", run_id: runId } })
    : new ApiError("pane_not_deletable", `The pane ${name} (run ${runId}) is live, working in its folder: stop it first (\`agentrun runs stop ${runId}\`), then delete it.`, { details: { reason: "live", run_id: runId } });
}

export interface PaneFolderDeps {
  readonly store: { readonly runs: Pick<Store["runs"], "keptPanes" | "forgetPane"> };
  readonly folders: PaneFoldersOf;
}

/** DELETE /agents/{agent_id}/panes/{name}: pane `name`'s folder of agent `agentId` (already read) removed, with the store's
 *  row of the name, once no pane of it is live or stopping. 404 pane_not_found where names have no folders (`env`), and for
 *  a name with neither a row nor a folder; 409 for main and for a pane that has not ended; 424 when the disk does not remove it (the
 *  name is forgotten by then, and a delete asked again removes what is left). */
export async function deleteAgentPane(deps: PaneFolderDeps & { readonly env: NodeJS.ProcessEnv }, agentId: string, name: string): Promise<void> {
  if (!paneFoldersOn(deps.env)) throw new ApiError("pane_not_found", `This server gives pane names no folders of their own (${PANES_PER_AGENT_ENV} is 1): every pane works in the agent's one workspace, so there is no pane folder to delete.`);
  if (name === PANE_MAIN) throw new ApiError("pane_not_deletable", "The pane main works in the agent's own workspace, which outlives every pane: it is never deleted here.", { details: { reason: "main" } });
  const unknown = () => new ApiError("pane_not_found", `This agent has no pane named ${JSON.stringify(name)}, nor a folder of one (GET /agents/${agentId}/panes lists its live panes).`);
  if (!PANE_NAME.test(name)) throw unknown();
  const kept = (await deps.store.runs.keptPanes(agentId)).find((one) => one.name === name);
  if (kept && !isFinalRunState(kept.state)) throw stillLive(name, kept);
  const folders = await deps.folders(agentId);
  const there = folders === undefined ? false : (await folders.stat(name).catch(() => undefined)) !== undefined;
  if (kept === undefined && !there) throw unknown();
  if (kept !== undefined && (await deps.store.runs.forgetPane(agentId, name)) === "live") {
    // A start of the name made a new pane after the read above.
    const now = (await deps.store.runs.keptPanes(agentId)).find((one) => one.name === name);
    throw stillLive(name, now ?? kept);
  }
  if (folders === undefined) return;
  await removeFolder(folders, name).catch((error: unknown) => {
    throw new ApiError("upstream_failed", `The pane ${name}'s folder was not removed: ${String((error as Error)?.message ?? error).slice(0, 300)}. Delete it again to finish.`);
  });
}

export interface SweepDeps extends PaneFolderDeps {
  readonly store: PaneFolderDeps["store"] & { readonly agents: Pick<Store["agents"], "list"> };
  /** How long a folder is kept with no live pane and no change (pane-names.ts paneFolderKeepMsOf). */
  readonly keepMs: number;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

/** One sweep of every agent's named pane folders: each whose pane has ended (or that has none) and whose last use (its
 *  pane's end, the folder's own change) is more than `keepMs` ago is removed, its name forgotten first under the agent's
 *  pane lock (Runs.forgetPane), so a pane that is live or stopping, or started since, keeps its folder. Answers what it
 *  removed, as `<agent>/<name>`. A disk that can't be read or a folder that can't be removed is logged and left for the
 *  next sweep. */
export async function sweepPaneFolders(deps: SweepDeps): Promise<string[]> {
  const now = deps.now?.() ?? Date.now();
  const removed: string[] = [];
  const agents = [...(await deps.store.agents.list({ archived: false })), ...(await deps.store.agents.list({ archived: true }))];
  for (const { id } of agents) {
    let folders: Workspace | undefined;
    let entries: Entry[];
    try {
      folders = await deps.folders(id);
      entries = folders === undefined ? [] : await namedFolders(folders);
    } catch (error) {
      deps.log?.(`the pane folders of agent ${id} could not be read: ${(error as Error)?.message ?? error}`);
      continue;
    }
    if (folders === undefined || entries.length === 0) continue;
    const kept = new Map((await deps.store.runs.keptPanes(id)).map((one) => [one.name, one]));
    for (const entry of entries) {
      const pane = kept.get(entry.name);
      // A pane of the name that has not ended (live, parked or stopping) works in it: never touched.
      if (pane !== undefined && !isFinalRunState(pane.state)) continue;
      if (now - Math.max(entry.mtimeMs, pane?.endedAt ?? 0) < deps.keepMs) continue;
      if ((await deps.store.runs.forgetPane(id, entry.name)) === "live") continue;
      try {
        await removeFolder(folders, entry.name);
        removed.push(`${id}/${entry.name}`);
      } catch (error) {
        deps.log?.(`the pane folder ${entry.name} of agent ${id} could not be removed: ${(error as Error)?.message ?? error}`);
      }
    }
  }
  return removed;
}
