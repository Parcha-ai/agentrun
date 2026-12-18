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
//   sync.json left beside no folder, and a tombstone no remover holds, the same way.
// Each removes the name's folder with its exec spill folder and its sync.json beside it (removeFolder: each renamed to the
// remover's own tombstone, its hold checked again, and only the tombstone removed), and takes the name
// only while its row is the run whose end and release it checked. A link where the folders are (Mode 1's wt or wt/<agent>)
// is never followed: both refuse it (localPaneFolders).
// Both take the name in the store first (Runs.forgetPane, under the agent's pane lock, only once its run has ended): a
// mark that refuses every start of the name while the folder and its exec spill folder beside it (archil.ts
// spillFolderOf) are removed, so no pane mounts a folder under removal. The mark goes once both are (Runs.releasePane). A
// removal cut short keeps it: the name's next DELETE, or the janitor's next sweep, finishes the removal. One remover at a
// time holds a name (removerOf): another that finds it held refuses (DELETE, retryable) or passes it by (the janitor),
// so no remover lets the mark go while another still removes.
import { randomUUID } from "node:crypto";
import { lstat, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ApiError } from "./errors.js";
import { PANE_MAIN, PANE_NAME, PANES_PER_AGENT_ENV, paneFoldersOn, RESERVED_PANE_NAMES } from "./pane-names.js";
import { isFinalRunState } from "./store/run-states.js";
import type { KeptPane, Store } from "./store/index.js";
import { archilRegionOf, spillFolderOf, syncMetaOf, syncMetaRunOf } from "./workspace/archil.js";
import { archilHasExec } from "./workspace/archil-mount-credential.js";
import { localFolderOf, localWorkspace } from "./workspace/local.js";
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

/** What pane `name`'s folder keeps beside it in wt/<agent>, as the disk's own helpers name them for its root: its exec
 *  spill folder (archil.ts spillFolderOf) and its sync.json (syncMetaOf), the modes and links a synced sandbox's claim
 *  records and a later claim of the name would read again. */
function besideOf(name: string): { readonly spill: string; readonly meta: string } {
  const at = (path: string): string => path.slice("wt/".length);
  return { spill: at(spillFolderOf(`wt/${name}`)), meta: at(syncMetaOf(`wt/${name}`)) };
}

/** The pane name an entry of wt/<agent> is kept for: its folder, its spill folder or its sync.json (besideOf), else none.
 *  A name the disk's helpers treat as a run's (pane-names.ts RESERVED_PANE_NAMES, which no new start takes) keeps its two
 *  where they put them. */
function ownerOf(entry: Entry): string | undefined {
  const base = entry.name.replace(/\.(exec-out|sync\.json)$/, "");
  for (const name of [entry.name, base, ...RESERVED_PANE_NAMES]) {
    if (name === PANE_MAIN || !PANE_NAME.test(name)) continue;
    const beside = besideOf(name);
    if (entry.kind === "dir" && (entry.name === name || entry.name === beside.spill)) return name;
    if (entry.kind === "file" && entry.name === beside.meta) return name;
  }
  return undefined;
}

/** What is in `folders` (wt/<agent>): nothing when it is not there yet. */
async function listed(folders: Workspace): Promise<Entry[]> {
  return folders.list("").catch((error: unknown) => {
    if (isWorkspaceError(error, "NOT_FOUND")) return [];
    throw error;
  });
}

/** What a remover renames a path of wt/<agent> to before it removes it: `<path>.removing-<its token>`, in the same
 *  folder, a name no pane, spill folder or sync.json has (ownerOf owns none). A token starts with the time its hold was
 *  taken (removerOf), so the janitor tells an old one. Before a folder is renamed, its remover writes its marker in it,
 *  `.removing-<token>` (markerOf), whose content names that token too (markerText): a tombstone holds its remover's
 *  marker only when it is what that remover marked, and a file of the name a user made is never taken for one (isMarker). */
const TOMBSTONE = ".removing-";
const TOMBSTONE_OF = /^(.+)\.removing-((\d+)-[0-9a-f-]{36})$/;
const markerOf = (folder: string, token: string): string => `${folder}/${TOMBSTONE}${token}`;
const MARKER_OF = /^\.removing-(\d+-[0-9a-f-]{36})$/;
const markerText = (token: string): string => `pane folder removal ${token}\n`;

/** Whether `path` of `work` is the marker remover `token` wrote: a file of its name whose content is markerText. One that
 *  can't be read is not. */
