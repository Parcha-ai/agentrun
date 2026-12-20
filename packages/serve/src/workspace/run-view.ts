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
//   - the disk is that workspace's own disk, read from the workspace's row now, not from the launch, and no other
//     workspace's row names it too;
//   - no agent keeps the disk as its own (agentsOnDisk).
// Anything else, or a read that fails, gives no view: the run keeps its folder alone, as before.
//
// What the view must never show. Archil's serverless exec spills a command's raw output, before any redaction, beside
// the folder it runs on (archil.ts spillFolderOf), and the view is the whole disk. So a run whose disk is a workspace's
// own (sharedDiskOf, whether or not it has the view itself: any run on that disk may be read by one that does) runs no
// command through that exec: its shell is its computer's or none, and its server checks a repository out in its
// computer, as on a region with no serverless exec (noExecOf).
//
// The view follows each claim. A computer an earlier claim kept, or a lost one left, is taken back only where its
// mount's view is this claim's (computer-for-claim.ts reattach), and a computer's read-back must hold the same view
// (attach.ts checkReadBack). What the run is told follows too (viewSession): a harness that would resend an earlier
// claim's system prompt sends this claim's, and one whose thread keeps its first instructions (Codex) starts a new
// thread when the view it was told of changed.
import { createHash } from "node:crypto";
import { WORKSPACE_VIEW } from "@parcha/agentrun-computer";
import { agentsOnDisk, workspaceDiskKey } from "../archil-settings.js";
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
    const owners = await workspacesOfDisk(store, diskId);
    if (owners.length !== 1 || owners[0] !== workspace) return false;
    return (await agentsOnDisk(store, diskId)).length === 0;
  } catch {
    return false;
  }
}

/** Every workspace whose own disk row names `diskId` (null: the requests with no workspace). More than one is a store
 *  no view trusts: whose disk it is can't be told. */
async function workspacesOfDisk(store: { readonly settings: Pick<Settings, "all"> }, diskId: string): Promise<(string | null)[]> {
  const bare = workspaceDiskKey(null);
  const owners: (string | null)[] = [];
  for (const row of await store.settings.all({ prefix: bare })) {
    if (row.key !== bare && !row.key.startsWith(`${bare}.`)) continue;
    if (typeof row.value !== "object" || row.value === null || (row.value as Record<string, unknown>).diskId !== diskId) continue;
    owners.push(row.key === bare ? null : row.key.slice(bare.length + 1));
  }
  return owners;
}

/** Whether the claim's disk is one a view may show: pinned as a workspace's (diskKind "workspace"), or some workspace's
 *  own disk by its row (a disk a start named may be one). A read that fails counts as shared: it fails closed. */
export async function sharedDiskOf(store: { readonly settings: Pick<Settings, "all"> }, archil: { readonly disk: { readonly id: string }; readonly diskKind: ArchilClaim["diskKind"] } | undefined): Promise<boolean> {
  if (archil === undefined) return false;
  if (archil.diskKind === "workspace") return true;
  try {
    return (await workspacesOfDisk(store, archil.disk.id)).length > 0;
  } catch {
    return true;
  }
}

/** The claim's `noExec` (archil-settings.ts noExecRegionOf): the region's own where it has no serverless exec; else, on a
 *  shared disk (sharedDiskOf), the disk's region all the same, so the run's shell is its computer's or none and no
 *  command's raw output is ever spilled where a view reads it. */
export const noExecOf = (regionNoExec: string | undefined, shared: boolean, region: string | undefined): string | undefined => regionNoExec ?? (shared ? region : undefined);

/** What the run is told of the view, beside its environment line: where it is when its computer mounts it (`mounted`),
 *  and that it is not there when the run's folder is on its workspace's disk but its computer can't mount it (a synced
 *  folder, or no computer: no Archil client in the box). */
export function runViewLine(mounted: boolean): string {
  return mounted
    ? `Your workspace's disk is readable at ${RUN_VIEW}, read-only: every run's folder is ${RUN_VIEW}/agents/<agent>/runs/<run>/work, and yours is your working directory. The read tool opens a file there; nothing under ${RUN_VIEW} can be written.`
    : `Your workspace's disk is not mounted at ${RUN_VIEW} in this run: its computer holds no Archil mount, so the other runs' folders can't be read here.`;
}

/** Whether the run's computer mounts its folder with the view: a computer mounts the folder (`mounted`, run-tools.ts,
 *  with or without a shell the agent may use: read opens /ws without one), and it is an Archil mount, not a synced folder
 *  (a synced box holds no Archil client, so no /ws). */
export const viewMounted = (mounted: boolean, computer: { readonly finalSync?: unknown }): boolean => mounted && computer.finalSync === undefined;

/** The run's environment line with what it is told of the view (runViewLine) where it has one; as it was otherwise. */
export const withViewLine = (environment: string, view: boolean, mounted: boolean): string => (view ? `${environment} ${runViewLine(mounted)}` : environment);

/** What a claim tells a run of its view, for its session (SessionSpec): on a shared disk, where the view can differ from
 *  one claim to the next, `systemEachClaim` (a resume sends this claim's system prompt) and one `withdrawable` digest of
 *  what this claim says of /ws (mounted, not mounted, or nothing), so a thread started under another says (Codex) is
 *  started again. Off a shared disk: nothing, as before. */
export function viewSession(shared: boolean, view: boolean, mounted: boolean): { readonly systemEachClaim?: true; readonly digests: readonly string[] } {
  if (!shared) return { digests: [] };
  const said = view ? (mounted ? "mounted" : "absent") : "none";
  return { systemEachClaim: true, digests: [createHash("sha256").update(`agentrun run view: ${said}`).digest("hex")] };
}
