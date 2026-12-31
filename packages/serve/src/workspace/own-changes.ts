// A copied computer on a folder that other runs work in too: what is saved out of it, and what is brought into it when it
// comes back, by three listings of the folder.
//   known  what this run last had in common with the disk: each path as the computer listed it and as the disk did
//   here   the computer's copy now
//   disk   the disk now
// An entry the run changed is saved, one others changed is brought in, and one that both changed stays twice: the disk's at
// its path, the run's beside it under a name of its own (besideName).
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { fail, type FolderMeta, ok, type Result } from "@parcha/agentrun-computer";
import type { FolderStore } from "./synced-folder.js";

/** An entry of the computer's copy, as its listing gives it. */
export type Here = { readonly type: "file" | "dir" | "symlink"; readonly size: number; readonly mtimeMs: number; readonly mode: number; readonly target?: string };
/** An entry on the disk: `version` moves whenever what the entry holds does. */
export type OnDisk = { readonly type: "file" | "dir" | "symlink"; readonly version: string };
/** One path both had alike. */
export type Shared = { readonly here: Here; readonly disk: OnDisk };

export type Back = {
  /** The disk's, for the computer: new there, or changed there alone. */
  readonly bring: readonly string[];
  /** Gone from the disk and untouched here: removed here, the deepest first. */
  readonly drop: readonly string[];
  /** Changed on both sides. */
  readonly both: readonly string[];
};

const changedHere = (was: Here | undefined, now: Here | undefined): boolean =>
  was === undefined || now === undefined ? was !== now
    : was.type !== now.type || was.mode !== now.mode || was.target !== now.target || (now.type === "file" && (was.size !== now.size || was.mtimeMs !== now.mtimeMs));
const changedThere = (was: OnDisk | undefined, now: OnDisk | undefined): boolean =>
  was === undefined || now === undefined ? was !== now : was.type !== now.type || was.version !== now.version;
const depth = (path: string): number => path.split("/").length;

/** What a computer that comes back is given and what stands twice, before anything of it is saved. Everything else is the
 *  run's own change, or none. A folder is brought and dropped as its own entry, never with what is in it; two folders at one
 *  path are the same folder, whoever made them. */
export function backOf(known: ReadonlyMap<string, Shared>, here: ReadonlyMap<string, Here>, disk: ReadonlyMap<string, OnDisk>): Back {
  const bring: string[] = [];
  const drop: string[] = [];
  const both: string[] = [];
  for (const path of new Set([...known.keys(), ...here.keys(), ...disk.keys()])) {
    const [was, mine, theirs] = [known.get(path), here.get(path), disk.get(path)];
    if (!changedThere(was?.disk, theirs)) continue;
    if (mine?.type === "dir" && theirs?.type === "dir") continue;
    if (!changedHere(was?.here, mine)) {
      if (theirs) bring.push(path);
      else if (mine) drop.push(path);
    } else if (theirs && mine) both.push(path);
    // Deleted here and changed there: theirs stays, and comes in. Changed here and deleted there: the run's own is saved.
    else if (theirs) bring.push(path);
  }
  // A folder the run put something into stays, with what the run put there.
  const stays = new Set<string>();
  const dropping = new Set(drop);
  for (const path of here.keys()) if (!dropping.has(path)) for (let up = posix.dirname(path); up !== "."; up = posix.dirname(up)) stays.add(up);
  return { bring: bring.sort(), drop: drop.filter((path) => !stays.has(path)).sort((a, b) => depth(b) - depth(a) || (a < b ? -1 : 1)), both: both.sort() };
}

/** The name the run's own version of `path` gets where another's stands at it: beside it, its ending kept, and free. */
export function besideName(path: string, taken: (path: string) => boolean): string {
  const { dir, name, ext } = posix.parse(path);
  for (let n = 1; ; n++) {
    const at = posix.join(dir, `${name} (this run's${n === 1 ? "" : ` ${n}`})${ext}`);
    if (!taken(at)) return at;
  }
}

/** One file as this run last had it in common with the disk: its bytes by their sum, and the listing's own words for it
 *  (`mark`), where one has listed it since. */
export type Held = { readonly size: number; readonly sum: string; readonly mark?: string };
/** What the disk holds of the folder for this run: files by path, the folders, and the modes and links. */
export type Had = { readonly files: Map<string, Held>; readonly dirs: Set<string>; meta: FolderMeta };
export const nothingHad = (): Had => ({ files: new Map(), dirs: new Set(), meta: { modes: {}, links: {} } });

const sumOf = (body: Uint8Array): string => createHash("sha256").update(body).digest("hex");

/** Whether the disk's file at `path` holds the bytes `had` says, read whole: a write in place can leave every word of a
 *  listing as it was. "gone": nothing is there. */
