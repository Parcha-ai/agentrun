// The disk a run keeps its folder on in Archil mode can belong to the caller, the workspace or the agent.
// The claim resolves it before its mount credential is minted, so the
// token is minted, mounted, revoked and reclaimed on that disk alone, and Archil refuses it on any other.
// - A launch's disk is not agentrun's: it is read (GET /api/disks/{id}) to check it is in the account key's region, and
//   never made, renamed or removed. The server reads it at the launch (a 422 before any run is made) and the claim
//   again, for a disk removed in between; one in another region, or none of that id, is refused in words naming the
//   region. A launch's disk is also its workspace's (archil-settings.ts launchDiskHolder): every claim checks the run's
//   workspace holds it, so a run queued or reopened on a disk another workspace holds is refused before any credential.
// - The agent's disk is stored on the agent (archil-settings.ts agentDiskOf). An agent with none yet has it made now, on
//   its first run that uses it (never at the agent's creation: an agent whose runs all name a disk never has one), named
//   agentrun-<server id>-i-<agent id> (diskNameOf), idempotent by that name. The plan's disk limit refuses the run in words.
//   One it has is read at Archil at every claim (one GET), as a launch's is: a disk Archil no longer has, or one in
//   another region, refuses the run in words naming the disk, the region and the way out, before any call on the disk.
import { agentDiskOf, agentDiskRow, agentsOnDisk, ArchilClaimRefused, diskNameOf, keepRunDisk, launchDiskHolder, runDiskKept, serverIdOf, sharedLaunchDiskWords, storeAgentDisk, storePendingDisk, workspaceOfDisk } from "../archil-settings.js";
import { workspaceDiskDeletingWords, workspaceDiskOf } from "./workspace-disk.js";
import type { Agents, Claim, Runs, Settings } from "../store/index.js";
import type { LaunchDisk } from "../run-launch.js";
import { ArchilDiskError, type ArchilDiskInfo, ArchilDiskLimit, availableDisk, ensureDisk, getDisk } from "./archil-disks.js";
import type { ArchilControlOptions } from "./archil-mount-credential.js";

/** What can be pinned in a launch. With placement off the account is implicit. */
export type RunDisk = LaunchDisk;

export interface RunDiskOptions {
  /** The store's settings (the agent's stored disk, the server's id, a launch disk's workspace, every agent's disk), and the runs and agents a
   *  launch disk's workspace is read from (Runs.workspace, else Agents.workspace before the run's row is written). */
  readonly store: { readonly settings: Pick<Settings, "get" | "put" | "putIfAbsent" | "all" | "replaceIf">; readonly runs: Pick<Runs, "list" | "workspace">; readonly agents: Pick<Agents, "workspace"> };
  readonly agentId: string;
  /** The run, when the claim is a run's: the agent's disk it first resolves to is kept for it (a reopened run mounts that one). */
  readonly runId?: string;
  /** Fence the first pin to this lease when panes can also keep a workspace disk. */
  readonly claim?: Claim;
  /** The disk the run's launch record names, when it names one. */
  readonly launch?: LaunchDisk;
  /** The control plane of the account key's region, with the key. */
  readonly control: ArchilControlOptions;
  /** A row from before placement belongs to this account even if a new disk would be placed elsewhere. */
  readonly defaultRegion: string;
  /** Only placement writers publish regional pins or compete with other accounts. */
  readonly placement?: boolean;
  readonly signal?: AbortSignal;
  /** A runner prefetching the disk waits here before creating it or changing a binding. */
  readonly beforeDiskUse?: () => Promise<void>;
  /** Whether the run was given something its giver was not told may stay in files (given-untold.ts): it gets no first disk. */
  readonly untold?: () => Promise<boolean>;
  /** How long a disk just made may read `creating` before the run is refused (default 120 s). */
  readonly availableMs?: number;
  /** The workspace a start is made in, read when neither its run's row nor its agent's says one yet (a scoped first
   *  start's uploads are placed before either row is written). */
  readonly workspace?: string;
}

/** The words of the plan's disk limit, its number when Archil said it. */
export const diskLimitWords = (limit: number | undefined): string =>
  limit === undefined ? "your Archil plan's disk limit is reached; upgrade or delete an agent" : `your Archil plan allows ${limit} disks; upgrade or delete an agent`;

/** The words of a launch disk Archil does not have in `region`. */
export const noDiskWords = (diskId: string, region: string): string => `Archil has no disk ${diskId} in region ${region}, the region of this server's Archil key: name a disk in ${region}.`;

