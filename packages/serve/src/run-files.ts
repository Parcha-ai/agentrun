// A run's files, and an agent home's, as the API shows them (GET /v2/runs/{id}/files[/path] and
// /v2/agents/{id}/home/files[/path]), read through their Workspace only: the list is the Workspace's listing walked down, the bytes its ranged reads. A link is never listed or followed
// (the Workspace follows none), a dot-name is left out, and a file this server cannot read is flagged in the list and
// answered 403 when asked for.
import type { IncomingMessage, ServerResponse } from "node:http";
import { ApiError } from "./errors.js";
import { attachment, DOWNLOAD_TYPE, INLINE_TYPES, typeOf } from "./file-types.js";
import { type Entry, isWorkspaceError, type Workspace } from "./workspace/index.js";

export const PACK_VIEW = "This turn is running. Files show the last folder pack.";

/** The most files returned in a run, home or workspace disk listing. */
export const FILE_LIST_CAP = 2_000;
/** How many folders deep the list goes: a folder below it is not entered, and the list says it is not whole. */
export const WALK_DEPTH = 16;
/** How much one read of a file being sent takes. */
const SEND_CHUNK = 4 * 1024 * 1024;
/** The CSP a served HTML file runs under: an opaque origin, no scripts, no network. */
export const FILE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox; form-action 'none'";

/** The largest file a cut read (`?cut=run`) answers, in bytes: 256 KiB. Its cut (redactSecrets over the whole text) runs
 *  in the server's one cut worker (cut-pool.ts), one cut at a time, under the read's deadline (CUT_MS, 5 s). At this size
 *  each shape's adversarial input (its prefix repeated with no end, in secrets-linear.test.mjs) takes under 100 ms here,
 *  and prose with 100 held values at most 162 ms, well inside it, so reads queued behind one wait little. A bigger file
 *  is 413. */
export const RUN_FILE_CUT_MAX = 256 * 1024;

/** The cut read, census and team reader check the bytes of model downloads just as they do for
 *  unknown extensions. Only UTF-8 text without a NUL passes that check. */
export const cutsAsText = (type: string | undefined): boolean =>
  type === undefined || type === DOWNLOAD_TYPE || type.startsWith("text/") || type === "application/json" || type === "application/x-ndjson";

export type FileView = { path: string; size_bytes: number; modified_at: string; content_type: string | null; unreadable?: true };

const packageFolder = (name: string): boolean => name === "node_modules" || name === "site-packages";

/** Keep the caller's order within each group, including when it sorted the extra file into the first page. */
export function fileListOf<T extends { path: string }>(files: readonly T[], deep: boolean) {
  const ordinary: T[] = [];
  const packages: T[] = [];
  for (const file of files) {
    const folders = file.path.split("/").slice(0, -1);
    (folders.some(packageFolder) ? packages : ordinary).push(file);
  }
  return { files: ordinary.concat(packages).slice(0, FILE_LIST_CAP), complete: true as const, truncated: deep || files.length > FILE_LIST_CAP };
}

/** File `path` as the API lists it, from its Workspace listing entry. */
export const viewOf = (path: string, entry: Entry): FileView => ({
  path, size_bytes: entry.size, modified_at: new Date(entry.mtimeMs).toISOString(), content_type: typeOf(path) ?? null, ...(entry.unreadable ? { unreadable: true as const } : {}),
});

/** A folder the list skips, saying nothing: not there, a link on the way, or one this server may not enter. A backend
 *  that cannot answer (UNAVAILABLE, TIMEOUT) fails the list. */
const skipped = (error: unknown): boolean => isWorkspaceError(error) && (error.code === "NOT_FOUND" || error.code === "ESCAPE" || error.code === "REFUSED");