async function isMarker(work: Workspace, path: string, token: string): Promise<boolean> {
  const found = await work.stat(path).catch(() => undefined);
  if (found?.kind !== "file" || found.size > 200) return false;
  return Buffer.from(await work.read(path).catch(() => new Uint8Array())).toString("utf8") === markerText(token);
}

/** Whether `token` holds pane `name` of agent `agentId`, or a name it shares a folder with (RESERVED_PANE_NAMES). */
async function tokenHolds(settings: Pick<Store["settings"], "get">, agentId: string, name: string | undefined, token: string): Promise<boolean> {
  const names = [...new Set([...(name === undefined ? [] : [name]), ...RESERVED_PANE_NAMES])];
  return (await Promise.all(names.map((one) => settings.get(removerKey(one, agentId))))).some((one) => isRemoverHold(one) && one.token === token);
}

/** The markers (removeFolder) in folder `dir` of `work` whose remover holds pane `name` no more: one that stopped
 *  between marking the folder and renaming it. Removed; any other file stays, one of a marker's name too (isMarker). */
async function clearMarkers(work: Workspace, dir: string, settings: Pick<Store["settings"], "get">, agentId: string, name: string): Promise<void> {
  for (const entry of await work.list(dir)) {
    const token = MARKER_OF.exec(entry.name)?.[1];
    const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
    if (entry.kind === "file" && token !== undefined && (await isMarker(work, path, token)) && !(await tokenHolds(settings, agentId, name, token))) await work.remove(path, { force: true });
  }
}

/** Named pane `name`'s folder as its claim opens it (runner/pane-loop.ts): a checkout's `.git/info/exclude` names the
 *  removers' markers at its root alone (local to it, never committed; a file of the name deeper in shows), so a marker
 *  never shows in its git status, and a marker whose
 *  remover holds the name no more is removed. */
export async function claimedPaneFolder(work: Workspace, settings: Pick<Store["settings"], "get">, agentId: string, name: string): Promise<void> {
  if ((await work.stat(".git"))?.kind === "dir") {
    const exclude = ".git/info/exclude";
    const text = (await work.stat(exclude)) === undefined ? "" : Buffer.from(await work.read(exclude)).toString("utf8");
    if (!text.split("\n").includes(`/${TOMBSTONE}*`)) await work.write(exclude, `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}/${TOMBSTONE}*\n`);
  }
  await clearMarkers(work, "", settings, agentId, name);
}

/** Why `folders` renames nothing (renameIn), so no folder of it is removed: an Archil disk whose region has no serverless
 *  exec. Asked before a removal holds or takes a name, which stays usable. */
function noRenameIn(folders: Workspace): string | undefined {
  const region = archilRegionOf(folders);
  return region !== undefined && !archilHasExec(region) ? `its Archil disk's region ${region} has no serverless exec, which a pane folder's removal renames it with` : undefined;
}

/** `from` of wt/<agent> renamed `to` in that folder, in one step, never over something at `to`: false when nothing is at
 *  `from`. This machine's folder by rename(2); a disk's by `mv` in its exec (its file API has no rename), so a region
 *  whose disk runs no exec removes no pane folder (424). */
async function renameIn(folders: Workspace, from: string, to: string): Promise<boolean> {
  const local = localFolderOf(folders);
  if (local !== undefined) {
    const there = async (path: string) => lstat(join(local, path)).then(() => true, (error: unknown) => ((error as NodeJS.ErrnoException)?.code === "ENOENT" ? false : Promise.reject(error)));
    if (!(await there(from))) return false;
    if (await there(to)) throw new Error(`${to} is there already`);
    await rename(join(local, from), join(local, to));
    return true;
  }
  const done = await folders.exec(["sh", "-c", 'if [ ! -e "$1" ] && [ ! -L "$1" ]; then exit 4; fi; if [ -e "$2" ] || [ -L "$2" ]; then exit 3; fi; exec mv -T -- "$1" "$2"', "sh", from, to], { env: { PATH: "/usr/local/bin:/usr/bin:/bin" }, timeoutMs: 60_000 });
  if (done.code === 4) return false;
  if (done.code !== 0) throw new Error(`${from} could not be renamed (${done.code === 3 ? `${to} is there already` : `exit ${done.code}: ${done.stderr.slice(0, 200)}`})`);
  return true;
}

