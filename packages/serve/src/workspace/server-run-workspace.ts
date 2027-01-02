// The server's read-only view of a run's folder: what the server reads a run's files through (its file routes), with no
// runner claim. Mode 1: the run's local folder (runFolder). Mode 2 (the server's Archil settings present): the run's
// folder on the run's Archil disk (runKey; the disk its launch record names, else its agent's), its account key by the
// one resolver (archil-key.ts: the server's
// ARCHIL_API_KEY, else the sealed row), with no claim around it: no exec, no spill sweep, no mount credential, no mount.
//
// A Mode 2 run's recordings (serverRecordingsWorkspace): its recordings folder on the same disk (recordingsKey, beside its
// folder), where its runner puts each finished file (recordings-disk.ts), read-only the same way. Mode 1 has none there:
// its recordings are in the folder on this machine (run-recordings.ts recordingsWorkspace).
//
// Read-only: read, list (and listDeep), stat and grep work as the run's own Workspace answers them (a link is never
// followed). Every call that would change the folder, run something in it, or put it in a computer is refused with
// REFUSED in plain words: only the run's runner writes its folder.
import { lstat } from "node:fs/promises";
import { agentDiskOf, archilPlacementEnabled, archilRegionsEnabled, type ArchilSettings, loadArchilSettings, runDiskKept } from "../archil-settings.js";
import { readLaunchBody, type RunLaunch } from "../run-launch.js";
import { type RunRow, type Store, StoreLaunchMissing } from "../store/index.js";
import type { KeyEnv } from "../key-meta.js";
import { ArchilClaimRefused } from "./archil-claim.js";
import { type ArchilDisk, type ArchilDiskOptions, archilDisk } from "./archil-disk.js";
import { archilAccount } from "./archil-key.js";
import { archilWorkspace } from "./archil.js";
import type { Processes } from "./attach.js";
import { type FolderSource, localFolderStore } from "./copy-folder.js";
import { localWorkspace } from "./local.js";
import { serverFilesOn } from "../store/server-files.js";
import { agentKey, recordingsKey, runFolder, runKey, serverKey } from "./paths.js";
import { packedRead, packedSource, packState } from "./packed-folder.js";
import { copiedPlaces } from "./run-places.js";
import type { FolderStore } from "./synced-folder.js";
import type { ProviderTell } from "./provider-error-words.js";
import { type Workspace, WorkspaceError } from "./workspace.js";

/** Why a write is refused on the server's view of a run's folder. */
export const SERVER_READS_ONLY = "the server reads a run's files; only its runner writes them";

export interface ServerRunWorkspaceOptions {
  /** The server's data directory (Mode 1's run folders are under it). */
  readonly data: string;
  /** The server's seal key, which opens the Archil account key in Mode 2; undefined when it was started without one. */
  readonly sealKey: Buffer | undefined;
  /** Makes the Archil disk (default archilDisk): a test's fake. */
  readonly makeDisk?: (options: ArchilDiskOptions) => ArchilDisk;
  /** The server's environment: an ARCHIL_API_KEY there is the account key, over a saved one, and the Archil settings
   *  there (ARCHIL_SETTINGS_ENV) the region and S3 URL, over the saved row. */
  readonly env?: KeyEnv;
  /** The server's log, where Archil's own words go when a read of the run's files fails (the caller reads serve's,
   *  provider-error-words.ts). Default: the server's stderr. */
  readonly log?: (line: string) => void;
}

const serverLog = (line: string): void => void process.stderr.write(`agentrun-serve: ${line}\n`);

const refuse = async (): Promise<never> => {
  throw new WorkspaceError("REFUSED", SERVER_READS_ONLY);
};
const refusedProcesses: Processes = { start: refuse, read: refuse, write: refuse, signal: refuse, wait: refuse, list: refuse };

/** `workspace` with its reads only: read, list, listDeep (where it has one), stat and grep pass through; everything else
 *  is refused. */
export function readOnlyWorkspace(workspace: Pick<Workspace, "read" | "list" | "stat" | "grep" | "readStream" | "listDeep" | "fileEntry">): Workspace {
  const { listDeep, fileEntry } = workspace;
  return {
    read: (path, range) => workspace.read(path, range),
    ...(workspace.readStream ? { readStream: workspace.readStream.bind(workspace) } : {}),
    list: (dir) => workspace.list(dir),
    ...(listDeep === undefined ? {} : { listDeep: (dir: string, options?: { readonly after?: string; readonly shallow?: boolean }) => listDeep.call(workspace, dir, options) }),
    stat: (path) => workspace.stat(path),
    ...(fileEntry === undefined ? {} : { fileEntry: (path: string) => fileEntry.call(workspace, path) }),
    grep: (pattern, options) => workspace.grep(pattern, options),
    write: refuse,
    append: refuse,
    mkdir: refuse,
    remove: refuse,
    exec: refuse,
    process: refusedProcesses,
    mountSpec: refuse,
    attach: refuse,
  };
}