/** A queue that gives back its least item first, by `before`: a binary heap. */
function walkOrder<T>(before: (a: T, b: T) => boolean): { push: (item: T) => void; pop: () => T | undefined } {
  const heap: T[] = [];
  const swap = (i: number, j: number) => { [heap[i], heap[j]] = [heap[j]!, heap[i]!]; };
  return {
    push(item) {
      heap.push(item);
      for (let i = heap.length - 1; i > 0 && before(heap[i]!, heap[(i - 1) >> 1]!); i = (i - 1) >> 1) swap(i, (i - 1) >> 1);
    },
    pop() {
      const top = heap[0];
      const last = heap.pop();
      if (heap.length === 0 || last === undefined) return top;
      heap[0] = last;
      for (let i = 0; ;) {
        const [l, r] = [2 * i + 1, 2 * i + 2];
        let least = i;
        if (l < heap.length && before(heap[l]!, heap[least]!)) least = l;
        if (r < heap.length && before(heap[r]!, heap[least]!)) least = r;
        if (least === i) return top;
        swap(i, least);
        i = least;
      }
    },
  };
}

/** How many folder listings the walk (listFiles) has asked of its Workspace at once: on a remote box each is a round
 *  trip, so a tree of many folders is listed several at a time, not one after another. One is the folder the walk is
 *  at, asked the moment it gets there; the rest are asked ahead of it. */
export const LIST_AHEAD = 8;
/** How many folders' listings the walk holds, asked or answered, before it has reached them: past it, it asks for no
 *  more until it reads one, so a walk the cap stops has asked for few it never reads. */
const HELD_AHEAD = 2 * LIST_AHEAD;
/** How many listings every walk in this process has asked ahead at once, together, each held from when it is asked to
 *  when it answers: past it, a walk asks for the folder it is at alone, one at a time, so many lists at once make no
 *  more calls ahead on a box than this. */
export const SHARED_AHEAD = 4 * LIST_AHEAD;
let sharedAhead = 0;

/** listFiles' answer; `pages`, the listing requests it took: the pages of flat and shallow listings, or the folders
 *  listed. */
export type Listing = { files: FileView[]; deep: boolean; owned: string[]; pages: number };

/** Paths in UTF-8 byte order, a disk's key order. */
const byBytes = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));
/** Appended to a folder's path ("/" included), the start-after of a listing that passes it by: past every path in it
 *  but one whose name starts with this character and goes on, which the list still reads through. Every path after the
 *  folder sorts after it too, so none is lost. */
const PAST = "\u{10FFFF}";

/** The fewest pages holding nothing the list takes that a flat listing reads through, on a disk that can't start past
 *  them, before the folders are listed instead: past it, what that would cost is counted. */
const READ_THROUGH = 2;

/** What passes path `path` by, as the walk passes it: `folder` the folder left out, "<path>/" (unset when the path itself
 *  is), `owned` its name at the root that the host owns, `deep` a folder past WALK_DEPTH. Undefined when it is listed. */
function passedBy(path: string, kind: Entry["kind"], isOwned: (name: string) => boolean, deferPackages: boolean): { folder?: string; deferred?: string; owned?: string; deep?: true } | undefined {
  const parts = path.split("/");
  if (parts.includes("")) return {};
  // How many of its parts are folders: all of a folder's, all but the last of a file's.
  const folders = kind === "dir" ? parts.length : parts.length - 1;
  // What the walk meets first on the way to it, part by part: a dot-name it leaves out, a name at the root the host
  // owns, or a folder past WALK_DEPTH it does not enter (part WALK_DEPTH, counting from 0).
  const dot = parts.findIndex((part) => part.startsWith("."));
  const tooDeep = folders > WALK_DEPTH ? WALK_DEPTH : -1;
  const at = (i: number) => (i < folders ? { folder: `${parts.slice(0, i + 1).join("/")}/` } : {});
  if (dot === 0) return at(0);
  if (isOwned(parts[0]!)) return { ...at(0), owned: parts[0]! };
  if (deferPackages) {
    const i = parts.findIndex(packageFolder);
    if (i >= 0 && i < folders && i < WALK_DEPTH && (dot === -1 || i < dot)) {
      const deferred = parts.slice(0, i + 1).join("/");
      return { folder: `${deferred}/`, deferred };
    }
  }
  if (dot !== -1 && (tooDeep === -1 || dot <= tooDeep)) return at(dot);
  return tooDeep === -1 ? undefined : { ...at(tooDeep), deep: true };
}

