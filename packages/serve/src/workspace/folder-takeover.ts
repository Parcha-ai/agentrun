// EXPERIMENTAL: a pane's folder on its workspace disk (wt/<pane>, workspace-disk.ts) handed to a new pane once the box that
// held it is dead. In Archil's shared mode a box's `archil checkout` of the folder is a write delegation, the only one:
// every other client reads the folder and gets EROFS on a write. A client that dies without checking in leaves its
// delegation standing forever: Archil marks it orphaned within seconds (a live probe: under 5 s after kill -9 of the
// client), and never releases it on its own. So the server releases it, and only on two facts at once:
//   1. the box's provider confirms the box is gone (deleted, or never there), asked first and whatever Archil lists: a box
//      that is only paused, or one Archil lost touch with for a moment, keeps its folder, and
//   2. Archil lists every delegation on the folder as orphaned (its client is gone from Archil's view), the same ones in
//      two readings, the second right before the release.
// Then each orphaned delegation on the folder or under it (a mkdir takes one of its own and keeps it) is revoked (POST /api/disks/{id}/revoke-delegation), and the new pane's box
// checks the folder out. A folder whose holder is live, or whose box the provider still has, is refused in words, and
// nothing is revoked. Never a force: a pane never takes a folder from a live box.
//
// Archil's control API, with the account key as `Authorization: Bearer <key>`:
//   GET  {control}/api/disks/{id}/delegations         {data: {delegations: [{clientId, inodeId, path, isPending, isOrphaned}]}}
//   POST {control}/api/disks/{id}/revoke-delegation   {clientId, inodeId}
import { type ArchilControlOptions, controlOf, errorOf, scrub } from "./archil-mount-credential.js";

/** One write delegation on a disk, as Archil lists it. `path` is from the disk's root, with no leading slash. */
export interface ArchilDelegation {
  readonly clientId: string;
  readonly inodeId: number | string;
  readonly path: string;
  readonly isPending: boolean;
  readonly isOrphaned: boolean;
}