export async function sameBytes(store: Pick<FolderStore, "read">, path: string, had: Pick<Held, "size" | "sum">, isGone: (error: unknown) => boolean, signal?: AbortSignal): Promise<boolean | "gone"> {
  const sum = createHash("sha256");
  let size = 0;
  try {
    // One byte past what it had: a file that only grew is another.
    for await (const chunk of store.read(path, had.size + 1, signal)) {
      size += chunk.length;
      if (size > had.size) return false;
      sum.update(chunk);
    }
  } catch (error) {
    if (isGone(error)) return "gone";
    throw error;
  }
  return size === had.size && sum.digest("hex") === had.sum;
}

const entryChanges = <T>(was: Readonly<Record<string, T>>, now: Readonly<Record<string, T>>): (readonly [string, T | undefined])[] =>
  [...new Set([...Object.keys(was), ...Object.keys(now)])].map((path) => [path, Object.hasOwn(now, path) ? now[path] : undefined] as const)
    .filter(([path, value]) => value !== (Object.hasOwn(was, path) ? was[path] : undefined));
const withChanges = <T>(on: Readonly<Record<string, T>>, changes: readonly (readonly [string, T | undefined])[]): Record<string, T> => {
  const next = new Map(Object.entries(on));
  for (const [path, value] of changes) value === undefined ? next.delete(path) : next.set(path, value);
  return Object.fromEntries([...next].sort(([a], [b]) => (a < b ? -1 : 1)));
};

/**
 * `store`, a folder others write to as well, as one run's copy is saved to it. A file the run wrote is put, whoever wrote
 * it last. One it deleted is deleted only while the disk still has the bytes this run knew; a folder, only while nothing
 * is in it (`empty`). Of the modes and links, one record for the whole folder, only what this run changed is written into
 * what stands there, and once more where a write beside it took them out again. `had` is kept to each write.
 */
export function ownChangesStore(store: FolderStore, had: Had, { empty, isGone }: { empty(path: string): Promise<boolean>; isGone(error: unknown): boolean }): FolderStore {
  const { putStream } = store;
  const refused = (error: unknown): Result<void> => fail("refused", error instanceof Error ? error.message : String(error));
  async function* summed(chunks: AsyncIterable<Uint8Array>, told: (held: Held) => void): AsyncGenerator<Uint8Array> {
    const sum = createHash("sha256");
    let size = 0;
    for await (const chunk of chunks) {
      sum.update(chunk);
      size += chunk.length;
      yield chunk;
    }
    told({ size, sum: sum.digest("hex") });
  }
  return {
    entries: (onPage) => store.entries(onPage),
    read: (path, size, signal) => summed(store.read(path, size, signal), (held) => void had.files.set(path, held)),
    readMeta: (signal) => store.readMeta(signal),
    put: async (path, body) => {
      const put = await store.put(path, body);
      if (put.ok) had.files.set(path, { size: body.length, sum: sumOf(body) });
      return put;
    },
    ...(putStream === undefined ? {} : { putStream: async (path: string, size: number, chunks: AsyncIterable<Uint8Array>) => {
      let held: Held | undefined;
      const put = await putStream.call(store, path, size, summed(chunks, (all) => (held = all)));
      if (put.ok && held) had.files.set(path, held);
      return put;
    } }),
    mkdir: async (path) => {
      const made = await store.mkdir(path);
      if (made.ok) had.dirs.add(path);
      return made;
    },
    remove: async (path, type) => {
      try {
        if (type === "dir") {
          const removed = (await empty(path)) ? await store.remove(path, type) : ok(undefined);
          if (removed.ok) had.dirs.delete(path);
          return removed;
        }
        const known = had.files.get(path);
        const same = known !== undefined && (await sameBytes(store, path, known, isGone));
        const removed = same === true ? await store.remove(path, type) : ok(undefined);
        if (removed.ok) had.files.delete(path);
        return removed;
      } catch (error) {
        return refused(error);
      }
    },
    meta: async (meta) => {
      const modes = entryChanges(had.meta.modes, meta.modes);
      const links = entryChanges(had.meta.links, meta.links);
      try {
        for (let tries = 0; tries < 2; tries++) {
          const on = (await store.readMeta()) ?? { modes: {}, links: {} };
          const next = { modes: withChanges(on.modes, modes), links: withChanges(on.links, links) };
          if (entryChanges(on.modes, next.modes).length === 0 && entryChanges(on.links, next.links).length === 0) break;
          const wrote = await store.meta(next);
          if (!wrote.ok) return wrote;
        }
      } catch (error) {
        return refused(error);
      }
      had.meta = meta;
      return ok(undefined);
    },
  };
}
