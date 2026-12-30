// EXPERIMENTAL: a workspace's own Archil disk, which every pane of the workspace mounts whole. Its layout, at the root:
//   wt/                 one folder per pane (wt/<pane>), each written by its own pane alone
//   repos/              the server's full bare mirrors of the workspace's repositories, repos/<owner>/<name>.git (repo-mirror.ts)
//   desk/               what every agent of the workspace reads: desk/AGENTS.md, the workspace's instructions
//   agents/<agent>/     one folder per agent (agentDirName, as on an agent's own disk), holding its AGENTS.md
//   .model-logins/      sealed model logins a host keeps, one per connection (model-login-store.ts): made by the first
//                       write of one, and refused by every file route
// The disk is made on request (ensureWorkspaceDisk: POST /v2/workspace/disk, for a new workspace or one that has run for
// a while), never as a side effect of a read. It is named agentrun-<server id>-<part> (workspaceDiskNameOf), idempotent by
// that name, and stored on the workspace (workspaceDiskOf), as an agent's own disk is stored on the agent: made, stored
// as pending, waited for until Archil reads it available, then stored plain. It is stored before its id is answered
// anywhere, and from then on it is that workspace's alone: a run of another workspace that names it in `archil_disk` is
// refused at its launch and its claim as a disk Archil does not have (archil-settings.ts launchDiskHolder). Its layout is made the same way every time:
// a folder that is there is left as it is, and an instruction file that is there is never replaced (a create that only
// lands where nothing is), so an ensure run again on a workspace whose people edited desk/AGENTS.md keeps their words.
// The plan's disk limit refuses in words. Neither the key nor a token is in any error.
// While DELETE /v2/workspace/disk has the stored row marked `removing`, no ensure, launch, claim, pane or file route uses
// the disk (workspaceDiskDeletingWords), and no write here takes the mark off.
import { createHash } from "node:crypto";
import { type ArchilDiskRecord, serverIdOf, storedDiskRow, storePendingDisk, workspaceDiskKey } from "../archil-settings.js";
import type { Runs, Settings } from "../store/index.js";
import type { ArchilDisk } from "./archil-disk.js";
import { ArchilDiskLimit, availableDisk, ensureDisk } from "./archil-disks.js";
import type { ArchilControlOptions } from "./archil-mount-credential.js";
import { agentDirName } from "./paths.js";

/** The folders at a workspace disk's root, in the order they are made. */
export const WORKSPACE_FOLDERS = ["wt", "repos", "desk", "agents"] as const;

/** The reserved folder at the root for a host's sealed model logins (model-login-store.ts). Not one of WORKSPACE_FOLDERS:
 *  no route lists, reads or writes it as files. */
export const MODEL_LOGINS_FOLDER = ".model-logins";

/** The workspace's instructions, read by every agent of it, as a key from the disk's root. */
export const DESK_INSTRUCTIONS = "desk/AGENTS.md";

/** Agent `agentId`'s folder on its workspace's disk, as a key from the root. */
export const agentFolderKey = (agentId: string): string => `agents/${agentDirName(agentId)}`;

/** Agent `agentId`'s instructions on its workspace's disk. */
export const agentInstructionsKey = (agentId: string): string => `${agentFolderKey(agentId)}/AGENTS.md`;

/** What a new desk/AGENTS.md says, until people of the workspace write their own. */
export const DESK_SEED = [
  "# Workspace instructions",
  "",
  "Every agent of this workspace reads this file at the start of each pane, before its own agents/<agent>/AGENTS.md and the repository's own instruction file.",
  "Write here what holds for the whole workspace: how its repositories are built and tested, and what no agent may do.",
  "",
].join("\n");

/** What a new agents/<agent>/AGENTS.md says, until someone writes the agent's own. */
export const agentSeed = (agentId: string): string => [
  `# Instructions for ${agentId}`,
  "",
  "This agent reads this file at the start of each pane, after the workspace's desk/AGENTS.md. Write here what holds for this agent alone.",
  "",
].join("\n");

/** The disk stored on a workspace. `pending`: made, and not yet read available at Archil. `removing`: DELETE
 *  /v2/workspace/disk has begun deleting it. */
export type WorkspaceDisk = ArchilDiskRecord<"workspace"> & { readonly removing?: true };

/** What a use of a workspace disk marked `removing` is told. */
export const workspaceDiskDeletingWords = (diskId: string): string =>
  `The workspace's Archil disk ${diskId} is being deleted (DELETE /v2/workspace/disk), so nothing uses it. Call the delete again if it did not finish; once it has, POST /v2/workspace/disk makes a new one.`;