/** What a flat listing of a folder gave: `head`, its entries in key order, each named by its path from the root; with
 *  `after`, it stopped there, and the folder's paths past `after` are still to be listed folder by folder. */
type Reading = { head: Entry[]; after?: string };

/** listFiles on a Workspace that lists a whole folder flat (listDeep): the walk's files, `deep` and `owned`, from a few
 *  pages, not a listing a folder. A path below a dot-name, below a name the host owns at the root, or in a folder more
 *  than WALK_DEPTH deep is passed by as the walk passes that folder; when a page ends inside one, the next listing starts
 *  past it, so a big folder left out (a .git, a .venv) is not read to its end. On a disk that doesn't start there (it
 *  answers from the first key), the listing is read on while that costs no more than listing the folders would; past
 *  that, the folders are listed one at a time (a shallow listing), a passed folder never entered, and each folder entered
 *  is listed flat in the same way, asked ahead as the walk asks. A whole folder answers the walk's files; one past the
 *  cap, ordinary files first, then installed packages, each in the disk's key order (the walk's are by name,
 *  folder by folder: the two differ only where a name holds a character before "/", such as "-" or "."). */
async function listFlat(workspace: Workspace, cap: number, isOwned: ((name: string) => boolean) | undefined): Promise<Listing> {
  const files: FileView[] = [];
  const owned: string[] = [];
  let deep = false;
  let pages = 0;
  let done = false;
  const hosts = new Map<string, boolean>();
  const hostOwned = (name: string): boolean => {
    let is = hosts.get(name);
    if (is === undefined) hosts.set(name, (is = isOwned?.(name) ?? false));
    return is;
  };
  const deferred = new Set<string>();
  let deferPackages = true;
  const passed = (entry: Entry) => passedBy(entry.name, entry.kind, hostOwned, deferPackages);
  /** Takes `entry`: false once the list is past the cap. */
  const take = (entry: Entry): boolean => {
    const by = passed(entry);
    if (by) {
      if (by.owned !== undefined && !owned.includes(by.owned)) owned.push(by.owned);
      if (by.deep) deep = true;
      if (by.deferred !== undefined) deferred.add(by.deferred);
      return true;
    }
    if (entry.kind === "dir") return true;
    files.push(viewOf(entry.name, entry));
    return files.length <= cap;
  };
  const open = (dir: string, options: { after?: string; shallow?: boolean }) => workspace.listDeep!(dir, options)[Symbol.asyncIterator]();
  const nextOf = async (source: AsyncIterator<readonly Entry[]>) => {
    const page = await source.next();
    if (!page.done) pages += 1;
    return page;
  };
  const under = (dir: string): string => (dir === "" ? "" : `${dir}/`);
  const named = (dir: string, entry: Entry): Entry => ({ ...entry, name: `${under(dir)}${entry.name}` });
  const keyOf = (entry: Entry): string => (entry.kind === "dir" ? `${entry.name}/` : entry.name);

  // Folder `dir`'s own entries, in key order: its shallow listing, up to the page whose files put it past the cap.
  const owns = new Map<string, Promise<Entry[]>>();
  const ownOf = (dir: string): Promise<Entry[]> => {
    let own = owns.get(dir);
    if (own === undefined) {
      owns.set(dir, (own = (async () => {
        const entries: Entry[] = [];
        let shown = 0;
        const source = open(dir, { shallow: true });
        for (let page = await nextOf(source); !page.done; page = await nextOf(source)) {
          for (const raw of page.value) {
            const entry = named(dir, raw);
            entries.push(entry);
            if (entry.kind === "file" && !passed(entry)) shown += 1;
          }
          if (shown > cap || done) {
            await source.return?.();
            break;
          }
        }
        return entries;
      })()));
    }
    return own;
  };

  /** How many pages are worth reading through, in `dir`'s listing, before the folders are listed instead: half the
   *  listings that entering the folders after `passing`, on the way down to it, would ask (they are asked several at a
   *  time, the pages one after another), and no fewer than READ_THROUGH. */
  const worth = async (dir: string, passing: string, shown: number): Promise<number> => {
    let folders = 0;
    for (let at = dir; ; ) {
      const next = passing.slice(0, passing.indexOf("/", under(at).length) + 1);
      for (const entry of await ownOf(at)) if (entry.kind === "dir" && !passed(entry) && byBytes(keyOf(entry), next) > 0) folders += 1;
      if (next === passing) return Math.max(READ_THROUGH, Math.ceil(Math.min(folders, cap + 1 - shown) / 2));
      at = next.slice(0, -1);
    }
  };

  // Whether the disk starts a listing after `after`: unknown until a listing asked past a folder answers.
  let honoured: boolean | undefined;
  // Keep up to one page already received on the way past a package folder. Resume at its last key.
  let saved: { dir: string; entries: Entry[]; after: string } | undefined;
  /** A flat listing of folder `dir`. */
  const read = async (dir: string): Promise<Reading> => {
    const head: Entry[] = [];
    const noted = new Set<string>();
    let shown = files.length;
    const resume = saved?.dir === dir ? saved.after : undefined;
    let after = resume;
    // The folder the last listing started past: one a page ends inside again (paths in it after PAST) is read through,
    // so each folder starts a listing once at most and the list always ends.
    let started: string | undefined;
    // Pages read that held nothing the list takes, and how many of those are worth reading.
    let wasted = 0;
    let allowed: number | undefined;
    let source = open(dir, resume ? { after: resume } : {});
    let page = await nextOf(source);
    while (!page.done) {
      let passing: string | undefined;
      let packageDir: string | undefined;
      let took = false;
      for (const raw of page.value) {
        if (after !== undefined && byBytes(keyOf(raw), after) <= 0) continue;
        const entry = named(dir, raw);
        const by = passed(entry);
        passing = by?.folder;
        packageDir = by?.deferred;
        if (!by) {
          head.push(entry);
          took = true;
          if (entry.kind === "file" && ++shown > cap) return { head };
        } else if (by.owned !== undefined || by.deep || by.deferred !== undefined) {
          // One entry says it to take: the rest of what is passed by is not held.
          const what = by.deferred !== undefined ? `${by.deferred}/` : by.owned ?? "";
          if (!noted.has(what)) head.push(entry);
          noted.add(what);
        }
      }
      if (done) break;
      if (passing !== undefined && honoured !== false && passing !== started) {
        started = passing;
        const past = `${passing.slice(under(dir).length)}${PAST}`;
        const from = open(dir, { after: past });
        const first = await nextOf(from);
        const begins = first.done ? undefined : first.value[0];
        if (begins === undefined || byBytes(keyOf(begins), past) > 0) {
          if (begins !== undefined) honoured = true;
          if (packageDir !== undefined && !saved) {
            const prefix = under(packageDir);
            const entries = page.value.filter((raw) => raw.name.startsWith(prefix.slice(under(dir).length))).map((raw) => named(dir, raw));
            const last = entries.at(-1);
            if (last) saved = { dir: packageDir, entries, after: keyOf(last).slice(prefix.length) };
          }
          await source.return?.();
          [source, page, after] = [from, first, past];
          continue;
        }
        honoured = false;
        await from.return?.();
      }
      if (passing !== undefined && honoured === false && !took && ++wasted >= READ_THROUGH) {
        allowed ??= await worth(dir, passing, shown);
        if (wasted >= allowed) {
          await source.return?.();
          return { head, after: `${passing}${PAST}` };
        }
      }
      page = await nextOf(source);
    }
    return { head };
  };

  // The readings of folders asked ahead of the walk, held until it reaches them.
  const held = new Map<string, Promise<Reading>>();
  let ahead = 0;
  const askAhead = (dirs: readonly string[]): void => {
    for (const dir of dirs) {
      if (ahead >= LIST_AHEAD - 1 || sharedAhead >= SHARED_AHEAD || held.size >= HELD_AHEAD) return;
      if (held.has(dir)) continue;
      ahead += 1;
      sharedAhead += 1;
      const reading = read(dir);
      held.set(dir, reading);
      // Its failure is the walk's alone, when it reads this folder.
      void reading.catch(() => undefined).finally(() => {
        ahead -= 1;
        sharedAhead -= 1;
      });
    }
  };

  /** Folder `dir`'s paths, all of them or those past `from`: false once the list is past the cap. */
  const walk = async (dir: string, from?: string): Promise<boolean> => {
    let after = from;
    if (after === undefined) {
      const reading = held.get(dir) ?? read(dir);
      held.delete(dir);
      const { head, after: stopped } = await reading;
      for (const entry of head) if (!take(entry)) return false;
      if (stopped === undefined) return true;
      after = stopped;
    }
    // A folder that holds `after` has been read flat up to there: it is listed folder by folder from the start.
    const holds = (entry: Entry) => entry.kind === "dir" && after.startsWith(keyOf(entry));
    const rest = (await ownOf(dir)).filter((entry) => holds(entry) || byBytes(keyOf(entry), after) > 0);
    const enter = rest.filter((entry) => entry.kind === "dir" && !passed(entry) && !holds(entry)).map((entry) => entry.name);
    let entered = 0;
    for (const entry of rest) {
      if (!take(entry)) return false;
      if (entry.kind !== "dir" || passed(entry)) continue;
      const through = holds(entry);
      if (!through) askAhead(enter.slice((entered += 1), entered + LIST_AHEAD));
      if (!(await walk(entry.name, through ? after : undefined))) return false;
    }
    return true;
  };
  try {
    if (await walk("")) {
      deferPackages = false;
      for (const dir of deferred) {
        if (saved?.dir === dir) {
          for (const entry of saved.entries) if (!take(entry)) break;
          if (files.length > cap) break;
        }
        if (!(await walk(dir))) break;
      }
    }
  } finally {
    // The list answers now: a reading asked ahead and not reached stops at its next page.
    done = true;
  }
  return { files, deep, owned, pages };
}

