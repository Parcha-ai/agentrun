// The files of a run's folder that a computer mounted, as the server hands them on: only bytes that were searched for
// the values put into that computer (folder-values.ts) and found to hold none.
//
// - A file is read whole into a copy of the server's own, summed, and looked up; every byte handed on, a part of the file
//   included, is that copy's. An answer reads one copy to its end, so it never joins two versions.
// - A sum not judged yet is searched at once while the values are held, up to ON_THE_SPOT_MAX; a longer file waits for the
//   search at the run's end. What was found counts for that list of values alone: one added since is a new search.
// - `fileEntry` judges the file too, so a HEAD follows the same rule. A name that holds a value is not listed.
// - A copy stays a while for the next parts of its file (COPY_KEPT_MS, ENDED_KEPT_MS once read to its end), one per size
//   and time the folder gives; no judgement rests on either.
// - Copies and searches are bounded, and shared out: one workspace's disk has half of each at the most, and one run a
//   quarter of the copies, so a page of many files keeps no other's from being read. A copy nobody is reading goes as soon
//   as its room is needed; an answer that comes back to its own reads the file again, and goes on where the sum is equal.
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
/** One made and not read yet: its reader comes at once, or only asked whether it is there. */
const ASKED_KEPT_MS = 1_000;
const COPIES_MAX = 64;
/** Below the least temp space a server of ours may have (1 GiB). */
const COPIES_MAX_BYTES = 768 * 1024 * 1024;
const COPY_CHUNK = 4 * 1024 * 1024;
const SEARCHES_MAX = 2;
const JUDGED_KEPT_MS = 60_000;

const retry = (words: string, reason: string) => new ApiError("unavailable", words, { retry_after_ms: 5000, details: { reason } }, { "retry-after": "5" });
const checking = () => retry("This file is being checked.", "being_checked");
const busy = () => retry("The server is reading too many files now; try again.", "busy");
const holdsKey = () => new ApiError("system_file_forbidden", "This file holds a key, so it isn't shown.", { details: { reason: "holds_key" } });
const tooLarge = () => new ApiError("system_file_forbidden", "This file is too large to be checked, so it isn't shown.", { details: { reason: "too_large" } });
const changed = () => new WorkspaceError("UNAVAILABLE", "a file changed while it was read");
const unchecked = () => new ApiError("system_file_forbidden", "This run's files could not be checked, so they aren't shown.", { details: { reason: "unchecked" } });

/** What a folder is judged by now: the values while they are held, else the end's list alone; "shut" when neither can say.
 *  `earlier`: the list of an earlier turn whose values are gone, so that only what it has clean is handed on. */
export type JudgedBy = { readonly mac: string; readonly values?: readonly string[]; readonly earlier?: string } | "shut";

type Finds = ReturnType<typeof heldFinds>;
type Judged = { readonly finds?: Finds; readonly clean: Set<string>; readonly found: Set<string>; drop: NodeJS.Timeout };
/** Whose share a copy or a search is counted on: the run's folder, and the disk it is on. */
type Whose = { readonly folder: string; readonly disk: string };
type Copy = { readonly key: string; readonly of: Whose; readonly stamp: string; readonly sum: string; readonly size: number; readonly data: Buffer | FileHandle; reading: number; used: number; begun: boolean; ended: boolean; gone: boolean; drop: NodeJS.Timeout };