export { workspaceDiskKey };

function workspaceDiskRow(store: { settings: Pick<Settings, "get"> }, workspace: string | null, defaultRegion?: string, placement = false) {
  return storedDiskRow(store, workspaceDiskKey(workspace), { kind: "workspace", id: workspace }, defaultRegion, placement);
}

/** The disk stored on `workspace`, or undefined when it has none yet. */
export async function workspaceDiskOf(store: { settings: Pick<Settings, "get"> }, workspace: string | null, defaultRegion?: string, placement = false): Promise<WorkspaceDisk | undefined> {
  return (await workspaceDiskRow(store, workspace, defaultRegion, placement))?.disk;
}

/** The stored row as `value`, unless it is marked `removing`. With `diskId`, only over a row that still names that disk,
 *  so a disk deleted meanwhile is never stored again. With a placement rule the write is a compare-and-swap; without one
 *  it is a plain put after the read, and a delete stays out by taking turns with the ensure (archil-routes.ts). */
async function writeWorkspaceDisk(store: { settings: Pick<Settings, "get" | "put" | "putIfAbsent" | "replaceIf"> }, workspace: string | null, value: Record<string, unknown>, placement: boolean | undefined, diskId?: string): Promise<void> {
  const key = workspaceDiskKey(workspace);
  for (;;) {
    const row = (diskId === undefined && placement ? await store.settings.putIfAbsent(key, value) : await store.settings.get(key)) as { diskId?: unknown; removing?: unknown } | null | undefined;
    if (row?.removing === true) throw new WorkspaceDiskRefused(workspaceDiskDeletingWords(String(row.diskId)), { deleting: true });
    if (diskId !== undefined && row?.diskId !== diskId) throw new WorkspaceDiskRefused(`The workspace's Archil disk ${diskId} was deleted or replaced while this ensure ran: ask again.`);
    if (!placement) return store.settings.put(key, value);
    if (await store.settings.replaceIf(key, row, value)) return;
  }
}

/** The name of `workspace`'s disk on server `serverId`: agentrun-<server id>-<part>. The requests with no workspace share
 *  `ws`; a workspace of letters, digits, dashes and underscores alone, at most 46 of them, is `w-<workspace>`; any other
 *  (a dot or a colon, or longer) is `x-<its first 21 such characters>-<24 hex digits of its SHA-256>`. An agent's own disk
 *  is `i-` or `h-` (archil-settings.ts diskNameOf) and the uploads disk `files`, so no name is another's. */
export function workspaceDiskNameOf(serverId: string, workspace: string | null): string {
  if (workspace === null) return `agentrun-${serverId}-ws`;
  const plain = /^[A-Za-z0-9_-]{1,46}$/.test(workspace);
  const part = plain ? `w-${workspace}` : `x-${workspace.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 21)}-${createHash("sha256").update(workspace).digest("hex").slice(0, 24)}`;
  return `agentrun-${serverId}-${part}`;
}

/** A workspace disk that could not be made or laid out, in words naming the disk and the region, never a secret. */
export class WorkspaceDiskRefused extends Error {
  override name = "WorkspaceDiskRefused";
  /** The plan's disk limit, which no retry gets past. */
  readonly limit: boolean;
  /** The disk is being deleted. */
  readonly deleting: boolean;
  constructor(message: string, options: { cause?: unknown; limit?: boolean; deleting?: boolean } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.limit = options.limit === true;
    this.deleting = options.deleting === true;
  }
}

export interface EnsureWorkspaceDiskOptions {
  readonly store: { readonly settings: Pick<Settings, "get" | "put" | "putIfAbsent" | "replaceIf">; readonly runs: Pick<Runs, "list"> };
  /** The region of a disk made before placement. */
  readonly defaultRegion: string;
  /** Only placement writers race accounts for a disk and publish its region and scope. */
  readonly placement?: boolean;
  /** The request's workspace; null for a request that carries none. */
  readonly workspace: string | null;
  /** The workspace's agents: each gets its folder and an AGENTS.md where it has none. */
  readonly agents: readonly string[];
  /** The control plane of the account key's region, with the key. */
  readonly control: ArchilControlOptions;
  /** The disk's file API, by its id. */
  readonly disk: (diskId: string) => ArchilDisk;
  readonly signal?: AbortSignal;
  /** How long a disk just made may read `creating` (default 120 s). */
  readonly availableMs?: number;
}

/** What an ensure did: the disk, whether this call made it, and the keys it created (a folder or file that was there
 *  is not among them). */
