// A run's files, and an agent home's, as the API shows them (GET /v2/runs/{id}/files[/path] and
// /v2/agents/{id}/home/files[/path]), read through their Workspace only: the list is the Workspace's listing walked down, the bytes its ranged reads. A link is never listed or followed
// (the Workspace follows none), a dot-name is left out, and a file this server cannot read is flagged in the list and
// answered 403 when asked for.
import type { IncomingMessage, ServerResponse } from "node:http";
import { ApiError } from "./errors.js";
import { INLINE_TYPES, typeOf } from "./file-types.js";
import { type Entry, isWorkspaceError, type Workspace } from "./workspace/index.js";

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

/** A type the cut read (?cut=run) and a run's census (run-census.ts) take as text: one the table names text, JSON or NDJSON, or one it doesn't know (its bytes are
 *  then read as UTF-8, and a file that isn't is 415). */
export const cutsAsText = (type: string | undefined): boolean => type === undefined || type.startsWith("text/") || type === "application/json" || type === "application/x-ndjson";

export type FileView = { path: string; size_bytes: number; modified_at: string; content_type: string | null; unreadable?: true };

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
 *  trip, so a tree of many folders is listed several at a time, not one after another. */
export const LIST_AHEAD = 8;
/** How many folders' listings the walk holds, asked or answered, before it has reached them: past it, it asks for no
 *  more until it reads one, so a walk the cap stops has asked for few it never reads. */
const HELD_AHEAD = 2 * LIST_AHEAD;
/** How many listings every walk in this process has asked ahead at once, together: past it, a walk asks for the folder
 *  it is at alone, one at a time, so many lists at once make no more calls on a box than LIST_AHEAD lists would. */
export const SHARED_AHEAD = 4 * LIST_AHEAD;
let sharedAhead = 0;

/** The files of `workspace`, walked from its root: each file's own size and time, a dot-name and all below it left
 *  out. It stops past `cap` files. `deep` when a folder more than WALK_DEPTH deep was there and not entered. A name at
 *  the root that `owned` says is the host's (an agent home's learning/) is named in `owned`, and nothing below it read.
 *  The answer is one folder at a time, in each listing's order; the listings are asked ahead of it, up to LIST_AHEAD at
 *  once, each folder once. A folder's listing that failed counts only when the walk reaches it: one past where the cap
 *  stopped it fails nothing, and one still unanswered then does not hold the answer. */
export async function listFiles(workspace: Workspace, cap: number, { owned: isOwned }: { owned?: (name: string) => boolean } = {}): Promise<{ files: FileView[]; deep: boolean; owned: string[] }> {
  const files: FileView[] = [];
  const owned: string[] = [];
  let deep = false;
  /** The folder the walk enters for `entry` of folder `dir` at `level`, or undefined for one it passes by. */
  const entered = (dir: string, level: number, entry: Entry): string | undefined =>
    entry.kind === "file" || entry.name.startsWith(".") || level + 1 > WALK_DEPTH || (dir === "" && isOwned?.(entry.name)) ? undefined : dir === "" ? entry.name : `${dir}/${entry.name}`;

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
  const next = walkOrder<Found>((a, b) => before(a.place, b.place));
  let reached: number[] | undefined;
  let running = 0;
  let done = false;
  // This walk's listings asked ahead and not yet answered, in SHARED_AHEAD: given back as each answers, and all at
  // once when the walk ends, so one that never answers holds no share past its list's answer.
  let sharing = 0;
  let waiting: (Found & { started: () => void }) | undefined;
  /** Asks for folder `dir`'s listing: `ahead` when the walk has not reached it, counted in SHARED_AHEAD. */
  const ask = (dir: string, level: number, place: number[], ahead: boolean): void => {
    running += 1;
    if (ahead) {
      sharedAhead += 1;
      sharing += 1;
    }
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
      running -= 1;
      if (ahead && !done) {
        sharedAhead -= 1;
        sharing -= 1;
      }
      pump();
    });
  };
  const pump = (): void => {
    while (!done && running < LIST_AHEAD) {
      if (waiting) {
        const { dir, level, place, started } = waiting;
        waiting = undefined;
        ask(dir, level, place, false);
        started();
        continue;
      }
      if (held.size >= HELD_AHEAD || sharedAhead >= SHARED_AHEAD) return;
      const found = next.pop();
      if (!found) return;
      if (reached === undefined || before(reached, found.place)) ask(found.dir, found.level, found.place, true);
    }
  };
  /** Folder `dir`'s listing, asked now if it was not: before any asked ahead, once one of LIST_AHEAD is free. */
  const listingOf = async (dir: string, level: number, place: number[]): Promise<Entry[]> => {
    reached = place;
    if (!held.has(dir)) {
      if (running < LIST_AHEAD) ask(dir, level, place, false);
      else await new Promise<void>((started) => { waiting = { dir, level, place, started }; });
    }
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
      else if (!(await into(path, level + 1, [...place, i]))) return false;
    }
    return true;
  };
  try {
    await into("", 0, []);
  } finally {
    // The list answers now: a listing asked ahead and not read is left to settle on its own, and its share given back.
    done = true;
    sharedAhead -= sharing;
    sharing = 0;
  }
  return { files, deep, owned };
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
const fileEntry = async (workspace: Workspace, rel: string): Promise<Entry | undefined> => {
  const entry = await entryAt(workspace, rel);
  return entry?.kind === "file" ? entry : undefined;
};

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