export type FileChecks = ReturnType<typeof fileChecks>;
export function fileChecks({ spotMax = ON_THE_SPOT_MAX, waitMs = WAIT_MS, copiesMax = COPIES_MAX, bytesMax = COPIES_MAX_BYTES, keptMs = COPY_KEPT_MS }: { readonly spotMax?: number; readonly waitMs?: number; readonly copiesMax?: number; readonly bytesMax?: number; readonly keptMs?: number } = {}) {
  const newest = new Map<string, Copy>();
  const copies = new Set<Copy>();
  const making = new Map<string, Promise<Copy>>();
  /** What the copies there, and those being made, take. */
  const taken = new Set<{ readonly of: Whose; size: number }>();
  /** Those waiting for room, told as any is made. */
  const wakes = new Set<() => void>();
  const wake = (): void => {
    for (const one of [...wakes]) one();
  };

  const drop = (copy: Copy): void => {
    if (copy.gone) return;
    copy.gone = true;
    copies.delete(copy);
    if (newest.get(copy.key) === copy) newest.delete(copy.key);
    clearTimeout(copy.drop);
    taken.delete(copy);
    if (!Buffer.isBuffer(copy.data)) void copy.data.close().catch(() => undefined);
    wake();
  };
  const keep = (copy: Copy): void => {
    if (copy.gone) return;
    clearTimeout(copy.drop);
    copy.used = performance.now();
    copy.drop = setTimeout(() => (copy.reading > 0 ? keep(copy) : drop(copy)), copy.ended ? Math.min(keptMs, ENDED_KEPT_MS) : keptMs).unref();
  };
  /** Whether a copy may go for another: read by nobody now, and read to its end, only asked about, or left for a while. */
  const spare = (copy: Copy): boolean => copy.reading === 0 && (copy.ended || performance.now() - copy.used > (copy.begun ? ENDED_KEPT_MS : ASKED_KEPT_MS));
  /** Room for `size` more bytes of `of`, in its shares and in all, spare copies let go for it; undefined for none now. */
  const roomNow = (of: Whose, size: number): { of: Whose; size: number } | undefined => {
    const over = (mine: (one: { readonly of: Whose }) => boolean, most: number, mostBytes: number): boolean => {
      for (;;) {
        const there = [...taken].filter(mine);
        if (there.length < most && there.reduce((sum, one) => sum + one.size, size) <= mostBytes) return false;
        const gone = [...copies].filter((copy) => mine(copy) && spare(copy)).sort((a, b) => Number(b.ended) - Number(a.ended) || a.used - b.used)[0];
        if (!gone) return true;
        drop(gone);
      }
    };
    if (over((one) => one.of.folder === of.folder, copiesMax / 4, bytesMax) || over((one) => one.of.disk === of.disk, copiesMax / 2, bytesMax / 2) || over(() => true, copiesMax, bytesMax)) return undefined;
    const mine = { of, size };
    taken.add(mine);
    return mine;
  };
  /** roomNow, waited for half an ask's time at the most. */
  const room = async (of: Whose, size: number): Promise<{ of: Whose; size: number }> => {
    const until = performance.now() + waitMs / 2;
    for (;;) {
      const mine = roomNow(of, size);
      if (mine) return mine;
      const left = until - performance.now();
      if (left <= 0) throw busy();
      await new Promise<void>((resolve) => {
        const on = (): void => {
          clearTimeout(timer);
          wakes.delete(on);
          resolve();
        };
        // A copy left half read is spare after a while, which nothing tells.
        const timer = setTimeout(on, Math.min(left, 1_000));
        wakes.add(on);
      });
    }
  };

  const copyOf = async (workspace: Workspace, of: Whose, key: string, path: string, entry: Entry): Promise<Copy> => {
    const stamp = `${entry.size}:${entry.mtimeMs}`;
    const there = newest.get(key);
    if (there?.stamp === stamp) {
      if (there.ended) there.begun = false;
      there.ended = false;
      keep(there);
      return there;
    }
    const mine = await room(of, entry.size);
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
      const copy: Copy = { key, of, stamp, sum: hash.digest("hex"), size, data: file ?? Buffer.concat(chunks), reading: 0, used: 0, begun: false, ended: false, gone: false, drop: setTimeout(() => undefined, 0) };
      newest.set(key, copy);
      copies.add(copy);
      taken.delete(mine);
      taken.add(copy);
      keep(copy);
      return copy;
    } catch (error) {
      taken.delete(mine);
      wake();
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

  /** One reader of `copy` less: with none left it may be another's room. */
  const letGo = (copy: Copy): void => {
    copy.reading -= 1;
    if (copy.reading === 0) wake();
  };
  const searches = new Map<string, Promise<void>>();
  /** The folders searched now, and the searches that wait: next is one of a disk with room, its folder's turn longest ago. */
  const searching: Whose[] = [];
  const waiting: { readonly of: Whose; readonly go: () => void }[] = [];
  const turns = new Map<string, number>();
  let turn = 0;
  const nextSearch = (): void => {
    while (searching.length < SEARCHES_MAX) {
      const ready = waiting.filter(({ of }) => searching.filter((one) => one.disk === of.disk).length < SEARCHES_MAX / 2);
      if (ready.length === 0) break;
      const next = ready.reduce((least, one) => ((turns.get(one.of.folder) ?? 0) < (turns.get(least.of.folder) ?? 0) ? one : least));
      waiting.splice(waiting.indexOf(next), 1);
      turns.set(next.of.folder, ++turn);
      searching.push(next.of);
      next.go();
    }
    if (waiting.length === 0) turns.clear();
  };
  /** `copy` searched for the values of `mac`, SEARCHES_MAX at once and the rest in turn; a check not made judges nothing. */
  const search = (copy: Copy, mac: string, judged: Judged, finds: Finds): Promise<void> => {
    const key = `${mac}:${copy.sum}`;
    let run = searches.get(key);
    if (!run) {
      copy.reading += 1;
      run = (async () => {
        await new Promise<void>((go) => {
          waiting.push({ of: copy.of, go });
          nextSearch();
        });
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
          searching.splice(searching.indexOf(copy.of), 1);
          nextSearch();
        }
      })().finally(() => {
        letGo(copy);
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
  return (workspace: Workspace, whose: Whose, judgedNow: () => Promise<JudgedBy>, listOf: (mac: string) => Promise<CleanList>): Pick<Workspace, "read" | "list" | "listDeep" | "stat" | "fileEntry" | "grep" | "unshown"> => {
    /** The copy each file is read from until its end. */
    const pinned = new Map<string, Copy>();
    /** The files a listing left out for their names, dot-names aside, which none lists. */
    const unshown = new Set<string>();
    const left = (path: string, entry: Entry): false => {
      if (entry.kind === "file" && !path.split("/").some((part) => part.startsWith("."))) unshown.add(nameSum(path));
      return false;
    };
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
      const key = `${whose.folder}\0${path}`;
      let made = making.get(key);
      if (!made) {
        made = copyOf(workspace, whose, key, path, entry).finally(() => making.delete(key));
        making.set(key, made);
      }
      return made;
    };
    /** The copy of file `path`, once its bytes are judged clean of the values held now: `from`, or one as `from` says the
     *  file is. Counted as read: the caller lets it go. */
    const judgedCopy = async (path: string, from: Copy | Entry): Promise<Copy> => {
      // No share has room for it, today or later.
      if (from.size > bytesMax / 2) throw tooLarge();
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
      } catch (error) {
        letGo(copy);
        throw error;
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
        const was = "sum" in from && from.gone ? from : undefined;
        if (was) {
          // Its copy went for another's room: made again, and gone on with only as the same bytes.
          from = await shownEntry(path);
          if (from?.kind !== "file" || from.unreadable) throw changed();
        }
        const copy = await judgedCopy(path, from);
        if (was && copy.sum !== was.sum) {
          letGo(copy);
          pinned.set(path, was);
          throw changed();
        }
        const offset = range.offset ?? 0;
        const length = range.length ?? copy.size;
        copy.begun = true;
        try {
          if (length > READ_MAX) throw new WorkspaceError("TOO_LARGE", `one read answers at most ${READ_MAX} bytes`, { path });
          return await read(copy, offset, length);
        } finally {
          letGo(copy);
          if (offset + length >= copy.size) {
            copy.ended = true;
            pinned.delete(path);
            keep(copy);
            wake();
          }
        }
      },
      fileEntry: async (path) => {
        const entry = await shownEntry(path);
        if (entry?.kind !== "file" || entry.unreadable) return entry;
        const copy = await judgedCopy(path, entry);
        letGo(copy);
        return { ...entry, size: copy.size };
      },
      list: async (dir) => {
        const shown = await nameShown();
        const base = dir === "" || dir === "." ? "" : `${dir}/`;
        return (await workspace.list(dir)).filter((entry) => shown(base + entry.name) || left(base + entry.name, entry));
      },
      ...(listDeep === undefined ? {} : {
        listDeep: async function* (dir: string, options?: { readonly after?: string }) {
          const shown = await nameShown();
          const base = dir === "" ? "" : `${dir}/`;
          for await (const page of listDeep.call(workspace, dir, options)) yield page.filter((entry) => shown(base + entry.name) || left(base + entry.name, entry));
        },
      }),
      unshown: () => unshown.size,
      stat: async (path) => (path === "" || (await nameShown())(path) ? workspace.stat(path) : undefined),
      grep: async () => {
        throw new WorkspaceError("REFUSED", "a run's checked files are read, not searched, by the server");
      },
    };
  };
}