export interface EnsuredWorkspaceDisk {
  readonly diskId: string;
  readonly name: string;
  readonly made: boolean;
  readonly created: readonly string[];
}

const EMPTY = new Uint8Array(0);

/** Lays out the workspace disk: its folders, desk/AGENTS.md and each agent's folder and AGENTS.md, keeping what is there. */
export async function layOutWorkspaceDisk(disk: ArchilDisk, agents: readonly string[]): Promise<string[]> {
  const created: string[] = [];
  for (const folder of WORKSPACE_FOLDERS) await disk.putObject(`${folder}/`, EMPTY);
  if (await disk.createObject(DESK_INSTRUCTIONS, Buffer.from(DESK_SEED, "utf8"))) created.push(DESK_INSTRUCTIONS);
  for (const agentId of [...new Set(agents)].sort()) {
    await disk.putObject(`${agentFolderKey(agentId)}/`, EMPTY);
    if (await disk.createObject(agentInstructionsKey(agentId), Buffer.from(agentSeed(agentId), "utf8"))) created.push(agentInstructionsKey(agentId));
  }
  return created;
}

/** The workspace's disk, made when it has none (or found by its name, when an earlier ensure made it and was cut off),
 *  waited for until available, and laid out (layOutWorkspaceDisk). Refused in words (WorkspaceDiskRefused). */
export async function ensureWorkspaceDisk(options: EnsureWorkspaceDiskOptions): Promise<EnsuredWorkspaceDisk> {
  const { store, workspace, control, signal } = options;
  const name = workspaceDiskNameOf(await serverIdOf(store), workspace);
  const context = signal ? { signal } : {};
  let diskId: string;
  let made = false;
  const refuseWhileDeleting = async (): Promise<void> => {
    const disk = await workspaceDiskOf(store, workspace, options.defaultRegion, options.placement);
    if (disk?.removing) throw new WorkspaceDiskRefused(workspaceDiskDeletingWords(disk.diskId), { deleting: true });
  };
  try {
    await refuseWhileDeleting();
    const row = await workspaceDiskRow(store, workspace, options.defaultRegion, options.placement);
    const stored = row?.disk;
    if (stored !== undefined) {
      diskId = stored.diskId;
      if (stored.region !== control.region) throw new WorkspaceDiskRefused(`The workspace's disk ${diskId} needs the Archil account in ${stored.region}.`);
    } else {
      const ensured = await ensureDisk(control, name, context);
      diskId = ensured.id;
      made = ensured.made;
      // Stored before the wait, as pending, so a disk that never becomes available is still the workspace's.
      if (options.placement) {
        await storePendingDisk(store, { diskId, region: control.region, scope: { kind: "workspace", id: workspace } },
          options.defaultRegion, ensured.discard).catch(async (error: unknown) => {
          await refuseWhileDeleting();
          throw error;
        });
      } else {
        await writeWorkspaceDisk(store, workspace, { diskId, pending: true }, options.placement);
      }
    }
    const disk = await availableDisk(control, diskId, { ...(options.availableMs !== undefined ? { timeoutMs: options.availableMs } : {}), ...context });
    if (disk.region !== "" && disk.region !== control.region) throw new WorkspaceDiskRefused(`The workspace's Archil disk ${diskId} is in region ${disk.region}, and this server's Archil key is for region ${control.region}.`);
    if (stored === undefined || stored.pending) {
      await writeWorkspaceDisk(store, workspace, { diskId, ...(options.placement || row?.regional ? { region: control.region, scope: { kind: "workspace", id: workspace } } : {}) }, options.placement, diskId);
    }
    await refuseWhileDeleting();
  } catch (error) {
    if (error instanceof WorkspaceDiskRefused) throw error;
    if (error instanceof ArchilDiskLimit) throw new WorkspaceDiskRefused(`The workspace's Archil disk can't be made: ${error.limit === undefined ? "your Archil plan's disk limit is reached" : `your Archil plan allows ${error.limit} disks`}; upgrade or delete a disk.`, { cause: error, limit: true });
    throw new WorkspaceDiskRefused(`The workspace's Archil disk ${name} can't be made or read in region ${control.region}: ${(error as Error).message}`, { cause: error });
  }
  let created: string[];
  try {
    created = await layOutWorkspaceDisk(options.disk(diskId), options.agents);
  } catch (error) {
    throw new WorkspaceDiskRefused(`The workspace's Archil disk ${diskId} was made, and its folders could not be laid out: ${(error as Error).message}. Ask again: what is there is kept.`, { cause: error });
  }
  return { diskId, name, made, created };
}
