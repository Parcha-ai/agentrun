// EXPERIMENTAL: a run's view of its workspace's disk. A run whose folder is on its own workspace's disk (agents/<agent>/
// runs/<run>/work there, mounted at /workspace, exclusive) has the whole disk read-only at /ws beside it (mount-archil.ts
// VIEW): every other run's folder of the workspace, read live, never written. It is a second client of the disk, with a
// read-only disk user of its own (archil-claim.ts viewToken), never the run's token; the kernel's read-only bind refuses
// every write under /ws.
//
// Decided at every claim of the run, by the runner that holds the claim's Archil keys (a run's own process takes the
// Workspace its runner opened, view and all), and only where every one of these holds:
//   - Mode 2: the run's folder is on an Archil disk (Mode 1's is this server's own folder, which is never shared);
//   - the claim's disk is a workspace's disk by the launch's own pin (diskKind "workspace"), never the agent's own disk
//     and never a disk the start named (a caller's disk, which may hold the runs of anyone that caller serves);
//   - the run is in a workspace (never none: the requests with no workspace are every unscoped caller's at once);
//   - its agent is in that same workspace (an agent of no workspace, a backend's shared one, may have runs of many);
//   - the disk is that workspace's own disk, read from the workspace's row now (workspaceOfDisk), not from the launch;
//   - no agent keeps the disk as its own (agentsOnDisk).
// Anything else, or a read that fails, gives no view: the run keeps its folder alone, as before.
import { WORKSPACE_VIEW } from "@parcha/agentrun-computer";
import { agentsOnDisk, workspaceOfDisk } from "../archil-settings.js";
import type { Agents, Runs, Settings } from "../store/index.js";
import type { ArchilClaim } from "./archil-claim.js";

/** Where a run's view of its workspace's disk is. */
export const RUN_VIEW = WORKSPACE_VIEW;

export interface RunViewOptions {
  readonly store: { readonly settings: Pick<Settings, "all">; readonly runs: Pick<Runs, "workspace">; readonly agents: Pick<Agents, "workspace"> };
  readonly runId: string;
  readonly agentId: string;
  /** The claim's Archil step (Mode 2), or undefined (Mode 1, or a computer held with no agent). */
  readonly archil: Pick<ArchilClaim, "disk" | "diskKind"> | undefined;
}

/** Whether run `runId` mounts its workspace's whole disk read-only at /ws beside its folder (see the header). */
export async function runViewOf(options: RunViewOptions): Promise<boolean> {
  const { store, runId, agentId, archil } = options;
  if (archil === undefined || archil.diskKind !== "workspace") return false;
  try {
    const workspace = await store.runs.workspace(runId);
    if (typeof workspace !== "string" || workspace === "") return false;
    if ((await store.agents.workspace(agentId)) !== workspace) return false;
    const diskId = archil.disk.id;
    if ((await workspaceOfDisk(store, diskId)) !== workspace) return false;
    return (await agentsOnDisk(store, diskId)).length === 0;
  } catch {
    return false;
  }
}

/** What the run is told of the view, beside its environment line: where it is when its computer mounts it (`mounted`),
 *  and that it is not there when the run's folder is on its workspace's disk but its computer can't mount it (a synced
 *  folder, or no computer: no Archil client in the box). */
export function runViewLine(mounted: boolean): string {
  return mounted
    ? `Your workspace's disk is readable at ${RUN_VIEW}, read-only: every run's folder is ${RUN_VIEW}/agents/<agent>/runs/<run>/work, and yours is your working directory. Nothing under ${RUN_VIEW} can be written.`
    : `Your workspace's disk is not mounted at ${RUN_VIEW} in this run: its computer holds no Archil mount, so the other runs' folders can't be read here.`;
}

/** Whether the run's computer mounts its folder with the view: its shell is the computer's (the folder mounted at
 *  /workspace), and the folder is an Archil mount, not a synced folder (a synced box holds no Archil client, so no /ws). */
export const viewMounted = (shell: string, computer: { readonly finalSync?: unknown }): boolean => shell === "computer" && computer.finalSync === undefined;

/** The run's environment line with what it is told of the view (runViewLine) where it has one; as it was otherwise. */
export const withViewLine = (environment: string, view: boolean, mounted: boolean): string => (view ? `${environment} ${runViewLine(mounted)}` : environment);
