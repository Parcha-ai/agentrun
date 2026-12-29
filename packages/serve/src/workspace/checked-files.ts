// The files of a run's folder that a computer mounted, as the server hands them on: only bytes that were searched for
// the values put into that computer (folder-values.ts) and found to hold none.
//
// - A file is read whole into a copy of the server's own, summed, and looked up; every byte handed on, a part of the file
//   included, is that copy's. An answer reads one copy to its end, so it never joins two versions.
// - A sum not judged yet is searched at once while the values are held, up to ON_THE_SPOT_MAX; a longer file waits for the
//   search at the run's end. What was found counts for that list of values alone: one added since is a new search.
// - `fileEntry` judges the file too, so a HEAD follows the same rule. A name that holds a value is not listed.
// - A copy stays a while for the next parts of its file (COPY_KEPT_MS, ENDED_KEPT_MS once read to its end), one per size
//   and time the folder gives; no judgement rests on either. Copies are bounded in number and in bytes.
// - Fail closed: values lost or unreadable, a check not made, or no room are each a refusal in words with no path or value.
import { createHash, randomUUID } from "node:crypto";
import { type FileHandle, open, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError } from "../errors.js";
import { heldRedactorOf } from "../runner/redact.js";
import { APART_BYTES } from "./checks-apart.js";
import { type CleanList, nameSum } from "./folder-values.js";
import { heldFinds, pieceSearch } from "./held-files.js";
import { type Entry, READ_MAX, type Workspace, WorkspaceError } from "./workspace.js";

/** The longest file searched when it is asked for. */
export const ON_THE_SPOT_MAX = 25 * 1024 * 1024;
/** How long an ask waits for its file's copy and search, which go on after it. */
const WAIT_MS = 10_000;
const COPY_KEPT_MS = 120_000;
const ENDED_KEPT_MS = 30_000;
const COPIES_MAX = 64;
const COPIES_MAX_BYTES = 512 * 1024 * 1024;
const COPY_CHUNK = 4 * 1024 * 1024;
const SEARCHES_MAX = 2;
const JUDGED_KEPT_MS = 60_000;

const retry = (words: string, reason: string) => new ApiError("unavailable", words, { retry_after_ms: 5000, details: { reason } }, { "retry-after": "5" });
const checking = () => retry("This file is being checked.", "being_checked");
const busy = () => retry("The server is reading too many files now; try again.", "busy");
const holdsKey = () => new ApiError("system_file_forbidden", "This file holds a key, so it isn't shown.", { details: { reason: "holds_key" } });
const unchecked = () => new ApiError("system_file_forbidden", "This run's files could not be checked, so they aren't shown.", { details: { reason: "unchecked" } });

/** What a folder is judged by now: the values while they are held, else the end's list alone; "shut" when neither can say.
 *  `earlier`: the list of an earlier turn whose values are gone, so that only what it has clean is handed on. */
export type JudgedBy = { readonly mac: string; readonly values?: readonly string[]; readonly earlier?: string } | "shut";

type Finds = ReturnType<typeof heldFinds>;
type Judged = { readonly finds?: Finds; readonly clean: Set<string>; readonly found: Set<string>; drop: NodeJS.Timeout };
type Copy = { readonly key: string; readonly stamp: string; readonly sum: string; readonly size: number; readonly data: Buffer | FileHandle; reading: number; used: number; ended: boolean; gone: boolean; drop: NodeJS.Timeout };

