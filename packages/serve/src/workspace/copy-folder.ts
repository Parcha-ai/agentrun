// A run's folder copied whole into another run's, on the same disk or another: read as a stream and put in pieces
// (synced-folder.ts FolderStore), since the disk's file API has no copy of its own. The source is only read. Each file is
// put again until what the destination reads back has the bytes the source gave (their SHA-256), or the copy fails; links
// stay links, whatever they point at, and are never followed; empty folders and modes are kept. The copy says nothing
// of being finished: whoever calls it keeps that mark, written last (runner/earlier-folder.ts).
import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { chmod, lstat, open, readdir, readlink, rename, rm, rmdir, symlink } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import type { FolderMeta, Result } from "@parcha/agentrun-computer";
import { foldersOf } from "./local.js";
import type { FolderStore, StoredEntry } from "./synced-folder.js";

/** What the copy may do with the folder it reads. */
export type FolderSource = Pick<FolderStore, "entries" | "read" | "readMeta">;
export type FolderTarget = Pick<FolderStore, "entries" | "read" | "readMeta" | "putStream" | "mkdir" | "meta">;

/** What a copy took: files, their bytes, folders and links. */
export type FolderCopied = { readonly files: number; readonly bytes: number; readonly dirs: number; readonly links: number };

/** A copy that did not come to an end, in words with no path of the disk's. */
export class FolderNotCopied extends Error {
  override name = "FolderNotCopied";
}

export type CopyFolderOptions = {
  /** Whether a path (and all under it) stays behind. */
  readonly leave?: (path: string) => boolean;
  /** What the destination held before any copy began, a folder's path with a "/" after it: never written over. */
  readonly own?: ReadonlySet<string>;
  readonly signal?: AbortSignal;
  /** Told what the source lists, before the first file is read. */
  readonly listed?: (found: { readonly files: number; readonly bytes: number }) => void;
  /** The pause before a file's next try, by how many it had (a test's); undefined: none. */
  readonly pauseMs?: (tries: number) => number;
};

/** A file up to this many bytes is a small one: SMALL_AT_ONCE of them are copied at once, LARGE_AT_ONCE of the others, each
 *  of which holds at most one piece of SYNC_WINDOW_BYTES. */
const SMALL_BYTES = 1024 * 1024;
const SMALL_AT_ONCE = 32;
const LARGE_AT_ONCE = 4;
const TRIES = 4;

type Listed = { readonly files: ReadonlyMap<string, number>; readonly dirs: ReadonlySet<string>; readonly meta: FolderMeta };

/** The folder as its store has it: a file the listing has where the kept links name a link is that link. */
async function listed(store: Pick<FolderSource, "entries" | "readMeta">, leave: (path: string) => boolean, signal?: AbortSignal): Promise<Listed> {
  const files = new Map<string, number>();
  const dirs = new Set<string>();
  for await (const entry of store.entries()) {
    signal?.throwIfAborted();
    if (leave(entry.path)) continue;
    if (entry.type === "dir") dirs.add(entry.path);
    else files.set(entry.path, entry.size);
  }
  const kept = (await store.readMeta(signal)) ?? { modes: {}, links: {} };
  const links = Object.entries(kept.links).filter(([path]) => !leave(path) && !dirs.has(path));
  for (const [path] of links) files.delete(path);
  const modes = Object.entries(kept.modes).filter(([path]) => files.has(path) || dirs.has(path));
  return { files, dirs, meta: { modes: Object.fromEntries(modes), links: Object.fromEntries(links) } };
}

const sha256 = async (chunks: AsyncIterable<Uint8Array>): Promise<string> => {
  const hash = createHash("sha256");
  for await (const chunk of chunks) hash.update(chunk);
  return hash.digest("hex");
};

/** Runs `work` over `items`, `atOnce` at a time; the first failure stops the others before their next, and all have
 *  settled before it is thrown. */