/** The files of `workspace`, walked from its root: each file's own size and time, a dot-name and all below it left
 *  out. It stops past `cap` files. `deep` when a folder more than WALK_DEPTH deep was there and not entered. A name at
 *  the root that `owned` says is the host's (an agent home's learning/) is named in `owned`, and nothing below it read.
 *  Installed packages come last. Within each group the walk follows each listing's order. The listings are asked ahead
 *  of it, up to LIST_AHEAD at once, each folder once. A folder's listing that failed counts only when the walk reaches it: one past where the cap
 *  stopped it fails nothing, and one still unanswered then does not hold the answer. */
export async function listFiles(workspace: Workspace, cap: number, { owned: isOwned }: { owned?: (name: string) => boolean } = {}): Promise<Listing> {
  if (workspace.listDeep !== undefined) return listFlat(workspace, cap, isOwned);
  const files: FileView[] = [];
  const owned: string[] = [];
  let deep = false;
  const deferred: Found[] = [];
  let deferPackages = true;
  /** The folder the walk enters for `entry` of folder `dir` at `level`, or undefined for one it passes by. */
  const entered = (dir: string, level: number, entry: Entry): string | undefined =>
    entry.kind === "file" || entry.name.startsWith(".") || (deferPackages && packageFolder(entry.name)) || level + 1 > WALK_DEPTH || (dir === "" && isOwned?.(entry.name)) ? undefined : dir === "" ? entry.name : `${dir}/${entry.name}`;

  // The listings asked ahead: `held` by folder until the walk reads it, and `next` the folders found and not yet asked,
  // kept in the walk's order (each folder's place: its listings' positions from the root), so the ones asked ahead are
  // the ones it reaches next. `reached` is the place of the folder the walk is at: one found at or before it the walk
  // has asked itself, so none is asked twice and no finished folder is remembered.
  type Found = { dir: string; level: number; place: number[] };
  const before = (a: number[], b: number[]): boolean => {
    for (let i = 0; i < Math.min(a.length, b.length); i += 1) if (a[i] !== b[i]) return a[i]! < b[i]!;
    return a.length < b.length;
  };
  const held = new Map<string, Promise<Entry[]>>();
  let pages = 0;
  const next = walkOrder<Found>((a, b) => before(a.place, b.place));
  let reached: number[] | undefined;
  // This walk's listings asked ahead and not yet answered: LIST_AHEAD less the one the walk asks itself.
  let ahead = 0;
  let done = false;
  /** Asks for folder `dir`'s listing: `early` when the walk has not reached it, counted in `ahead` and SHARED_AHEAD
   *  until it answers, whenever that is. */
  const ask = (dir: string, level: number, place: number[], early: boolean): void => {
    if (early) {
      ahead += 1;
      sharedAhead += 1;
    }
    pages += 1;
    const listing = (async () => workspace.list(dir))();
    held.set(dir, listing);
    // Its folders are found here. Its failure, and any here, is the walk's alone, when it reads this listing: nothing
    // of this chain is left to reject.
    void listing.then((entries) => {
      if (done) return;
      entries.forEach((entry, i) => {
        const path = entered(dir, level, entry);
        if (path !== undefined) next.push({ dir: path, level: level + 1, place: [...place, i] });
      });
    }).catch(() => undefined).finally(() => {
      if (early) {
        ahead -= 1;
        sharedAhead -= 1;
      }
      pump();
    });
  };
  const pump = (): void => {
    while (!done && ahead < LIST_AHEAD - 1 && held.size < HELD_AHEAD && sharedAhead < SHARED_AHEAD) {
      const found = next.pop();
      if (!found) return;
      if (reached === undefined || before(reached, found.place)) ask(found.dir, found.level, found.place, true);
    }
  };
  /** Folder `dir`'s listing: the one asked ahead, or asked now, never waiting for a slot. */
  const listingOf = (dir: string, level: number, place: number[]): Promise<Entry[]> => {
    reached = place;
    if (!held.has(dir)) ask(dir, level, place, false);
    const listing = held.get(dir)!;
    held.delete(dir);
    pump();
    return listing;
  };

  const into = async (dir: string, level: number, place: number[]): Promise<boolean> => {
    let entries: Entry[];
    try {
      entries = await listingOf(dir, level, place);
    } catch (error) {
      if (skipped(error)) return true;
      throw error;
    }
    for (const [i, entry] of entries.entries()) {
      if (entry.name.startsWith(".")) continue;
      if (dir === "" && isOwned?.(entry.name)) {
        owned.push(entry.name);
        continue;
      }
      const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
      if (entry.kind === "file") {
        files.push(viewOf(path, entry));
        if (files.length > cap) return false;
      } else if (level + 1 > WALK_DEPTH) deep = true;
      else if (deferPackages && packageFolder(entry.name)) deferred.push({ dir: path, level: level + 1, place: [...place, i] });
      else if (!(await into(path, level + 1, [...place, i]))) return false;
    }
    return true;
  };
  try {
    if (await into("", 0, [])) {
      deferPackages = false;
      for (const { dir, level, place } of deferred) if (!(await into(dir, level, place))) break;
    }
  } finally {
    // The list answers now: a listing asked ahead and not read is left to settle on its own, and holds its share of
    // SHARED_AHEAD until it does.
    done = true;
  }
  return { files, deep, owned, pages };
}

