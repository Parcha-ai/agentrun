// Read the records used by a claim without creating a disk or binding a launch disk.
import { agentDiskOf, agentsOnDisk, ARCHIL_DISK_ID, launchDiskKey, runDiskKept, workspaceOfDisk } from "../archil-settings.js";
import { ApiError } from "../errors.js";
import { readLaunchBody } from "../run-launch.js";
import { StoreLaunchMissing, type Store } from "../store/index.js";

type Records = Pick<Store, "settings" | "runs" | "agents">;
export type ImportSource = { diskId: string; region: string; runs: string[]; inferred: Set<string> };
/** `omitted`: what the import leaves out. `noted`: what it counts and goes on with. */
export type ImportSources = { groups: ImportSource[]; omitted: Record<string, number>; noted?: Record<string, number> };

// A caller's disk is held by the workspace of the launch. For older launches
// without a binding, the agent's own launches on the disk decide, each by its workspace, else the account its start
// named (Runs.fetchScope). launchDiskHolder asks every launch on it, for its workspace alone: the two differ on purpose.
async function belongs(store: Records, disk: string, workspace: string, agent: string) {
  if (!ARCHIL_DISK_ID.test(disk)) return false;
  const owner = await workspaceOfDisk(store, disk);
  if (owner !== undefined && owner !== workspace) return false;
  const agents = await agentsOnDisk(store, disk);
  if (agents.some(id => id !== agent)) return false;
  const hold = await store.settings.get(launchDiskKey(disk)) as { workspace?: unknown; shared?: unknown } | undefined;
  if (hold !== undefined && (!hold || hold.shared || hold.workspace !== workspace)) return false;
  if (owner === workspace || agents.includes(agent) || hold) return true;
  const launches = await store.runs.list({ disk, agentId: agent, purged: true });
  if (!launches.length) return false;
  for (const row of launches) if ((await store.runs.fetchScope(row.id))?.name !== workspace) return false;
  return true;
}

/** A pane may have taken the workspace disk at claim time. For a same-agent
 *  copy the disk it actually used must be excluded even in that case. */
export async function importRunDisk(store: Records, id: string, sameAgent: boolean) {
  const launch = await store.runs.launch(id).then(row => readLaunchBody(row.body), error => {
    if (!(error instanceof StoreLaunchMissing)) throw error;
    return undefined;
  });
  return sameAgent ? runDiskKept(store, id, launch) : launch?.archilDisk ?? runDiskKept(store, id);
}

export async function importSources(store: Records, workspace: string, agent: string, listed: Set<string>,
    defaultRegion: string, targetRegion: string | undefined, placement: boolean, skipDisk?: string): Promise<ImportSources> {
  const omitted: Record<string, number> = {};
  const blocked = (name: string, count: number) => ({ groups: [], omitted: { [name]: count } });
  const owner = await store.agents.workspace(agent);
  if (owner !== null && owner !== workspace) return blocked("foreign_agent", 1);
  const rows = await store.runs.list({ agentId: agent, purged: true });
  const ids = new Set(rows.map(row => row.id));
  let foreign = [...listed].filter(id => !ids.has(id)).length;
  // Shared roots can contain work from runs outside the requested list, so another workspace's run stops the agent.
  // A run with no workspace on record is counted, and the import goes on: the caller vouches for one it lists, and the
  // disk check below still asks whose disk each one is.
  const noted: Record<string, number> = {};
  for (const row of rows) {
    const scope = await store.runs.fetchScope(row.id);
    if (scope) {
      if (scope.name !== workspace) foreign++;
      continue;
    }
    const kind = listed.has(row.id) ? "unnamed" : row.purgedAt !== null ? "unnamed_purged" : "unnamed_unlisted";
    noted[kind] = (noted[kind] ?? 0) + 1;
  }
  if (foreign) return blocked("foreign_run", foreign);

  const stored = await agentDiskOf(store, agent, defaultRegion, placement);
  const candidates = new Map<string, ImportSource>();
  let conflictingRegion = false;
  function include(diskId: string, region: string, run?: string, inferred = false) {
    // For the same agent, its workspace folder is already the destination.
    // Check every run's scope above, but never probe that disk for shared roots.
    if (diskId === skipDisk) {
      if (run && listed.has(run)) noted.workspace_disk = (noted.workspace_disk ?? 0) + 1;
      return;
    }
    const group = candidates.get(diskId) ?? { diskId, region, runs: [], inferred: new Set<string>() };
    if (run && listed.has(run)) {
      group.runs.push(run);
      if (inferred) group.inferred.add(run);
    }
    candidates.set(diskId, group);
    if (group.region !== region) conflictingRegion = true;
  }
  // Visit the named runs in request order. Other runs and the current agent
  // disk participate only in the search for home and workspace.
  for (const id of new Set([...listed, ...ids])) {
    const pin = await importRunDisk(store, id, skipDisk !== undefined);
    if (pin) include(pin.diskId, pin.region ?? defaultRegion, id);
    else if (stored) include(stored.diskId, stored.region, id, true);
    else if (listed.has(id)) omitted.no_disk = (omitted.no_disk ?? 0) + 1;
  }
  if (stored && !candidates.has(stored.diskId)) include(stored.diskId, stored.region);
  if (skipDisk && !candidates.size) throw new ApiError("bad_request", "The source and destination are the same agent folder.");
  for (const disk of candidates.keys()) {
    if ((disk === stored?.diskId && (stored.removing || stored.pending)) || !await belongs(store, disk, workspace, agent)) {
      omitted.foreign_disk = (omitted.foreign_disk ?? 0) + 1;
    }
  }
  if (omitted.foreign_disk) return { groups: [], omitted, noted };
  // A listing still needs one unambiguous account per disk.
  if (conflictingRegion || (targetRegion && [...candidates.values()].some(group => group.region !== targetRegion))) throw new ApiError("precondition_failed", "Import requires disks in the same region.");
  return { groups: [...candidates.values()], omitted, noted };
}