/** Pane `name`'s spill folder and its sync.json, then its folder, removed: whole trees, no link in them followed; one not
 *  there is gone. Its own two beside it, never another name's (sharersOf): a pane started again in the name finds no link
 *  an earlier synced claim recorded, which would take a regular file of the new checkout for that link. The folder last,
 *  so a removal cut short leaves the folder a DELETE asked again still finds.
 *  Each is first renamed to this remover's tombstone (TOMBSTONE), its hold checked again, and only then is the tombstone
 *  removed: never the path itself, so a remover that stalls past its hold, and finds it taken over (a later pane of the
 *  name may have its folder at the path by then), removes nothing a later pane has: a later pane's (no marker of its own
 *  in it, a sync.json naming another run) goes back at once; its own only while its name is still marked, else it is
 *  left to the janitor. `runId`: the run whose end this removal checked. */
async function removeFolder(folders: Workspace, name: string, remover: Remover, others: readonly string[], step: { renamed: boolean; uncertain: boolean }, marked: () => Promise<boolean>, runId: string | undefined): Promise<void> {
  const { spill, meta } = besideOf(name);
  for (const path of [spill, meta, name]) {
    if (others.includes(path)) continue;
    await remover.check();
    const found = await folders.stat(path);
    if (found === undefined) continue;
    // A folder is marked while the hold is this remover's (checked after): a tombstone without the mark is not its own.
    const marker = found.kind === "dir" ? markerOf(path, remover.token) : undefined;
    if (marker !== undefined) {
      await folders.write(marker, markerText(remover.token));
      try {
        await remover.check();
      } catch (lost) {
        await folders.remove(marker, { force: true }).catch(() => undefined);
        throw lost;
      }
    }
    const tomb = `${path}${TOMBSTONE}${remover.token}`;
    const moved = await renameIn(folders, path, tomb).catch(async (error: unknown) => {
      // Not known to have failed (an exec whose answer was lost, a deadline): renamed unless the tombstone is surely not
      // there, so the name stays taken and the hold stands until it is stale (Remover.release `keep`).
      if ((await folders.stat(tomb).catch(() => "unknown")) !== undefined) step.renamed = step.uncertain = true;
      throw error;
    });
    if (!moved) continue;
    step.renamed = true;
    if (marker !== undefined && !(await isMarker(folders, `${tomb}/${marker.slice(path.length + 1)}`, remover.token))) {
      // Not what this remover marked: a later pane's (its hold taken over meanwhile). Back at once, whatever the hold, and
      // never removed by anyone (the janitor neither: it holds no marker).
      const back = await renameIn(folders, tomb, path).catch(() => false);
      throw new Error(`another remover took the pane ${name} over, and ${path} was a later pane's by then: ${back ? "renamed back" : `its path taken again, kept as ${tomb}`}`);
    }
    try {
      // Still held after the rename: what was renamed is this remover's (a hold lost is never regained, and only another
      // remover's takeover lets a pane of the name start).
      await remover.check();
    } catch (lost) {
      // Lost between its check and this one. A file (sync.json) is its own when it names the run this removal read
      // (`runId`); one that names another, or none (an earlier build's), is a later pane's: back at once where it was.
      if (marker === undefined && (runId === undefined || syncMetaRunOf(await folders.read(tomb)) !== runId)) {
        const back = await renameIn(folders, tomb, path).catch(() => false);
        throw new Error(`${(lost as Error).message}, and ${path} was a later pane's by then: ${back ? "renamed back" : `its path taken again, kept as ${tomb}`}`);
      }
      // Its own goes back only while the name is still taken for its removal (its mark), never to a later pane of the
      // name; else it is left to the janitor.
      if ((await marked().catch(() => false)) && (await renameIn(folders, tomb, path).catch(() => false)) && marker !== undefined) await folders.remove(marker, { force: true }).catch(() => undefined);
      throw lost;
    }
    await removeTomb(folders, tomb, marker === undefined ? undefined : marker.slice(path.length + 1));
  }
}

/** Tombstone `tomb` removed, its remover's marker (`marker`, in it) last of all it holds, so one whose removal is cut
 *  short is still marked, and a retry or the janitor finishes it; done only once nothing is at the path. */
async function removeTomb(folders: Workspace, tomb: string, marker: string | undefined): Promise<void> {
  if (marker !== undefined) {
    for (const entry of await folders.list(tomb)) {
      if (entry.name !== marker) await folders.remove(`${tomb}/${entry.name}`, { recursive: true, force: true });
    }
    await folders.remove(`${tomb}/${marker}`, { force: true });
  }
  await folders.remove(tomb, { recursive: true, force: true });
  if ((await folders.stat(tomb)) !== undefined) throw new Error(`${tomb} is still there after its removal`);
}