async function each<T>(items: readonly T[], atOnce: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failed = false;
  const settled = await Promise.allSettled(Array.from({ length: Math.min(atOnce, items.length) }, async () => {
    while (!failed && next < items.length) {
      try {
        await work(items[next++]!);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  }));
  const first = settled.find((one): one is PromiseRejectedResult => one.status === "rejected");
  if (first) throw first.reason;
}

const did = (answer: Result<void>): void => {
  if (!answer.ok) throw new FolderNotCopied(answer.error.message);
};
const same = (a: ReadonlyMap<string, unknown>, b: ReadonlyMap<string, unknown>): boolean => a.size === b.size && [...a].every(([key, value]) => b.get(key) === value);
const text = (record: Readonly<Record<string, unknown>>): Map<string, unknown> => new Map(Object.entries(record));

/** Copies folder `from` into folder `to` (this module's header). Resolves only once every file reads back as it was read,
 *  the destination lists all of it, and the source still lists what it did when the copy began. */
export async function copyFolder(from: FolderSource, to: FolderTarget, { leave = () => false, own = new Set(), signal, listed: found, pauseMs = (tries) => 500 * 2 ** tries }: CopyFolderOptions = {}): Promise<FolderCopied> {
  const source = await listed(from, leave, signal);
  found?.({ files: source.files.size, bytes: [...source.files.values()].reduce((sum, size) => sum + size, 0) });
  const links = Object.keys(source.meta.links);
  for (const path of [...source.files.keys(), ...links]) {
    if (own.has(path) || own.has(`${path}/`)) throw new FolderNotCopied("a file of the earlier run has the name of one this run was started with");
  }
  for (const path of source.dirs) if (own.has(path)) throw new FolderNotCopied("a folder of the earlier run has the name of a file this run was started with");

  // A file's put makes the folders above it: only a folder with nothing in it is made on its own.
  const filled = new Set<string>();
  for (const path of [...source.files.keys(), ...source.dirs]) for (let at = path.lastIndexOf("/"); at > 0; at = path.lastIndexOf("/", at - 1)) filled.add(path.slice(0, at));
  let bytes = 0;
  const again = async (work: () => Promise<void>): Promise<void> => {
    for (let tries = 1; ; tries++) {
      signal?.throwIfAborted();
      try {
        return await work();
      } catch (error) {
        signal?.throwIfAborted();
        if (tries >= TRIES) throw error;
        await sleep(pauseMs(tries), undefined, signal ? { signal } : {}).catch(() => undefined);
      }
    }
  };
  const put = ([path, size]: readonly [string, number]): Promise<void> => again(async () => {
    const hash = createHash("sha256");
    async function* read(): AsyncGenerator<Uint8Array> {
      for await (const chunk of from.read(path, size, signal)) {
        hash.update(chunk);
        yield chunk;
      }
    }
    did(await to.putStream!(path, size, read()));
    if ((await sha256(to.read(path, size, signal))) !== hash.digest("hex")) throw new FolderNotCopied("a file did not read back as it was copied");
    bytes += size;
  });
  const files = [...source.files];
  await each([...source.dirs].filter((path) => !filled.has(path)), SMALL_AT_ONCE, (path) => again(async () => did(await to.mkdir(path))));
  await each(files.filter(([, size]) => size <= SMALL_BYTES), SMALL_AT_ONCE, put);
  await each(files.filter(([, size]) => size > SMALL_BYTES), LARGE_AT_ONCE, put);
  if (links.length || Object.keys(source.meta.modes).length) await again(async () => did(await to.meta(source.meta)));

  const [landed, still] = [await listed(to, leave, signal), await listed(from, leave, signal)];
  const there = files.every(([path, size]) => landed.files.get(path) === size) && [...source.dirs].every((path) => landed.dirs.has(path));
  const kept = [...text(source.meta.links)].every(([path, link]) => landed.meta.links[path] === link) && [...text(source.meta.modes)].every(([path, mode]) => landed.meta.modes[path] === mode);
  if (!there || !kept) throw new FolderNotCopied("not all of the earlier run's folder arrived");
  if (!same(source.files, still.files) || source.dirs.size !== still.dirs.size || !same(text(source.meta.links), text(still.meta.links)) || !same(text(source.meta.modes), text(still.meta.modes))) {
    throw new FolderNotCopied("the earlier run's folder changed while it was copied");
  }
  return { files: files.length, bytes, dirs: source.dirs.size, links: links.length };
}

const READ_BYTES = 256 * 1024;
/** The folder of entry `path` ("" for the root), and its name there. */
const parentOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const nameOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
const FILE_MODE = 0o644;
const DIR_MODE = 0o755;

/** A folder of this machine as a FolderStore: its modes and links are the folder's own. A link is read as the link it is
 *  and never followed: a file is opened with O_NOFOLLOW. What is neither a file, a folder nor a link is passed by. */
export function localFolderStore(root: string, under?: string): FolderSource & FolderTarget {
  // Each folder reached name by name from the root (and the root from `under`), and held while something in it is done.
  const folders = foldersOf(root, under === undefined ? {} : { under });
  /** `fn` given entry `path`, by a name that stays its folder's while it runs. */
  const at = <T>(path: string, fn: (entry: string) => Promise<T>, make = false): Promise<T> => folders.inFolder(parentOf(path), (dir) => fn(dir.at(nameOf(path))), make);
  async function* walk(dir: string): AsyncGenerator<{ path: string; type: "file" | "dir" | "link"; size: number; mode: number }> {
    const names = await folders.inFolder(dir, async ({ self, at: entry }) => {
      const found: (readonly [string, Stats])[] = [];
      for (const name of (await readdir(self)).sort()) found.push([name, await lstat(entry(name))]);
      return found;
    });
    for (const [name, at] of names) {
      const path = dir ? `${dir}/${name}` : name;
      const mode = at.mode & 0o777;
      if (at.isSymbolicLink()) yield { path, type: "link", size: 0, mode };
      else if (at.isFile()) yield { path, type: "file", size: at.size, mode };
      else if (at.isDirectory()) {
        yield { path, type: "dir", size: 0, mode };
        yield* walk(path);
      }
    }
  }
  /** The mode set on what was listed there, opened through no link. */
  const setMode = (path: string, mode: number): Promise<void> => at(path, async (entry) => {
    const file = await open(entry, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try { await file.chmod(mode); } finally { await file.close(); }
  });
  const wrote = async (work: () => Promise<unknown>): Promise<Result<void>> => {
    try {
      await work();
      return { ok: true, value: undefined };
    } catch (error) {
      return { ok: false, error: { code: "refused", message: `this machine's disk: ${(error as NodeJS.ErrnoException)?.code ?? "a write failed"}` } };
    }
  };
  return {
    async *entries(): AsyncGenerator<StoredEntry> {
      for await (const { path, type, size } of walk("")) if (type !== "link") yield { path, type, size };
    },
    async *read(path, size, signal) {
      const file = await at(path, (entry) => open(entry, constants.O_RDONLY | constants.O_NOFOLLOW));
      try {
        // Read a chunk at a time by hand: a signal that ends between two chunks is thrown here, where a stream's own error
        // could reach nobody.
        for (let at = 0; at < size;) {
          signal?.throwIfAborted();
          const { bytesRead, buffer } = await file.read(Buffer.allocUnsafe(Math.min(READ_BYTES, size - at)), 0, undefined, at);
          if (bytesRead === 0) return;
          at += bytesRead;
          yield buffer.subarray(0, bytesRead);
        }
      } finally {
        await file.close();
      }
    },
    async readMeta() {
      const modes: Record<string, number> = {};
      const links: Record<string, string> = {};
      for await (const { path, type, mode } of walk("")) {
        if (type === "link") links[path] = await at(path, (entry) => readlink(entry));
        else if (mode !== (type === "dir" ? DIR_MODE : FILE_MODE)) modes[path] = mode;
      }
      return { modes, links };
    },
    putStream: (path, size, chunks) => wrote(() => folders.inFolder(parentOf(path), async (dir) => {
      const part = dir.at(`.agentrun-copy-${randomUUID()}`);
      try {
        const file = await open(part, "wx", 0o600);
        try {
          let got = 0;
          for await (const chunk of chunks) {
            got += chunk.length;
            await file.writeFile(chunk);
          }
          if (got !== size) throw new Error("a file was not the size it was listed with");
          await file.chmod(FILE_MODE);
          await file.sync();
        } finally {
          await file.close();
        }
        await rename(part, dir.at(nameOf(path)));
      } catch (error) {
        await rm(part, { force: true });
        throw error;
      }
    }, true)),
    mkdir: (path) => wrote(() => folders.inFolder(path, async () => {}, true)),
    // The folders' modes last, the deepest first: one its owner may not write is no hindrance to what goes in it.
    meta: (meta) => wrote(async () => {
      for (const [path, target] of Object.entries(meta.links)) {
        await at(path, async (entry) => {
          await rm(entry, { force: true });
          await symlink(target, entry);
        }, true);
      }
      const dirs: string[] = [];
      for await (const { path, type, mode } of walk("")) {
        const want = meta.modes[path] ?? (type === "dir" ? DIR_MODE : FILE_MODE);
        if (type === "link" || mode === want) continue;
        if (type === "dir") dirs.push(path);
        else if (meta.modes[path] !== undefined) await setMode(path, want);
      }
      for (const path of dirs.reverse()) await setMode(path, meta.modes[path] ?? DIR_MODE);
    }),
  };
}

/** Folder `at`, which its owner may not read, made one that may be, through no link: held by an open that needs no right
 *  to it (Linux's O_PATH), its mode changed by that handle's own name. Elsewhere by its path. */
async function madeEnterable(at: string): Promise<void> {
  if (process.platform !== "linux") return chmod(at, 0o700);
  const O_PATH = 0o10000000;
  const held = await open(at, O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await chmod(`/proc/self/fd/${held.fd}`, 0o700); } finally { await held.close(); }
}

/** Empties `root` of what a copy that ended part way left in it, all but `own` (CopyFolderOptions.own) and the folders
 *  above it: links are removed, never followed. `under`: localFolderStore's. */
export async function clearLocalCopy(root: string, own: ReadonlySet<string>, under?: string): Promise<void> {
  const folders = foldersOf(root, under === undefined ? {} : { under });
  const clear = (dir: string): Promise<void> => folders.inFolder(dir, async ({ self, at: entry }) => {
    for (const name of await readdir(self)) {
      const path = dir ? `${dir}/${name}` : name;
      const at = entry(name);
      if ((await lstat(at)).isDirectory()) {
        // Held by its own handle: its mode is changed on what was opened, through no link.
        const folder = await open(at, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch(async (error: NodeJS.ErrnoException) => {
          if (error.code !== "EACCES") throw error;
          await madeEnterable(at);
          return open(at, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        });
        try {
          await folder.chmod(0o700);
          await clear(path);
          if (own.has(`${path}/`)) await folder.chmod(DIR_MODE);
          else await rmdir(at);
        } finally {
          await folder.close();
        }
      } else if (!own.has(path)) await rm(at, { force: true });
    }
  });
  await clear("");
}

/** Makes `meta`'s links and modes in the folder itself, by commands `run` runs there: for a computer that mounts it, since
 *  the disk's file API keeps neither and a mount never reads sync.json. `run`: the arguments of one command, answering
 *  whether it ended well. */
export async function makeMeta(meta: FolderMeta, run: (argv: string[]) => Promise<boolean>): Promise<void> {
  const make = async (pairs: readonly (readonly [string, string])[], each: string): Promise<void> => {
    for (let at = 0; at < pairs.length;) {
      const args: string[] = [];
      for (let bytes = 0; at < pairs.length && (args.length === 0 || bytes < ARGS_BYTES); at++) {
        args.push(...pairs[at]!);
        bytes += Buffer.byteLength(pairs[at]![0]) + Buffer.byteLength(pairs[at]![1]);
      }
      if (!(await run(["sh", "-c", `while [ $# -gt 0 ]; do ${each} || exit 1; shift 2; done`, "sh", ...args]))) throw new FolderNotCopied("its links and modes could not be made in the new folder");
    }
  };
  await make(Object.entries(meta.links).map(([path, target]) => [target, path] as const), 'mkdir -p -- "$(dirname -- "./$2")" && ln -sfn -- "$1" "./$2"');
  // The deepest first: a folder its owner may not enter hides nothing still to be changed.
  await make(Object.entries(meta.modes).reverse().map(([path, mode]) => [mode.toString(8), path] as const), 'chmod "$1" "./$2"');
}
/** The most bytes of paths one of makeMeta's commands is given, below any system's limit on a command's arguments. */
const ARGS_BYTES = 48 * 1024;