/** File `rel` of `workspace`, raw, in reads of SEND_CHUNK, whole or the one byte range its Range header asks (206): its
 *  length from the listing, so HEAD reads no byte. `who` names who makes a file private, in the words of a 403. */
export async function sendFile(req: IncomingMessage, res: ServerResponse, url: URL, workspace: Workspace, rel: string, who: string): Promise<void> {
  const unreadable = () => new ApiError("system_file_forbidden", `This file was created private by ${who}: this server cannot read it.`, { details: { reason: "unreadable" } });
  const entry = await fileEntry(workspace, rel);
  if (!entry) throw new ApiError("not_found", "no such file");
  if (entry.unreadable) throw unreadable();
  const range = rangeOf(req.headers?.range, entry.size);
  if (range === "unsatisfiable") throw new ApiError("range_not_satisfiable", `The range asked for starts past the file's end: it is ${entry.size} bytes.`, {}, { "content-range": `bytes */${entry.size}` });
  const [start, last] = range ?? [0, entry.size - 1];
  const length = last - start + 1;
  // A GET reads its first chunk before the head: a file gone, or swapped for a link, since the listing is a 404, not a
  // broken 200. A HEAD reads none.
  const first = req.method === "HEAD" ? new Uint8Array(0) : await workspace.read(rel, { offset: start, length: Math.min(SEND_CHUNK, length) }).catch((error: unknown) => {
    if (isWorkspaceError(error, "REFUSED")) throw unreadable();
    if (skipped(error)) throw new ApiError("not_found", "no such file");
    throw error;
  });
  const type = typeOf(rel) ?? "application/octet-stream";
  const download = url.searchParams.get("download") === "1" || !INLINE_TYPES.has(type);
  const name = rel.split("/").at(-1)!.replace(/[^\w.-]/g, "_");
  res.writeHead(range ? 206 : 200, {
    "content-type": type,
    "content-length": length,
    "accept-ranges": "bytes",
    ...(range ? { "content-range": `bytes ${start}-${last}/${entry.size}` } : {}),
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
    ...(type.startsWith("text/html") ? { "content-security-policy": FILE_CSP } : {}),
    ...(download ? { "content-disposition": `attachment; filename="${name}"` } : {}),
  });
  if (req.method === "HEAD") return void res.end();
  // The length said is the listing's: a file that changes while it is sent is cut there, or the answer ends short.
  try {
    let sent = 0;
    for (let chunk = first; ; chunk = await workspace.read(rel, { offset: start + sent, length: Math.min(SEND_CHUNK, length - sent) })) {
      if (chunk.length === 0 || res.destroyed) break;
      if (!res.write(chunk)) await new Promise<void>((resolve) => { res.once("drain", resolve); res.once("close", resolve); });
      sent += chunk.length;
      if (sent >= length) break;
    }
  } catch {
    // Mid-answer there is no status left to give: the answer ends, short of its length, which the client sees.
    return void res.destroy();
  }
  res.end();
}