/** The disk on which the run keeps its folder, or undefined when it has none yet. */
type DiskLocation = { diskId: string; region: string };
async function diskForRead(store: Pick<Store, "runs" | "settings">, runId: string, agentId: string, defaults: ArchilSettings, env: KeyEnv | undefined, known?: RunLaunch): Promise<DiskLocation | undefined> {
  const launch = known ?? await store.runs.launch(runId).then((row) => readLaunchBody(row.body), (error: unknown) => (error instanceof StoreLaunchMissing ? undefined : Promise.reject(error)));
  // A regional pane can pin a workspace disk at claim time. Single-account reads
  // still follow the launch or, if it named no disk, the agent's current disk.
  const pin = archilRegionsEnabled(env) ? await runDiskKept(store, runId, launch) : launch?.archilDisk;
  if (pin) return { diskId: pin.diskId, region: pin.region ?? defaults.region };
  return agentDiskOf(store, agentId, defaults.region, archilPlacementEnabled(env));
}

// The root itself always stats as a folder. Its parent must list it.
async function folderOnDisk(disk: ArchilDisk, key: string, tell: ProviderTell): Promise<boolean> {
  const cut = key.lastIndexOf("/");
  return (await archilWorkspace(disk, key.slice(0, cut), { tell }).stat(key.slice(cut + 1)))?.kind === "dir";
}

/**
 * Run `runId`'s folder as the server reads it, read-only; null when there is no such run, or its folder is not there yet.
 * In Mode 2, an Archil account key that is not saved, or a server with no seal key, is UNAVAILABLE in words that name
 * what to save, never a value.
 */
export async function serverRunWorkspace(store: Pick<Store, "runs" | "settings" | "sealedKeys">, runId: string, options: ServerRunWorkspaceOptions): Promise<Workspace | null> {
  const run = await store.runs.get(runId);
  if (run === undefined) return null;
  const settings = await loadArchilSettings(store, options.env);
  // The run's disk (Mode 2): the one its launch record names, else its agent's; none yet when its agent has no disk (its
  // first run was not claimed), so it has no folder.
  const location = settings && await diskForRead(store, runId, run.agentId, settings, options.env);
  if (settings !== undefined && location === undefined) return null;
  let workspace: Workspace;
  if (settings === undefined) {
    const folder = runFolder(options.data, run.agentId, runId);
    const there = await lstat(folder).catch((error: NodeJS.ErrnoException) => {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return undefined;
      throw new WorkspaceError("UNAVAILABLE", `the server can't read this run's folder: ${error?.message ?? error}`, { cause: error });
    });
    if (!there?.isDirectory()) return null;
    workspace = localWorkspace(folder, { under: options.data });
  } else {
    const { disk, tell } = await serverDiskOf(store, runId, location!, settings, options);
    const packed = await packedRead(store.settings, disk, run);
    if (packed) {
      const source = packed.view ?? archilWorkspace(disk, runKey(run.agentId, runId), { tell });
      return { ...readOnlyWorkspace(source), packIncomplete: packed.incomplete, ...(run.state === "running" ? { lastPack: true } : {}) };
    }
    const key = runKey(run.agentId, runId);
    if (!await folderOnDisk(disk, key, tell)) return null;
    workspace = archilWorkspace(disk, key, { tell });
  }
  return readOnlyWorkspace(workspace);
}

/** Run `runId`'s folder as a copy reads it (copy-folder.ts), found as serverRunWorkspace finds it; null where that is. */
export async function runFolderSource(store: Pick<Store, "runs" | "settings" | "sealedKeys">, runId: string, options: ServerRunWorkspaceOptions, signal?: AbortSignal): Promise<FolderSource | null> {
  const run = await store.runs.get(runId);
  if (run === undefined) return null;
  const settings = await loadArchilSettings(store, options.env);
  if (settings === undefined) {
    if (!await serverRunWorkspace(store, runId, options) || (await packState(store.settings, run))?.pack) return null;
    return localFolderStore(runFolder(options.data, run.agentId, runId), options.data);
  }
  const location = await diskForRead(store, runId, run.agentId, settings, options.env);
  if (location === undefined) return null;
  const { disk, tell } = await serverDiskOf(store, runId, location, settings, options);
  const saved = await packState(store.settings, run);
  if (saved && saved.disk !== disk.id) return null;
  if (saved?.pack) return packedSource(disk, run, saved.pack, signal);
  const key = runKey(run.agentId, runId);
  if (!saved && !await folderOnDisk(disk, key, tell)) return null;
  const { entries, read, readMeta } = archilWorkspace(disk, key, { tell, serverFiles: await serverFilesOn(store, location.diskId) }).syncStore();
  return { entries, read, readMeta };
}