/** The listing entry at `rel`, a file's or a folder's, or undefined when there is none: not there, or a link (never
 *  listed). */
export async function entryAt(workspace: Workspace, rel: string): Promise<Entry | undefined> {
  const cut = rel.lastIndexOf("/");
  const name = rel.slice(cut + 1);
  try {
    return (await workspace.list(cut < 0 ? "" : rel.slice(0, cut))).find((entry) => entry.name === name);
  } catch (error) {
    if (skipped(error)) return undefined;
    throw error;
  }
}

/** The listing entry of file `rel`, or undefined when there is none: not there, a link (never listed), a folder. */
export async function fileEntry(workspace: Workspace, rel: string): Promise<Entry | undefined> {
  try {
    const entry = workspace.fileEntry ? await workspace.fileEntry(rel) : await entryAt(workspace, rel);
    return entry?.kind === "file" ? entry : undefined;
  } catch (error) {
    if (skipped(error)) return undefined;
    throw error;
  }
}

/** The one byte range a Range header asks of a file of `size` bytes, first and last byte; undefined for the whole file (no
 *  Range, or one this server does not take: another unit, several ranges, or a last byte before the first);
 *  "unsatisfiable" when it starts past the file's end. */
export function rangeOf(header: string | undefined, size: number): [number, number] | "unsatisfiable" | undefined {
  const asked = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "");
  if (!asked || (asked[1] === "" && asked[2] === "")) return undefined;
  if (asked[1] === "") return Number(asked[2]) === 0 || size === 0 ? "unsatisfiable" : [Math.max(0, size - Number(asked[2])), size - 1];
  const start = Number(asked[1]);
  if (start >= size) return "unsatisfiable";
  const end = asked[2] === "" ? size - 1 : Math.min(Number(asked[2]), size - 1);
  return end < start ? undefined : [start, end];
}