export type FileChecks = ReturnType<typeof fileChecks>;
export function fileChecks({ spotMax = ON_THE_SPOT_MAX, waitMs = WAIT_MS, copiesMax = COPIES_MAX, bytesMax = COPIES_MAX_BYTES, keptMs = COPY_KEPT_MS }: { readonly spotMax?: number; readonly waitMs?: number; readonly copiesMax?: number; readonly bytesMax?: number; readonly keptMs?: number } = {}) {
  const newest = new Map<string, Copy>();
  const copies = new Set<Copy>();
  const making = new Map<string, Promise<Copy>>();
  let count = 0;
  let bytes = 0;

  const drop = (copy: Copy): void => {
    if (copy.gone) return;
    copy.gone = true;
    copies.delete(copy);
    if (newest.get(copy.key) === copy) newest.delete(copy.key);
    clearTimeout(copy.drop);
    count -= 1;
    bytes -= copy.size;
    if (!Buffer.isBuffer(copy.data)) void copy.data.close().catch(() => undefined);
  };
  const keep = (copy: Copy): void => {
    if (copy.gone) return;
    clearTimeout(copy.drop);
    copy.used = performance.now();
    copy.drop = setTimeout(() => (copy.reading > 0 ? keep(copy) : drop(copy)), copy.ended ? Math.min(keptMs, ENDED_KEPT_MS) : keptMs).unref();
  };
  /** Room for `size` more bytes, made of the copies read to their end first, then of those unused for a while. */
  const room = (size: number): void => {
    const now = performance.now();
    const idle = [...copies].filter((copy) => copy.reading === 0 && (copy.ended || now - copy.used > ENDED_KEPT_MS)).sort((a, b) => Number(b.ended) - Number(a.ended) || a.used - b.used);
    while (count + 1 > copiesMax || bytes + size > bytesMax) {
      const gone = idle.shift();
      if (!gone) throw busy();
      drop(gone);
    }
    count += 1;
    bytes += size;
  };

  const copyOf = async (workspace: Workspace, key: string, path: string, entry: Entry): Promise<Copy> => {
    const stamp = `${entry.size}:${entry.mtimeMs}`;
    const there = newest.get(key);
    if (there?.stamp === stamp) {
      there.ended = false;
      keep(there);
      return there;
    }
    room(entry.size);
    let file: FileHandle | undefined;
    try {
      const hash = createHash("sha256");
      const chunks: Buffer[] = [];
      if (entry.size > APART_BYTES) {
        const at = join(tmpdir(), `agentrun-file-${randomUUID()}`);
        file = await open(at, "wx+", 0o600);
        // No name is left: the bytes go with the handle, a crash included.
        await unlink(at);
      }
      let size = 0;
      while (size < entry.size) {
        const chunk = Buffer.from(await workspace.read(path, { offset: size, length: Math.min(COPY_CHUNK, entry.size - size) }));
        if (chunk.length === 0) break;
        hash.update(chunk);
        if (file) await file.writeFile(chunk);
        else chunks.push(chunk);
        size += chunk.length;
      }
      // Cut short while it was read: its size is what the copy has.
      bytes += size - entry.size;
      const copy: Copy = { key, stamp, sum: hash.digest("hex"), size, data: file ?? Buffer.concat(chunks), reading: 0, used: 0, ended: false, gone: false, drop: setTimeout(() => undefined, 0) };
      newest.set(key, copy);
      copies.add(copy);
      keep(copy);
      return copy;
    } catch (error) {
      count -= 1;
      bytes -= entry.size;
      await file?.close().catch(() => undefined);
      if ((error as NodeJS.ErrnoException | null)?.code === "ENOSPC") throw busy();
      throw error;
    }
  };
  const read = async (copy: Copy, offset: number, length: number): Promise<Uint8Array> => {
    const size = Math.max(0, Math.min(length, copy.size - offset));
    if (Buffer.isBuffer(copy.data)) return copy.data.subarray(offset, offset + size);
    const into = Buffer.allocUnsafe(size);
    let got = 0;
    while (got < size) {
      const { bytesRead } = await copy.data.read(into, got, size - got, offset + got);
      if (bytesRead === 0) throw new WorkspaceError("UNAVAILABLE", "the server's copy of a file ended early");
      got += bytesRead;
    }
    return into;
  };

  const judgements = new Map<string, Judged>();
  const judgedBy = (mac: string, values: readonly string[] | undefined): Judged => {
    let one = judgements.get(mac);
    if (!one || (one.finds === undefined) !== (values === undefined)) {
      clearTimeout(one?.drop);
      one = { ...(values === undefined ? {} : { finds: heldFinds(heldRedactorOf([...values], [])) }), clean: one?.clean ?? new Set(), found: one?.found ?? new Set(), drop: setTimeout(() => undefined, 0) };
      judgements.set(mac, one);
    }
    clearTimeout(one.drop);
    const now = one;
    one.drop = setTimeout(() => judgements.get(mac) === now && judgements.delete(mac), JUDGED_KEPT_MS).unref();
    return one;
  };

  const searches = new Map<string, Promise<void>>();
  let searching = 0;
  const waiting: (() => void)[] = [];
  /** `copy` searched for the values of `mac`, SEARCHES_MAX at once and the rest in turn; a check not made judges nothing. */
  const search = (copy: Copy, mac: string, judged: Judged, finds: Finds): Promise<void> => {
    const key = `${mac}:${copy.sum}`;
    let run = searches.get(key);
    if (!run) {
      copy.reading += 1;
      run = (async () => {
        if (searching >= SEARCHES_MAX) await new Promise<void>((resolve) => waiting.push(resolve));
        else searching += 1;
        try {
          let holds: boolean | string;
          if (Buffer.isBuffer(copy.data)) holds = await finds.whole(copy.data);
          else {
            const pieces = pieceSearch(finds);
            for (let at = 0; at < copy.size; at += COPY_CHUNK) await pieces.push(await read(copy, at, COPY_CHUNK));
            holds = await pieces.end();
          }
          if (typeof holds === "boolean") (holds ? judged.found : judged.clean).add(copy.sum);
        } finally {
          const next = waiting.shift();
          if (next) next();
          else searching -= 1;
        }
      })().finally(() => {
        copy.reading -= 1;
        searches.delete(key);
      });
      searches.set(key, run);
    }
    return run;
  };

  const within = async <T>(work: Promise<T>): Promise<T> => {
    let timer: NodeJS.Timeout | undefined;
    work.catch(() => undefined);
    try {
      return await Promise.race([work, new Promise<never>((_, reject) => void (timer = setTimeout(() => reject(checking()), waitMs)))]);
    } finally {
      clearTimeout(timer);
    }
  };

  /** `workspace`, the folder `folder` names on this server's disks, with only judged bytes and names handed on. */
  return (workspace: Workspace, folder: string, judgedNow: () => Promise<JudgedBy>, listOf: (mac: string) => Promise<CleanList>): Pick<Workspace, "read" | "list" | "listDeep" | "stat" | "fileEntry" | "grep"> => {
    /** The copy each file is read from until its end. */
    const pinned = new Map<string, Copy>();
    const lists = new Map<string, { until: number; read: Promise<CleanList> }>();
    const listed = (mac: string): Promise<CleanList> => {
      let list = lists.get(mac);
      if (list === undefined || list.until < performance.now()) {
        lists.set(mac, (list = { until: performance.now() + keptMs, read: listOf(mac) }));
        list.read.catch(() => lists.delete(mac));
      }
      return list.read;
    };
    const now = async () => {
      const by = await judgedNow();
      if (by === "shut") throw unchecked();
      return { mac: by.mac, judged: judgedBy(by.mac, by.values), earlier: by.earlier === undefined ? undefined : await listed(by.earlier) };
    };
    const nameShown = async (): Promise<(path: string) => boolean> => {
      const { mac, judged: { finds }, earlier } = await now();
      if (finds) return (path) => !finds.path(path) && earlier?.names.has(nameSum(path)) !== false;
      const { names } = await listed(mac);
      return (path) => names.has(nameSum(path));
    };
    const entryOf = async (path: string): Promise<Entry | undefined> => {
      if (workspace.fileEntry) return workspace.fileEntry(path);
      const cut = path.lastIndexOf("/");
      return (await workspace.list(cut < 0 ? "" : path.slice(0, cut))).find(({ name }) => name === path.slice(cut + 1));
    };

    const copyFor = (path: string, entry: Entry): Promise<Copy> => {
      const key = `${folder}\0${path}`;
      let made = making.get(key);
      if (!made) {
        made = copyOf(workspace, key, path, entry).finally(() => making.delete(key));
        making.set(key, made);
      }
      return made;
    };
    /** The copy of file `path`, once its bytes are judged clean of the values held now: `from`, or one as `entry` is. */
    const judgedCopy = async (path: string, from: Copy | Entry): Promise<Copy> => {
      const { mac, judged, earlier } = await now();
      const clean = await listed(mac);
      // Nothing can judge it yet, so it is not read for nothing.
      if (from.size > spotMax && clean.sums.size === 0 && clean.found.size === 0) throw checking();
      const copy = "sum" in from ? from : await within(copyFor(path, from));
      if (copy.gone) throw new WorkspaceError("UNAVAILABLE", "the server's copy of a file was let go while it was read");
      copy.reading += 1;
      try {
        const judge = (): boolean => {
          if (judged.found.has(copy.sum) || clean.found.has(copy.sum) || earlier?.found.has(copy.sum)) throw holdsKey();
          if (earlier?.sums.has(copy.sum) === false) throw unchecked();
          return judged.clean.has(copy.sum) || clean.sums.has(copy.sum);
        };
        if (!judge()) {
          // Its values are gone, so no search of it comes.
          if (!judged.finds) throw unchecked();
          if (copy.size > spotMax) throw checking();
          await within(search(copy, mac, judged, judged.finds));
          if (!judge()) throw checking();
        }
        // A value put into the computer meanwhile: this answer does not cover it.
        const after = await judgedNow();
        if (after === "shut" || after.mac !== mac) throw checking();
        keep(copy);
        pinned.set(path, copy);
        return copy;
      } finally {
        copy.reading -= 1;
      }
    };
    const shownEntry = async (path: string): Promise<Entry | undefined> => ((await nameShown())(path) ? entryOf(path) : undefined);
    const { listDeep } = workspace;
    return {
      read: async (path, range = {}) => {
        let from: Copy | Entry | undefined = pinned.get(path);
        if (from === undefined) {
          from = await shownEntry(path);
          if (from === undefined) throw new WorkspaceError("NOT_FOUND", "no such file", { path });
          if (from.kind !== "file" || from.unreadable) throw new WorkspaceError("REFUSED", "not a file the server reads", { path });
        }
        const copy = await judgedCopy(path, from);
        const offset = range.offset ?? 0;
        const length = range.length ?? copy.size;
        if (length > READ_MAX) throw new WorkspaceError("TOO_LARGE", `one read answers at most ${READ_MAX} bytes`, { path });
        copy.reading += 1;
        try {
          return await read(copy, offset, length);
        } finally {
          copy.reading -= 1;
          if (offset + length >= copy.size) {
            copy.ended = true;
            pinned.delete(path);
            keep(copy);
          }
        }
      },
      fileEntry: async (path) => {
        const entry = await shownEntry(path);
        if (entry?.kind !== "file" || entry.unreadable) return entry;
        return { ...entry, size: (await judgedCopy(path, entry)).size };
      },
      list: async (dir) => {
        const shown = await nameShown();
        const base = dir === "" || dir === "." ? "" : `${dir}/`;
        return (await workspace.list(dir)).filter(({ name }) => shown(base + name));
      },
      ...(listDeep === undefined ? {} : {
        listDeep: async function* (dir: string, options?: { readonly after?: string }) {
          const shown = await nameShown();
          const base = dir === "" ? "" : `${dir}/`;
          for await (const page of listDeep.call(workspace, dir, options)) yield page.filter(({ name }) => shown(base + name));
        },
      }),
      stat: async (path) => (path === "" || (await nameShown())(path) ? workspace.stat(path) : undefined),
      grep: async () => {
        throw new WorkspaceError("REFUSED", "a run's checked files are read, not searched, by the server");
      },
    };
  };
}
