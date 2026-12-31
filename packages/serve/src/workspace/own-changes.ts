// A copied computer on a folder that other runs work in too: what is saved out of it, and what is brought into it when it
// comes back, by three listings of the folder.
//   known  what this run last had in common with the disk: each path as the computer listed it and as the disk did
//   here   the computer's copy now
//   disk   the disk now
// An entry the run changed is saved, one others changed is brought in, and one that both changed stays twice, one of them
// beside the other under a name of its own (besideName): the run's where its computer comes back, the other's where the run
// saves over it at work.
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { fail, type FileEntry, type FolderMeta, ok, type Result } from "@parcha/agentrun-computer";
import type { Beside } from "./beside.js";
import type { FolderStore } from "./synced-folder.js";

/** An entry of the computer's copy, as its listing gives it. */
export type Here = { readonly type: FileEntry["type"]; readonly size: number; readonly mtimeMs: number; readonly mode: number; readonly target?: string };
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
 *  path are the same folder, whoever made them, and only its mode comes in. Where one side has a folder and the other put
 *  something else in its place, the path stands twice once both have work there. */
export function backOf(known: ReadonlyMap<string, Shared>, here: ReadonlyMap<string, Here>, disk: ReadonlyMap<string, OnDisk>, removed?: ReadonlySet<string>): Back {
  const bring: string[] = [];
  const drop: string[] = [];
  const both: string[] = [];
  for (const path of new Set([...known.keys(), ...here.keys(), ...disk.keys()])) {
    const [was, mine, theirs] = [known.get(path), here.get(path), disk.get(path)];
    if (!theirs && mine?.type === "file" && removed?.has(path)) {
      drop.push(path);
      continue;
    }
    if (!changedThere(was?.disk, theirs)) continue;
    if (mine?.type === "dir" && theirs?.type === "dir" && changedHere(was?.here, mine)) continue;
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
  for (const path of [...bring]) {
    // What the run has in a folder would go with it, and what comes in needs the folder the run's own entry stands in for.
    if (disk.get(path)!.type !== "dir" && here.get(path)?.type === "dir" && stays.has(path)) both.push(...bring.splice(bring.indexOf(path), 1));
    for (let up = posix.dirname(path); up !== "."; up = posix.dirname(up)) if (disk.get(up)?.type === "dir" && here.has(up) && here.get(up)!.type !== "dir" && !bring.includes(up) && !both.includes(up)) both.push(up);
  }
  return { bring: bring.sort(), drop: drop.filter((path) => !stays.has(path)).sort((a, b) => depth(b) - depth(a) || (a < b ? -1 : 1)), both: both.sort() };
}

/** The `n`th name for `whose` version of `path` beside the one that stands at it, its ending kept. */
export const nameBeside = (path: string, whose: string, n: number): string => {
  const { dir, name, ext } = posix.parse(path);
  return posix.join(dir, `${name} (${whose}${n === 1 ? "" : ` ${n}`})${ext}`);
};
/** The name the run's own version of `path` gets where another's stands at it: beside it, and free. */
export function besideName(path: string, taken: (path: string) => boolean, whose = "this run's"): string {
  for (let n = 1; ; n++) if (!taken(nameBeside(path, whose, n))) return nameBeside(path, whose, n);
}

/** One file as this run last had it in common with the disk: its bytes by their sum, and the listing's own words for it
 *  (`mark`), where one has listed it since. */
export type Held = { readonly size: number; readonly sum: string; readonly mark?: string };
/** What the disk holds of the folder for this run, by its paths there: files, the folders, and the modes and links; and
 *  what of the run's lies beside its name there (beside.ts). */
export type Had = { files: Map<string, Held>; dirs: Set<string>; meta: FolderMeta; beside: Beside };
export const nothingHad = (): Had => ({ files: new Map(), dirs: new Set(), meta: { modes: {}, links: {} }, beside: new Map() });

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

/** Keep the paths the run changed through the read-back of both records. */
export interface ChangingStore extends FolderStore {
  updating?(save: () => Promise<Result<void>>): Promise<Result<void>>;
  meta(meta: FolderMeta, changed?: ReadonlySet<string>): Promise<Result<void>>;
}

/** What ownChangesStore asks of the disk beside its FolderStore. */
export interface DiskNow {
  /** The file at `path` as a listing has it now, or undefined where none is. */
  look(path: string): Promise<{ readonly size: number; readonly mark?: string } | undefined>;
  /** `body` made at `path`; false, and nothing written, where something is. */
  create(path: string, body: Uint8Array): Promise<boolean>;
  /** Whether folder `path` holds nothing. */
  empty(path: string): Promise<boolean>;
  /** What stands at `path`. */
  kind(path: string): Promise<"file" | "dir" | undefined>;
  isGone(error: unknown): boolean;
}

/** A file up to this size is compared by its bytes, one short read; a larger one by the listing's word where it has one. */
const READ_TO_COMPARE = 256 * 1024;

/**
 * `store`, a folder others write to as well, as one run's copy is saved to it. A file the run wrote is put at its path;
 * where the disk's there is not the one the run last had, that one is kept beside it first. One it deleted is deleted only
 * while the disk still has the bytes this run knew; a folder, only while nothing is in it (`empty`). Of the modes and links, one record for the whole folder, only what this run changed is written into
 * what stands there, and once more where a write beside it took them out again. `had` is kept to each write.
 */
export function ownChangesStore(store: ChangingStore, had: Had, { look, create, empty, isGone }: Omit<DiskNow, "kind">): FolderStore {
  const { putStream } = store;
  const refused = (error: unknown): Result<void> => fail((error as { code?: unknown } | null)?.code === "limit" ? "limit" : "refused", error instanceof Error ? error.message : String(error));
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
  /** The size of another run's file at `path`, one this run never had or not as it had it; undefined where there is none. */
  const others = async (path: string): Promise<number | undefined> => {
    const known = had.files.get(path);
    const small = known !== undefined && known.size <= READ_TO_COMPARE;
    if (small && (await sameBytes(store, path, known, isGone)) !== false) return undefined;
    const now = await look(path);
    if (now === undefined) return undefined;
    // Bytes that were read have the say, whatever a listing's word for them is.
    if (known === undefined || small || known.size !== now.size) return now.size;
    if (known.mark !== undefined && known.mark === now.mark) return undefined;
    return (await sameBytes(store, path, known, isGone)) === false ? now.size : undefined;
  };
  /** The disk's file at `path` kept beside it under a free name, which is taken first by an empty file. One that grows or
   *  shrinks meanwhile is not kept, and nothing is saved over it. */
  const keepBeside = async (path: string, size: number): Promise<Held & { readonly at: string }> => {
    let at: string;
    for (let n = 1; !(await create((at = nameBeside(path, "another run's", n)), new Uint8Array(0))); n++);
    let held: Held | undefined;
    const theirs = summed(store.read(path, size + 1), (all) => (held = all));
    try {
      let put: Result<void>;
      if (putStream) put = await putStream.call(store, at, size, theirs);
      else {
        const parts: Uint8Array[] = [];
        for await (const part of theirs) parts.push(part);
        put = await store.put(at, Buffer.concat(parts));
      }
      if (!put.ok) throw Object.assign(new Error(put.error.message), { code: put.error.code });
      if (held?.size !== size) throw new Error(`${path} is being written by another run`);
      // Known from here on: where the run's own is not put then, the next save keeps no second copy.
      had.files.set(path, held);
      return { ...held, at };
    } catch (error) {
      await store.remove(at, "file").catch(() => undefined);
      throw error;
    }
  };
  /** What landed at `path`, kept as had; a large one with the listing's word for it, so the next save need not read it. */
  const landed = async (path: string, held: Held): Promise<void> => {
    const now = held.size > READ_TO_COMPARE ? await look(path).catch(() => undefined) : undefined;
    had.files.set(path, now?.mark !== undefined && now.size === held.size ? { ...held, mark: now.mark } : held);
  };
  return {
    entries: (onPage) => store.entries(onPage),
    read: (path, size, signal) => summed(store.read(path, size, signal), (held) => void had.files.set(path, held)),
    readMeta: (signal) => store.readMeta(signal),
    put: async (path, body) => {
      const mine: Held = { size: body.length, sum: sumOf(body) };
      try {
        // A file new to the run is made, never put over what is there.
        if (!had.files.has(path) && (await create(path, body))) return had.files.set(path, mine), ok(undefined);
        const theirs = await others(path);
        if (theirs !== undefined) {
          if (theirs === mine.size && (await sameBytes(store, path, mine, isGone)) === true) return had.files.set(path, mine), ok(undefined);
          await keepBeside(path, theirs);
        }
      } catch (error) {
        return refused(error);
      }
      const put = await store.put(path, body);
      if (put.ok) await landed(path, mine);
      return put;
    },
    ...(putStream === undefined ? {} : { putStream: async (path: string, size: number, chunks: AsyncIterable<Uint8Array>) => {
      let held: Held | undefined;
      let kept: Awaited<ReturnType<typeof keepBeside>> | undefined;
      try {
        const theirs = await others(path);
        if (theirs !== undefined) kept = await keepBeside(path, theirs);
      } catch (error) {
        for await (const _ of chunks);
        return refused(error);
      }
      const put = await putStream.call(store, path, size, summed(chunks, (all) => (held = all)));
      if (put.ok && held) {
        // The same bytes from both are one file, known only once they have all come.
        if (kept?.sum === held.sum) await store.remove(kept.at, "file");
        await landed(path, held);
      }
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
      const changed = new Set([...modes, ...links].map(([path]) => path));
      const save = async (): Promise<Result<void>> => {
        for (let tries = 0; tries < 2; tries++) {
          const on = (await store.readMeta()) ?? { modes: {}, links: {} };
          const next = { modes: withChanges(on.modes, modes), links: withChanges(on.links, links) };
          // Compare each record separately on a shared save.
          if (!store.updating && !entryChanges(on.modes, next.modes).length && !entryChanges(on.links, next.links).length) break;
          const wrote = await store.meta(next, changed);
          if (!wrote.ok) return wrote;
        }
        return ok(undefined);
      };
      try {
        if (changed.size) {
          const wrote = await (store.updating ? store.updating(save) : save());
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