/** A call to Archil's delegations refused or not answered, in words with no secret in them. */
export class ArchilDelegationError extends Error {
  override name = "ArchilDelegationError";
  readonly status: number | undefined;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

type Context = { readonly signal?: AbortSignal };

async function call(options: ArchilControlOptions, method: string, path: string, what: string, context: Context, body?: unknown): Promise<Response> {
  const key = await options.key();
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(`${controlOf(options)}${path}`, {
      method,
      headers: { Authorization: `Bearer ${key}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      redirect: "error",
      ...(context.signal ? { signal: context.signal } : {}),
    });
  } catch (error) {
    throw new ArchilDelegationError(`Archil's control plane could not be reached to ${what}: ${scrub(error instanceof Error ? error.message : String(error), [key])}`);
  }
  if (!response.ok) {
    const { words } = await errorOf(response, [key]);
    throw new ArchilDelegationError(`Archil refused to ${what} (${response.status}): ${words}`, response.status);
  }
  return response;
}

const trimmed = (path: string): string => path.replace(/^\/+|\/+$/g, "");

/** Every write delegation on disk `diskId`. Only a whole list Archil answered counts: a body that can't be read, or a
 *  list that is not there or holds an entry that is not a delegation, is an ArchilDelegationError, never an empty list
 *  (which would read as a folder no one holds). */
export async function listDelegations(options: ArchilControlOptions, diskId: string, context: Context = {}): Promise<ArchilDelegation[]> {
  const what = `list the delegations on the disk ${diskId}`;
  const response = await call(options, "GET", `/api/disks/${encodeURIComponent(diskId)}/delegations`, what, context);
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    throw new ArchilDelegationError(`Archil's answer to ${what} could not be read whole: ${error instanceof Error ? error.message : String(error)}`, response.status);
  }
  const list = (body as { data?: { delegations?: unknown } } | null)?.data?.delegations;
  if (!Array.isArray(list)) throw new ArchilDelegationError(`Archil answered ${what} with no list of delegations`, response.status);
  return list.map((entry: unknown, at) => {
    const one = entry as Record<string, unknown> | null;
    const whole = typeof one?.clientId === "string" && (typeof one.inodeId === "number" || typeof one.inodeId === "string") && typeof one.path === "string" && typeof one.isOrphaned === "boolean";
    if (!whole) throw new ArchilDelegationError(`Archil answered ${what} with entry ${at} that is not a delegation (a clientId, an inodeId, a path and isOrphaned)`, response.status);
    return { clientId: one!.clientId as string, inodeId: one!.inodeId as number | string, path: trimmed(one!.path as string), isPending: one!.isPending === true, isOrphaned: one!.isOrphaned as boolean };
  });
}

/** Whether any client holds folder `folder` of disk `diskId`, or a folder in it. Nothing is revoked. */
export async function folderHeld(options: ArchilControlOptions, diskId: string, folder: string, context: Context = {}): Promise<boolean> {
  const at = trimmed(folder);
  return (await listDelegations(options, diskId, context)).some((one) => one.path === at || one.path.startsWith(`${at}/`));
}

/** Revokes one delegation. */
export async function revokeDelegation(options: ArchilControlOptions, diskId: string, delegation: Pick<ArchilDelegation, "clientId" | "inodeId">, context: Context = {}): Promise<void> {
  const response = await call(options, "POST", `/api/disks/${encodeURIComponent(diskId)}/revoke-delegation`, `revoke a delegation on the disk ${diskId}`, context, { clientId: delegation.clientId, inodeId: delegation.inodeId });
  await response.body?.cancel().catch(() => undefined);
}

/** What a takeover found and did: `free`, no delegation was on the folder; `taken`, the dead box's were revoked. */
export type FolderTakeover = { readonly outcome: "free" } | { readonly outcome: "taken"; readonly revoked: number };

/** A takeover refused: the folder's holder is live, or its box is not confirmed gone. Nothing was revoked. */
export class FolderHeld extends Error {
  override name = "FolderHeld";
  /** Archil lists a delegation on the folder that is not orphaned (its client is live, or died seconds ago), or its list
   *  changed between two readings; false when the box is not confirmed gone. */
  readonly live: boolean;
  constructor(message: string, live: boolean) {
    super(message);
    this.live = live;
  }
}

export interface FolderTakeoverOptions {
  readonly control: ArchilControlOptions;
  readonly diskId: string;
  /** The folder, from the disk's root: wt/<pane>. */
  readonly folder: string;
  /** Whether the provider says the box that held the folder is gone (deleted, or never there). Asked first, before
   *  Archil's list is read. */
  readonly boxGone: () => Promise<boolean>;
  readonly signal?: AbortSignal;
}

/** The folder's dead holder released, on the two facts in this module's header, so a new pane's box can check it out.
 *  FolderHeld when either fact is missing; ArchilDelegationError when Archil refuses or is not reached. */
export async function takeOverFolder(options: FolderTakeoverOptions): Promise<FolderTakeover> {
  const { control, diskId, signal } = options;
  const folder = trimmed(options.folder);
  const context = signal ? { signal } : {};
  // The provider is asked first, whatever Archil lists: every other box that records the folder keeps it.
  if (!(await options.boxGone())) throw new FolderHeld(`The folder ${folder}'s last box is not confirmed gone: a paused box keeps its folder, so it is not taken.`, false);
  // The checkout of the folder, and any delegation under it (a mkdir takes one and keeps it): all the dead client's.
  const read = async () => (await listDelegations(control, diskId, context)).filter((one) => one.path === folder || one.path.startsWith(`${folder}/`));
  const orphans = (held: readonly ArchilDelegation[]) => {
    const live = held.filter((one) => !one.isOrphaned);
    if (live.length > 0) throw new FolderHeld(`The folder ${folder} is checked out by a live client (${live.length} delegation${live.length === 1 ? "" : "s"} not orphaned): its pane is still running, so it is not taken.`, true);
  };
  const first = await read();
  orphans(first);
  // Read once more right before anything is let go: what goes is what both readings hold, by client and inode.
  const held = await read();
  orphans(held);
  const name = (one: ArchilDelegation) => `${one.clientId} ${one.inodeId}`;
  const before = new Set(first.map(name));
  if (held.length !== first.length || !held.every((one) => before.has(name(one)))) throw new FolderHeld(`The folder ${folder}'s delegations changed between two readings: another client may be taking it, so it is not taken.`, true);
  if (held.length === 0) return { outcome: "free" };
  for (const one of held) await revokeDelegation(control, diskId, one, context);
  return { outcome: "taken", revoked: held.length };
}