/** Why disk `diskId`, named by a launch, can't hold a run here, in words naming the region; undefined when it can. A call
 *  that fails (Archil not reached, or refusing the key) throws its ArchilDiskError. */
export async function launchDiskProblem(control: ArchilControlOptions, diskId: string, context: { readonly signal?: AbortSignal } = {}): Promise<string | undefined> {
  const region = control.region;
  const disk = await getDisk(control, diskId, context);
  if (disk === undefined) return noDiskWords(diskId, region);
  if (disk.region !== "" && disk.region !== region) return `The disk ${diskId} is in region ${disk.region}, and this server's Archil key is for region ${region}: name a disk in ${region}.`;
  return undefined;
}

/** The run's disk: the launch's, checked again to be in the key's region; else the agent's, made now when it has none.
 *  Refused in words (ArchilClaimRefused) naming the disk or the region, never a key. */
export async function runDiskOf(options: RunDiskOptions): Promise<RunDisk> {
  const { launch, control, signal, beforeDiskUse, placement } = options;
  const region = control.region;
  // A saved disk in a different account still needs a pin when only its regional key remains.
  const pin = placement || (options.defaultRegion && region !== options.defaultRegion) ? { region } : {};
  if (launch?.region !== undefined && launch.region !== region) throw new ArchilClaimRefused(`The run's Archil disk ${launch.diskId} is pinned in ${launch.region}, not ${region}.`);
  if (launch && launch.kind !== "agent") {
    const problem = await launchDiskProblem(control, launch.diskId, signal ? { signal } : {}).catch((error: unknown) => {
      throw new ArchilClaimRefused(`This run's Archil disk ${launch.diskId} could not be read: ${(error as Error).message}`, { cause: error });
    });
    if (problem !== undefined) throw new ArchilClaimRefused(problem);
    if (beforeDiskUse) await beforeDiskUse();
    // A disk that is an agent's own is no workspace's launch disk, as at the launch (server.ts launchDiskOf binds only a
    // disk no agent owns): the scope check there stands, and this claim binds nothing. Any other must be held by the
    // run's workspace (its own, else its agent's; its agent's before its row is written): one another workspace holds
    // reads as a disk Archil does not have, as at the launch.
    if ((await agentsOnDisk(options.store, launch.diskId)).length === 0) {
      const workspace = (options.runId === undefined ? undefined : await options.store.runs.workspace(options.runId)) ?? (await options.store.agents.workspace(options.agentId)) ?? options.workspace ?? null;
      const hold = await launchDiskHolder(options.store, launch.diskId, workspace);
      if (hold === "shared") throw new ArchilClaimRefused(sharedLaunchDiskWords(launch.diskId));
      if (hold === "theirs") throw new ArchilClaimRefused(noDiskWords(launch.diskId, region));
    }
    // A workspace's own disk that DELETE /v2/workspace/disk has marked is mounted by no run.
    const owner = await workspaceOfDisk(options.store, launch.diskId);
    if (owner !== undefined && (await workspaceDiskOf(options.store, owner, options.defaultRegion ?? region))?.removing) throw new ArchilClaimRefused(workspaceDiskDeletingWords(launch.diskId));
    return { diskId: launch.diskId, kind: launch.kind, ...pin };
  }
  const stored = await agentDiskOf(options.store, options.agentId, options.defaultRegion, placement);
  if (stored && stored.region !== region) throw new ArchilClaimRefused(`The agent's Archil disk ${stored.diskId} needs the account in ${stored.region}.`);
  /** Waits for the disk to read available at Archil (one just made reads `creating` for a while; one made before reads
   *  available at once, one read), then clears a pending mark (unless it was removed or replaced meanwhile). */
  const ready = async (diskId: string, pending: boolean): Promise<ArchilDiskInfo> => {
    const disk = await availableDisk(control, diskId, { ...(options.availableMs !== undefined ? { timeoutMs: options.availableMs } : {}), ...(signal ? { signal } : {}) });
    if (placement) checkRegion(diskId, disk);
    if (!pending) return disk;
    if (beforeDiskUse) await beforeDiskUse();
    const now = await agentDiskRow(options.store, options.agentId, options.defaultRegion, placement);
    if (now?.disk.diskId === diskId && now.disk.region === region && !now.disk.removing) {
      await storeAgentDisk(options.store, options.agentId, { diskId, region }, placement || now.regional);
    }
    return disk;
  };
  function checkRegion(diskId: string, disk: ArchilDiskInfo): void {
    if (disk.region !== "" && disk.region !== region) throw new ArchilClaimRefused(`This agent's Archil disk ${diskId} is in region ${disk.region}, and this server's Archil key is for region ${region}: a run's folder is only on a disk in the key's region.`);
  }
  /** The agent's disk made at an earlier claim, read at Archil again at this one, as a launch's is: one Archil no longer
   *  has, or one in another region than the key's, refuses the run in words before any call on it. A disk that is gone is
   *  never made again in its place: the agent's learning and its runs' folders were on it, and a new empty disk would
   *  hide that they are lost. Its owner drops it, and the next run makes a new one. */
  const readyReused = async (diskId: string, pending: boolean): Promise<void> => {
    try {
      const disk = await ready(diskId, pending);
      if (!placement) checkRegion(diskId, disk);
    } catch (error) {
      if (error instanceof ArchilClaimRefused) throw error;
      if (error instanceof ArchilDiskError && error.status === 404) {
        const agent = options.agentId;
        throw new ArchilClaimRefused(`This agent's Archil disk ${diskId} is gone: Archil has no disk ${diskId} in region ${region}. The agent's learning and its runs' folders were on it, so no new disk is made in its place. DELETE /v2/agents/${agent}/archil drops it (an agent made here is archived first, POST /v2/agents/${agent}/archive, and unarchived after), and the agent's next run makes a new one.`, { cause: error });
      }
      throw new ArchilClaimRefused(`This agent's Archil disk ${diskId} is not ready in region ${region}: ${(error as Error).message}`, { cause: error });
    }
  };
  // A launch that names no disk resolved to its agent's on its first claim, and that disk was kept for the run: a later
  // claim of the same run (a reopened one) mounts it or is refused, never another disk.
  const kept = launch === undefined && options.runId !== undefined ? await runDiskKept(options.store, options.runId) : undefined;
  const bound = launch?.kind === "agent" ? launch.diskId : kept?.diskId;
  if (kept?.region !== undefined && kept.region !== region) throw new ArchilClaimRefused(`The run's Archil disk ${kept.diskId} is pinned in ${kept.region}, not ${region}.`);
  // The agent's disk as its launch recorded it is mounted only while it is still the agent's and not being removed: a
  // run launched while DELETE /v2/agents/{id}/archil ran is refused, never started on a disk being deleted.
  if (bound !== undefined) {
    if (stored?.diskId !== bound || stored.removing) throw new ArchilClaimRefused(`This run's Archil disk ${bound} was its agent's, and it ${stored?.diskId === bound ? "is being" : "has been"} removed: start a new run, and it gets the agent's new disk.`);
    await readyReused(bound, stored.pending === true);
    if (beforeDiskUse) await beforeDiskUse();
    return { diskId: bound, kind: "agent", ...pin };
  }
  if (await options.untold?.()) throw new ArchilClaimRefused("This run was given something from a person's device before its files were kept on a disk, and they were not told that it may stay there: start a new run.");
  const keep = async (diskId: string): Promise<RunDisk> => {
    if (beforeDiskUse) await beforeDiskUse();
    if (options.runId !== undefined) await keepRunDisk(options.store, options.claim ?? options.runId, diskId, pin.region);
    return { diskId, kind: "agent", ...pin };
  };
  if (stored?.removing) throw new ArchilClaimRefused(`This agent's Archil disk ${stored.diskId} is being removed: start a new run once that is done, and it gets a new disk.`);
  if (stored !== undefined) {
    await readyReused(stored.diskId, stored.pending === true);
    return keep(stored.diskId);
  }
  if (beforeDiskUse) await beforeDiskUse();
  const name = diskNameOf(await serverIdOf(options.store), options.agentId);
  let id: string;
  try {
    const ensured = await ensureDisk(control, name, signal ? { signal } : {});
    id = ensured.id;
    // Stored before the wait, as pending, so a disk that never becomes available is still the agent's (DELETE
    // /v2/agents/{id}/archil finds it, and the plan's slot it takes is never lost) and a claim that finds it waits.
    if (placement) {
      await storePendingDisk(options.store, { diskId: id, region, scope: { kind: "agent", id: options.agentId } },
        options.defaultRegion, ensured.discard);
    } else {
      await storeAgentDisk(options.store, options.agentId, { diskId: id, region, pending: true });
    }
    await ready(id, true);
  } catch (error) {
    if (error instanceof ArchilDiskLimit) throw new ArchilClaimRefused(`This agent's Archil disk can't be made: ${diskLimitWords(error.limit)}.`, { cause: error });
    throw new ArchilClaimRefused(`This agent's Archil disk ${name} can't be made in region ${region}: ${(error as Error).message}`, { cause: error });
  }
  return keep(id);
}