/** The other names among `stored` (the agent's kept panes and removal marks) whose folder, or what is beside it, is a path
 *  of pane `name`'s (its folder and what is beside it, besideOf), or the reverse: only names an earlier build made among
 *  RESERVED_PANE_NAMES (`work` spills into `exec-out`'s folder). Its removal holds them too, is refused while one has not
 *  ended or its sandbox is not let go, and never removes their folders. */
function sharersOf(name: string, stored: Iterable<string>): string[] {
  const pathsOf = (one: string): string[] => [one, ...Object.values(besideOf(one))];
  const own = new Set(pathsOf(name));
  return [...new Set(stored)].filter((other) => other !== name && pathsOf(other).some((path) => own.has(path))).sort();
}

/** The first of `sharers` whose pane has not ended, or whose sandbox is not let go yet (stillHeld). */
async function blockingSharer(store: PaneFolderDeps["store"], kept: readonly KeptPane[], sharers: readonly string[]): Promise<KeptPane | undefined> {
  for (const pane of kept.filter((one) => sharers.includes(one.name))) {
    if (!isFinalRunState(pane.state) || (await stillHeld(store, pane.runId))) return pane;
  }
  return undefined;
}

/** Each of `names` held for this remover (removerOf), in order, or none: `busy` with the run the holder named when another
 *  holds one (each taken already let go, as when taking one throws). */
async function removersOf(settings: PaneFolderDeps["store"]["settings"], agentId: string, names: readonly string[], runId: string | undefined): Promise<Remover | { readonly busy: true; readonly runId?: string }> {
  const held: Remover[] = [];
  let done = false;
  try {
    for (const name of names) {
      const one = await removerOf(settings, agentId, name, runId);
      if ("busy" in one) return one;
      held.push(one);
    }
    done = true;
  } finally {
    // Busy, or a store that failed to answer: each hold taken is let go, never left to go stale.
    if (!done) for (const taken of held) await taken.release().catch(() => undefined);
  }
  return {
    token: held[0]!.token,
    check: async () => { for (const one of held) await one.check(); },
    release: async (keep) => { for (const one of held) await one.release(keep); },
  };
}

/** How often a remover renews its hold of a name (removerOf) while it removes, and how long a hold not renewed stands
 *  before another remover takes it over: only one whose process went down mid-removal, or that stalled, stops renewing.
 *  A hold's time is its server's clock (the settings store keeps values, and has no clock of its own to stamp them), so a
 *  takeover waits PANE_REMOVER_SKEW_MS more for servers whose clocks differ. A takeover too early costs no work either:
 *  the remover it was taken from removes only its own tombstones (removeFolder). */
export const PANE_REMOVER_RENEW_MS = 60_000;
export const PANE_REMOVER_STALE_MS = 5 * 60_000;
export const PANE_REMOVER_SKEW_MS = 60_000;

const removerKey = (name: string, agentId: string): string => `pane.remover.${name}.${agentId}`;

type RemoverHold = { readonly token: string; readonly at: number; readonly runId?: string };
const isRemoverHold = (value: unknown): value is RemoverHold => typeof value === "object" && value !== null && typeof (value as RemoverHold).token === "string" && typeof (value as RemoverHold).at === "number";

/** One remover's hold of a name: `check` throws once it is no longer this remover's (or a renewal of it failed);
 *  `release` lets its own row go; `token` names its tombstones. */
interface Remover {
  readonly token: string;
  check(): Promise<void>;
  /** `keep`: the row stays, renewed no more, so it holds until it is stale (a rename whose outcome is not known). */
  release(keep?: boolean): Promise<void>;
}

/** Agent `agentId`'s pane `name` held for one remover: a settings row written only when absent, with its own token, and
 *  renewed while it removes. A second DELETE or sweep finds it held (undefined) and never removes beside it, nor lets the
 *  name's mark go under it, so the name is let go only once its one remover has finished. A hold not renewed for
 *  PANE_REMOVER_STALE_MS (its remover's process gone) is taken over, so a removal cut short is finished; the remover it
 *  was taken from checks before each step (`check`) and stops. */