export class UnreadableFolderLaunch extends Error {}
/** Where run `runId`'s folder is kept on its disk, for the save of a computer kept past the run's end alone;
 *  undefined where it is on no disk. */
export async function runFolderStore(store: Pick<Store, "runs" | "settings" | "sealedKeys">, run: Pick<RunRow, "id" | "agentId">, options: Omit<ServerRunWorkspaceOptions, "data">): Promise<FolderStore | undefined> {
  const launch = await store.runs.launch(run.id).then(row => readLaunchBody(row.body)).catch(() => undefined);
  if (!launch || launch.oneFileSystemUnread) throw new UnreadableFolderLaunch("The run's folder could not be determined from its launch.");
  const settings = await loadArchilSettings(store, options.env);
  const location = settings && (await diskForRead(store, run.id, run.agentId, settings, options.env, launch));
  if (!location) return undefined;
  const { disk, tell } = await serverDiskOf(store, run.id, location, settings, options);
  const copies = launch.oneFileSystem === "agent" && { key: agentKey(run.agentId), runId: run.id, places: copiedPlaces(run.agentId, run.id) };
  return archilWorkspace(disk, runKey(run.agentId, run.id), {
    tell, serverFiles: await serverFilesOn(store, location.diskId),
    ...(copies ? { copies } : {}),
  }).syncStore();
}

/** The server's handle on disk `diskId` for reads of run `runId`'s files: the account key by the one resolver
 *  (archil-key.ts), the disk made with it as the claim makes it, with no exec image (the server's view runs nothing), and
 *  where Archil's words go, cut of the key. A key not saved, or no seal key, is UNAVAILABLE in words naming what to save. */
async function serverDiskOf(store: Pick<Store, "sealedKeys" | "settings">, runId: string, location: DiskLocation, defaults: ArchilSettings, options: Omit<ServerRunWorkspaceOptions, "data">): Promise<{ disk: ArchilDisk; tell: ProviderTell }> {
  try {
    const account = await archilAccount(location.region, { store, defaults, env: options.env, sealKey: options.sealKey });
    const disk = (options.makeDisk ?? archilDisk)({ disk: location.diskId, region: location.region, s3BaseUrl: account.s3Url, key: account.control.key });
    // Archil's words on the log line are cut of the account key, as of every secret's shape.
    return { disk, tell: { runId, log: options.log ?? serverLog, secrets: [account.control.key()] } };
  } catch (error) {
    if (error instanceof ArchilClaimRefused) throw new WorkspaceError("UNAVAILABLE", `the server can't read this run's files: ${error.message}`, { cause: error });
    throw new WorkspaceError("UNAVAILABLE", `the server can't make this server's Archil disk: ${(error as Error)?.message ?? error}`, { cause: error });
  }
}

/**
 * Run `runId`'s recordings folder on its Archil disk as the server reads it, read-only (Mode 2): null in Mode 1, when there
 * is no such run, or when the run has no disk yet. The folder need not be there: a listing of it is then empty. A key not
 * saved, or no seal key, is UNAVAILABLE, as serverRunWorkspace says.
 */
export async function serverRecordingsWorkspace(store: Pick<Store, "runs" | "settings" | "sealedKeys">, runId: string, options: ServerRunWorkspaceOptions): Promise<Workspace | null> {
  const settings = await loadArchilSettings(store, options.env);
  if (settings === undefined) return null;
  const run = await store.runs.get(runId);
  if (run === undefined) return null;
  const location = await diskForRead(store, runId, run.agentId, settings, options.env);
  if (location === undefined) return null;
  const { disk, tell } = await serverDiskOf(store, runId, location, settings, options);
  return readOnlyWorkspace(archilWorkspace(disk, serverKey(recordingsKey(run.agentId, runId), await serverFilesOn(store, location.diskId)), { tell }));
}