/** Only the current chunk waits for the socket. Remove the other listener whichever event wins. */
function drained(res: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      res.off("drain", done);
      res.off("close", done);
      resolve();
    };
    res.once("drain", done);
    res.once("close", done);
  });
}

/** File `rel` of `workspace`, raw, in reads of SEND_CHUNK, whole or the one byte range its Range header asks (206): its
 *  length from the listing, so HEAD reads no byte. `who` names who makes a file private, in the words of a 403. */
export async function sendFile(req: IncomingMessage, res: ServerResponse, url: URL, workspace: Workspace, rel: string, who: string): Promise<void> {
  const unreadable = () => new ApiError("system_file_forbidden", `This file was created private by ${who}: this server cannot read it.`, { details: { reason: "unreadable" } });
  const entry = await fileEntry(workspace, rel);
  if (res.destroyed) return;
  if (!entry) throw new ApiError("not_found", "no such file");
  if (entry.unreadable) throw unreadable();
  const range = rangeOf(req.headers?.range, entry.size);
  if (range === "unsatisfiable") throw new ApiError("range_not_satisfiable", `The range asked for starts past the file's end: it is ${entry.size} bytes.`, {}, { "content-range": `bytes */${entry.size}` });
  const [start, last] = range ?? [0, entry.size - 1];
  const length = last - start + 1;
  // A GET reads its first chunk before the head: a file gone, or swapped for a link, since the listing is a 404, not a
  // broken 200. A HEAD reads none.
  const stream = req.method !== "HEAD" && length > SEND_CHUNK ? workspace.readStream?.(rel, start, length) : undefined;
  const next = async (sent: number): Promise<Uint8Array> => {
    if (!stream) return workspace.read(rel, { offset: start + sent, length: Math.min(SEND_CHUNK, length - sent) });
    const part = await stream.next();
    return part.done ? new Uint8Array() : part.value;
  };
  const first = req.method === "HEAD" ? new Uint8Array(0) : await next(0).catch((error: unknown) => {
    if (isWorkspaceError(error, "REFUSED")) throw unreadable();
    if (skipped(error)) throw new ApiError("not_found", "no such file");
    throw error;
  });
  if (res.destroyed) { await stream?.return(undefined); return; }
  const type = typeOf(rel) ?? "application/octet-stream";
  const download = url.searchParams.get("download") === "1" || !INLINE_TYPES.has(type);
  res.writeHead(range ? 206 : 200, {
    "content-type": type,
    "content-length": length,
    "accept-ranges": "bytes",
    ...(range ? { "content-range": `bytes ${start}-${last}/${entry.size}` } : {}),
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
    ...(type.startsWith("text/html") ? { "content-security-policy": FILE_CSP } : {}),
    ...(download ? { "content-disposition": attachment(rel.split("/").at(-1)!) } : {}),
  });
  if (req.method === "HEAD") return void res.end();
  // The length said is the listing's: a file that changes while it is sent is cut there, or the answer ends short.
  try {
    let sent = 0;
    for (let chunk = first; ; chunk = await next(sent)) {
      if (res.destroyed) return;
      if (chunk.length === 0) break;
      if (!res.write(chunk)) await drained(res);
      if (res.destroyed) return;
      sent += chunk.length;
      if (sent >= length) break;
    }
  } catch {
    // Mid-answer there is no status left to give: the answer ends, short of its length, which the client sees.
    return void res.destroy();
  } finally {
    await stream?.return(undefined);
  }
  res.end();
}