async function removerOf(settings: PaneFolderDeps["store"]["settings"], agentId: string, name: string, runId: string | undefined): Promise<Remover | { readonly busy: true; readonly runId?: string }> {
  const key = removerKey(name, agentId);
  let mine: RemoverHold = { token: `${Date.now()}-${randomUUID()}`, at: Date.now(), ...(runId !== undefined ? { runId } : {}) };
  const saved = await settings.putIfAbsent(key, mine);
  const held = (isRemoverHold(saved) && saved.token === mine.token) || (isRemoverHold(saved) && Date.now() - saved.at > PANE_REMOVER_STALE_MS + PANE_REMOVER_SKEW_MS && (await settings.replaceIf(key, saved, mine)));
  if (!held) return { busy: true, ...(isRemoverHold(saved) && saved.runId !== undefined ? { runId: saved.runId } : {}) };
  let lost = false;
  let renewing: Promise<void> = Promise.resolve();
  const timer = setInterval(() => {
    renewing = renewing.then(async () => {
      const next = { ...mine, at: Date.now() };
      // A renewal that fails, or that the store does not answer, is a hold this remover can't show it has: it stops.
      if (await settings.replaceIf(key, mine, next).catch(() => false)) mine = next;
      else lost = true;
    });
  }, PANE_REMOVER_RENEW_MS);
  timer.unref();
  return {
    token: mine.token,
    check: async () => {
      await renewing;
      const now = await settings.get(key);
      if (lost || !isRemoverHold(now) || now.token !== mine.token) throw new Error(`another remover took the pane ${name} over`);
    },
    release: async (keep) => {
      clearInterval(timer);
      await renewing;
      if (!keep) await settings.removeIf(key, mine).catch(() => false);
    },
  };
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
  readonly store: { readonly runs: Pick<Store["runs"], "keptPanes" | "forgetPane" | "releasePane" | "restorePane" | "removingPanes">; readonly computerIntervals: Pick<Store["computerIntervals"], "forRun">; readonly settings: Pick<Store["settings"], "get" | "putIfAbsent" | "replaceIf" | "removeIf"> };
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

/** A removal that failed before it renamed anything (removeFolder `step`) puts the name back as forgetPane found it
 *  (`was`), while its hold is still this remover's: the ended pane's row again (its retention as before, Runs.restorePane),
 *  no row, or the mark of a removal unfinished before (kept, for the janitor). Nothing of the folder changed, so a later
 *  DELETE or sweep starts again, and a start of the name meanwhile finds the folder as it was. */
async function untake(store: PaneFolderDeps["store"], agentId: string, name: string, remover: Remover, step: { readonly taken: boolean; readonly renamed: boolean }, was: string | null): Promise<void> {
  if (!step.taken || step.renamed || was === "") return;
  await remover.check().then(() => (was === null ? store.runs.releasePane(agentId, name) : store.runs.restorePane(agentId, name, was)), () => undefined).catch(() => undefined);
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
  const noRename = folders === undefined ? undefined : noRenameIn(folders);
  if (noRename !== undefined) throw new ApiError("upstream_failed", `The pane ${name}'s folder can't be removed in this region: ${noRename}. The name stays as it was: its next start finds its folder.`);
  // A name an earlier build made whose folder another's spills into (sharersOf): refused while that one works there.
  const all = await deps.store.runs.keptPanes(agentId);
  const sharers = sharersOf(name, [...all.map((one) => one.name), ...(await deps.store.runs.removingPanes(agentId))]);
  const blocking = await blockingSharer(deps.store, all, sharers);
  if (blocking) throw new ApiError("pane_not_deletable", `The pane ${name} shares a folder with the pane ${blocking.name} (run ${blocking.runId}), which has not ended or whose sandbox is not let go yet: delete ${name} once it has.`, { retryable: true, details: { reason: "live", run_id: blocking.runId } });
  // One remover of the name (and of those it shares a folder with) at a time: another delete, or the janitor, removing
  // it now is waited out, never joined.
  const remover = await removersOf(deps.store.settings, agentId, [name, ...sharers], kept?.runId);
  if ("busy" in remover) throw new ApiError("pane_not_deletable", `The pane ${name}'s folder is being removed by another delete or the server's clean-up: ask again once that has finished.`, { retryable: true, details: { reason: "stopping", ...(remover.runId !== undefined ? { run_id: remover.runId } : {}) } });
  const step = { taken: false, renamed: false, uncertain: false };
  const was = kept?.runId ?? (removing ? "" : null);
  try {
    // Taken only while the name's row is still the run whose end and release were checked above (none, or a removal's
    // mark, as read): a pane of the name started since, ended or not, keeps its folder.
    if ((await deps.store.runs.forgetPane(agentId, name, was)) === "live") {
      throw nameMoved(name, (await deps.store.runs.keptPanes(agentId)).find((one) => one.name === name), kept);
    }
    step.taken = true;
    if (folders !== undefined) await removeFolder(folders, name, remover, sharers, step, async () => (await deps.store.runs.removingPanes(agentId)).includes(name), kept?.runId).catch(failed("was not removed"));
    await remover.check().catch(failed("was not removed"));
    await deps.store.runs.releasePane(agentId, name);
  } catch (error) {
    await untake(deps.store, agentId, name, remover, step, was);
    throw error;
  } finally {
    await remover.release(step.uncertain);
  }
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
    // A disk that renames nothing removes nothing: no name of it is held or taken.
    const noRename = noRenameIn(folders);
    if (noRename !== undefined) {
      deps.log?.(`the pane folders of agent ${id} are not swept: ${noRename}`);
      continue;
    }
    const kept = new Map((await deps.store.runs.keptPanes(id)).map((one) => [one.name, one]));
    // Each pane name with a folder, a spill folder or a sync.json here (ownerOf; main has none: a sync.json beside no
    // folder is one a removal before it kept), and each whose removal is unfinished.
    const names = new Map<string, number>();
    for (const entry of entries) {
      const name = ownerOf(entry);
      if (name !== undefined) names.set(name, Math.max(names.get(name) ?? 0, entry.mtimeMs));
    }
    for (const name of removing) names.set(name, 0);
    for (const [name, listedAt] of names) {
      const pane = kept.get(name);
      // A marker a remover left in the folder (removeFolder) once it holds the name no more.
      if (entries.some((entry) => entry.kind === "dir" && entry.name === name)) await clearMarkers(folders, name, deps.store.settings, id, name).catch((error: unknown) => deps.log?.(`the markers in the pane folder ${name} of agent ${id} were not cleared: ${(error as Error)?.message ?? error}`));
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
      // A name sharing a folder with another (sharersOf) waits while that one works there; one remover of them at a time.
      const sharers = sharersOf(name, [...kept.keys(), ...removing]);
      if (await blockingSharer(deps.store, [...kept.values()], sharers)) continue;
      const remover = await removersOf(deps.store.settings, id, [name, ...sharers], pane?.runId);
      if ("busy" in remover) continue;
      const step = { taken: false, renamed: false, uncertain: false };
      const was = pane?.runId ?? (removing.has(name) ? "" : null);
      try {
        // Taken only while the name's row is still what this read (a pane started and ended since keeps its folder).
        if ((await deps.store.runs.forgetPane(id, name, was)) === "live") continue;
        step.taken = true;
        await removeFolder(folders, name, remover, sharers, step, async () => (await deps.store.runs.removingPanes(id)).includes(name), pane?.runId);
        await remover.check();
        await deps.store.runs.releasePane(id, name);
        removed.push(`${id}/${name}`);
      } catch (error) {
        await untake(deps.store, id, name, remover, step, was);
        deps.log?.(`the pane folder ${name} of agent ${id} could not be removed: ${(error as Error)?.message ?? error}`);
      } finally {
        await remover.release(step.uncertain);
      }
    }
    // A tombstone (removeFolder) a remover left, as old as a folder kept idle, whose token holds no name any more: one
    // that lost its hold, or whose process went down while it removed it. Only a folder holding its remover's marker: one
    // without (another pane's folder a remover could not rename back, a file) is never removed, only told.
    for (const entry of entries) {
      const found = TOMBSTONE_OF.exec(entry.name);
      if (found === null || now - Number(found[3]) < deps.keepMs) continue;
      if (await tokenHolds(deps.store.settings, id, ownerOf({ ...entry, name: found[1]! }), found[2]!)) continue;
      if (!(await isMarker(folders, markerOf(entry.name, found[2]!), found[2]!))) {
        deps.log?.(`the tombstone ${entry.name} of agent ${id} is kept: it holds no marker of its remover, so it may be another pane's`);
        continue;
      }
      try {
        await removeTomb(folders, entry.name, `${TOMBSTONE}${found[2]}`);
        removed.push(`${id}/${entry.name}`);
      } catch (error) {
        deps.log?.(`the tombstone ${entry.name} of agent ${id} could not be removed: ${(error as Error)?.message ?? error}`);
      }
    }
  }
  return removed;
}
