// Where a run on its agent's one folder finds its files, by their names in its computer. Such a run (its launch says
// oneFileSystem, for its life) starts where every other run of its agent does, and has a folder of its own inside:
//   root  what the computer mounts, at MOUNT_AT: the agent's folder, or the whole of the workspace's disk
//   cwd   the agent's folder, where its shell starts and its relative paths are
//   run   the run's own folder: its inputs, skills, temporary files and logs, and what is listed, shared and deleted
//         with it. The server keeps it where it keeps any run's (paths.ts runKey).
// On an Archil disk the whole disk is mounted by a computer that can (a shared disk, run-workspace.ts), and the agent's
// folder alone is a copy, kept to what that folder has (shared-copy.ts), in a computer that copies.
import { posix } from "node:path";
import { COMPUTER_ROOT, agentKey, portPath, runKey } from "./paths.js";

export type RunPlaces = { readonly root: string; readonly cwd: string; readonly run: string; /** In a computer that copies the folder, and in no other. */ readonly copied?: true; /** In a computer that mounts the agent's folder alone for a run that has the whole disk (placesAlone). */ readonly alone?: true };

/** What a computer mounts for such a run: its agent's folder alone, or the disk with every agent's. */
export type Mounts = "agent" | "workspace";
export const isMounts = (value: unknown): value is Mounts => value === "agent" || value === "workspace";

/** The disk key of what is mounted ("" for the whole disk). */
export const mountedKey = (agentId: string, mounts: Mounts): string => (mounts === "workspace" ? "" : agentKey(agentId));

/** openRunWorkspace's `mounts` and `copies` for the run launched as `launch`. On an Archil disk (`archil`) the whole disk
 *  is mounted, and the agent's folder alone is copied: a computer that mounts starts in its run's own folder then. */
export const mountsOf = (launch: { readonly oneFileSystem?: Mounts }, archil: boolean): { readonly mounts?: Mounts; readonly copies?: true } => (!launch.oneFileSystem ? {} : archil && launch.oneFileSystem === "agent" ? { copies: true } : { mounts: launch.oneFileSystem });

/** What a start, and a claim, of a run with the whole disk are refused in where its computer can't mount it. `computer`:
 *  by its name. */
export const cantMountWords = (computer: string): string => `This run can't have the whole workspace's disk: ${computer} can't mount it.`;

/** Where such a run's files are in a computer that copies its agent's folder. */
export const copiedPlaces = (agentId: string, runId: string): RunPlaces => ({ ...placesOf(agentId, runId, "agent"), copied: true });

/** A whole disk's places for a turn whose computer mounts the agent's folder alone: at the same paths, with nothing of the
 *  disk outside that folder there. */
export const placesAlone = (places: RunPlaces): RunPlaces => ({ ...places, root: places.cwd, alone: true });

/** The run's places by what mountsOf gave it. */
export const placesBy = (agentId: string, runId: string, { mounts, copies }: ReturnType<typeof mountsOf>): RunPlaces | undefined =>
  mounts ? placesOf(agentId, runId, mounts) : copies ? copiedPlaces(agentId, runId) : undefined;

/** `places` where the computer holds them: one that mounts its folder, or one that copies it, as they say. */
export const placesIn = (places: RunPlaces | undefined, mounted: { readonly check: { readonly sync?: boolean; readonly packed?: true } } | undefined): RunPlaces | undefined =>
  mounted !== undefined && !mounted.check.packed && (mounted.check.sync === true) === (places?.copied === true) ? places : undefined;

export function placesOf(agentId: string, runId: string, mounts: Mounts): RunPlaces {
  const under = mountedKey(agentId, mounts);
  const at = (key: string): string => posix.join(COMPUTER_ROOT, key.slice(under.length));
  return { root: COMPUTER_ROOT, cwd: at(agentKey(agentId)), run: at(runKey(agentId, runId)) };
}

/** The variable that names `run` to the agent's commands. */
export const RUN_FOLDER_ENV = "AGENTRUN_RUN_FOLDER";

/** What such a run's commands are started with: its own folder's name, and the folders git takes no repository from when
 *  it is called below them: those between the agent's folder and the run's, and those above the agent's. A git called in
 *  the run's folder finds none above it; one called in a folder of the agent's still finds the agent's own. */
export const placesEnv = ({ root, cwd, run }: RunPlaces): Readonly<Record<string, string>> => {
  const above: string[] = [];
  for (let at = posix.dirname(run); at !== cwd; at = posix.dirname(at)) above.push(at);
  for (let at = cwd; at !== root;) above.push((at = posix.dirname(at)));
  return { [RUN_FOLDER_ENV]: run, GIT_CEILING_DIRECTORIES: above.join(":") };
};

/** `given` as the absolute path in the computer it names: relative to `cwd`, one under a name of `aliases` (a CLI's own
 *  working directory) as under `cwd`. Undefined outside `root`. */
export function placed(given: string, { root, cwd }: RunPlaces, aliases: readonly string[] = []): string | undefined {
  const rel = portPath(given, [cwd, ...aliases]);
  if (rel !== undefined) return posix.join(cwd, rel);
  const under = portPath(posix.isAbsolute(given) ? given : posix.join(cwd, given), [root]);
  return under === undefined ? undefined : posix.join(root, under);
}
