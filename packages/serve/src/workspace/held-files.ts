// A run's files as they leave the runner: what its Mode 2 Workspace writes to the run's disk, or into the computer that
// mounts it, and what a synced folder's sync lands on the disk (synced-folder.ts), cut of every value the runner's
// redactor holds before it is sent. The run's tools, its MCP's files, its uploads and a big write a run's own process
// pulls in pieces (runner/big-writes.ts) all write through the Workspace openRunWorkspace hands the claim, so all are cut.
//
// - UTF-8 text (a string, or bytes that decode as UTF-8 and hold no NUL) is written with each place a held value stands,
//   in each form the held rule finds (requestCut), put as "[redacted]", and the rest of the file as it was.
// - Any other file is written as it is when its bytes hold no held value in those forms, as UTF-16, or in its percent or
//   base64 runs decoded (bytesHold); one that does is refused (REFUSED): cutting bytes would break the file, and
//   writing it would send the value.
// - A refusal names the file by position ("the file being written"), never by its path.
// - An append is read joined to the last bytes sent to its file (by a write, a create or an append, through this
//   Workspace): one that completes a held value split across them is refused, so the file never holds it. Each file's
//   writes, creates, appends and removes run one at a time, so two appends started together read each other's bytes.
// - A synced folder's file too large for the sync to hand whole (it streams it, SyncSink.putStream) is checked as it
//   streams, each piece read joined to the last bytes before it, and refused when it holds a held value, text or not: it
//   is never held whole to be cut in place. Nothing lands at its path from a refused stream.
// - Text that still holds a held value after those cuts, in a form no cut in place covers (some of its letters
//   percent-encoded), is refused as such a file is, never written as "[redacted]" whole.
// - A path that holds a held value is refused before anything is sent, in words that do not repeat it.
// - A redactor that does not know its values (a caller's own) cannot cut in place: a file it would change is refused.
//
// - A write, create or put of more than HELD_INLINE_BYTES, and each piece a sync streams of more, is cut in a worker
//   thread (held-cut-worker.ts) with the redactor made again from its layers, so a file of megabytes never holds the
//   runner's event loop: that loop renews every claim the runner holds and writes its heartbeat. A redactor whose layers
//   are not known (a caller's own) cuts here, as before. Fail closed: a cut the worker does not finish within
//   heldCutMs(size), or that fails, refuses the write (HELD_UNSERVED_WORDS); nothing of it is written, cut or uncut.
//   One of more than APART_BYTES is cut in a process of its own, one at a time and only with room for it
//   (checks-apart.ts), so another run's small file never waits behind it.
//
// What the runner never sees is not cut here: a file a command writes on a computer's Archil mount or in Archil's
// serverless exec goes from there to the disk. A value split across two files, or across two puts of a sync, is found
// in neither. Reads, stats, lists, greps, removes and exec go as they are: exec must, since a checkout hands a token's
// header to its command on stdin (pr-checkout.ts).
import { Worker } from "node:worker_threads";
import { fail, type FolderMeta, type Result } from "@parcha/agentrun-computer";
import { bytesHold, fileReadBudget, type HeldRedact, HeldLeft, type Redact, requestCut } from "../runner/redact.js";
import { serveFile } from "../serve-file.js";
import { WorkerPool } from "../worker-pool.js";
import { APART_BYTES, checkApart } from "./checks-apart.js";
import type { HeldCutJob, HeldCutReply, HeldCutSpec } from "./held-cut-worker.js";
import type { FolderStore } from "./synced-folder.js";
import { type Workspace, WorkspaceError } from "./workspace.js";

/** What a write to a path that holds a held value is refused in. It does not repeat the path. */
export const HELD_PATH_WORDS = "the path names a value the runner keeps secret, so nothing was written there: name the file without it";
/** How a refusal names the file it refuses: by position, never by its path, which may hold a value in a form no check
 *  reads. */
export const REFUSED_FILE = "the file being written";
/** What a write of a file that is not UTF-8 text and holds a held value is refused in, after REFUSED_FILE. */
export const HELD_BINARY_WORDS = "is not UTF-8 text and holds a value the runner keeps secret, so it was not written to the run's folder";
/** What a write of text that holds a held value no cut in place covers is refused in, after REFUSED_FILE. */
export const HELD_LEFT_WORDS = "holds a value the runner keeps secret in a form that can't be cut where it stands, so it was not written to the run's folder";
/** What a synced file streamed in pieces that holds a held value is refused in, after REFUSED_FILE. */
export const HELD_STREAM_WORDS = "is too large to cut where it stands and holds a value the runner keeps secret, so it was not written to the run's folder";
/** What a write whose cut was not made in time (heldCutMs), or whose worker failed, is refused in, after REFUSED_FILE. */
export const HELD_UNSERVED_WORDS = "could not be checked for values the runner keeps secret in time, so it was not written to the run's folder: try again";
/** What a synced file is refused in, after REFUSED_FILE, whose check had the worker to itself and still ran out of time. */
export const HELD_LATE_WORDS = "could not be checked for values the runner keeps secret in time, so it was not written to the run's folder until it changes";
/** What an append that completes a held value with the bytes before it in its file is refused in, after REFUSED_FILE. */
export const HELD_JOIN_WORDS = "would hold a value the runner keeps secret, split between this append and what was written before it, so it was not appended";

/** How many of a file's last bytes an append is read joined to: enough for a held value's longest form (each character
 *  of it percent-encoded as UTF-8, or JSON-escaped), at most TAIL_MAX. A redactor that does not know its values: TAIL_MAX. */
const TAIL_MAX = 64 * 1024;
const tailOf = (redact: Redact): number => {
  const values = redact.heldValues?.();
  return values === undefined ? TAIL_MAX : Math.min(TAIL_MAX, Math.max(0, ...values.map((value) => Buffer.byteLength(value) * 9 + 16)));
};
/** How many files' last bytes are kept, the oldest let go first (an append to one let go reads them from the file). */
const TAILS_KEPT = 1024;
/** What a run's folder's Workspace and those attached from it share: each file's kept last bytes, and its last call. */
type HeldFolder = { readonly tails: Map<string, Buffer>; readonly turns: Map<string, Promise<unknown>> };
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** `data` as text when it is UTF-8 with no NUL, else undefined. */
function textOf(data: Uint8Array): string | undefined {
  if (data.includes(0)) return undefined;
  try {
    return utf8.decode(data);
  } catch {
    return undefined;
  }
}

/** The most bytes (or characters) of one write, or one streamed piece joined to the bytes before it, cut on the event
 *  loop: a cut of that many takes a few ms. Past it, in the worker. */
export const HELD_INLINE_BYTES = 64 * 1024;
const MIB = 1024 * 1024;
/** How long a write of `size` bytes waits for its cut: in the worker its wait behind another included, in a process of its
 *  own (checks-apart.ts) from that process's start, its wait for one having a limit of its own. Two minutes and
 *  a second a MiB (a 200 MiB video: 320 s), several times what a healthy runner takes (about 0.2 s a MiB). */
export const heldCutMs = (size: number): number => 120_000 + Math.ceil(size / MIB) * 1_000;
/** The deadline a check in the worker is held to: heldCutMs, which a test sets shorter. */
export const heldCutTime = { ms: heldCutMs };

/** A cut the worker did not make: past heldCutMs, or its worker failed. Its message names why, never the data. */
export class HeldCutUnserved extends Error {
  override readonly name = "HeldCutUnserved";
  /** Its whole time, or the memory there was, ran out with the check at work from the start: the same bytes would run out
   *  of it again. */
  readonly late: boolean;
  constructor(why: string, late = false) {
    super(why);
    this.late = late;
  }
}

/** Counts of the cuts made in the worker, for a test. */
export const heldCutsPooled = { data: 0, holds: 0 };

/** Each member of `T` without its `id` (Omit over a union keeps only the keys they share). */
type WithoutId<T> = T extends unknown ? Omit<T, "id"> : never;
type HeldCutAsk = WithoutId<HeldCutJob>;
type HeldCutAnswer = WithoutId<HeldCutReply>;
type HeldCutPool = WorkerPool<HeldCutAsk, HeldCutAnswer>;
let pool: HeldCutPool | undefined;
let searchPool: HeldCutPool | undefined;
const newPool = (make?: (url: URL) => Worker): HeldCutPool =>
  new WorkerPool<HeldCutAsk, HeldCutAnswer>(serveFile("dist/workspace/held-cut-worker.js"), {
    ...(make ? { make } : {}),
    noun: "secret check of a file",
    unserved: (why) => new HeldCutUnserved(why),
    late: (why, alone) => new HeldCutUnserved(why, alone),
    answer: (reply) => {
      const { id: _id, ...answer } = reply as HeldCutReply;
      return "failed" in answer ? { failed: answer.failed } : { value: answer };
    },
  });
const poolOf = (): HeldCutPool => (pool ??= newPool());
/** The worker files read back are searched in (heldFinds): one of its own, last for the processor, so no write of a run
 *  waits for a search, however large the folder searched. */
const searchPoolOf = (): HeldCutPool => (searchPool ??= newPool((url) => new Worker(url, { execArgv: [], workerData: { last: true } })));
/** A long search is through: its worker's memory goes, unless another's search is in it. */
export const restSearches = (): void => searchPool?.rest();

/** `reply` when it is a whole answer to an ask of `kind`, else undefined: anything less is never read as "none found". */
function wholeAnswer(kind: HeldCutAsk["kind"], reply: unknown): HeldCutAnswer | undefined {
  if (typeof reply !== "object" || reply === null) return undefined;
  const got = reply as Record<string, unknown>;
  if (typeof got.failed === "string") return { failed: got.failed };
  if (kind === "holds") return typeof got.holds === "boolean" ? { holds: got.holds } : undefined;
  if (got.same === true) return { same: true };
  if (typeof got.refused === "string") return { refused: got.refused };
  return typeof got.data === "string" || got.data instanceof Uint8Array ? { data: got.data } : undefined;
}

/** `ask` of `size` answered off the event loop: in the runner's worker, or past APART_BYTES in a process of its own, in
 *  `owner`'s turn; a "search" of files read back, in the searches' own worker. */
async function askedOff(owner: object | "search", ask: HeldCutAsk, size: number): Promise<HeldCutAnswer> {
  if (owner === "search") return searchPoolOf().run(ask, heldCutTime.ms(size));
  if (size <= APART_BYTES) return poolOf().run(ask, heldCutTime.ms(size));
  const got = wholeAnswer(ask.kind, await checkApart(owner, { ...ask, id: 1 }, size, heldCutTime.ms(size), (why, own) => new HeldCutUnserved(`the secret check of a file was not made: ${why}`, own)));
  if (got === undefined) throw new HeldCutUnserved("the secret check of a file gave no whole answer");
  if ("failed" in got) throw new HeldCutUnserved(`the secret check of a file failed (${got.failed})`);
  return got;
}

/** What the run's log says as a big write's check starts in the worker: its kind and size alone. */
export const heldCutStartWords = (kind: string, bytes: number): string => `a check for values the runner keeps secret started off the runner's event loop, for a ${kind} write of ${bytes} bytes`;

/** The spec the worker makes `redact` again from: the runner's redactor, its layers known; else none (cut here). */
function specOf(redact: Redact): HeldCutSpec | undefined {
  const layers = (redact as Partial<HeldRedact>).layers?.();
  return layers?.base ? { base: layers.base, held: layers.held } : undefined;
}

/** `data` as its own bytes: a view of part of a larger buffer is copied, so the worker is handed only these. */
const ownBytes = (data: Uint8Array): Uint8Array => (data.byteOffset === 0 && data.byteLength === data.buffer.byteLength ? data : data.slice());

/** The cuts of one redactor for what a run writes: `path` when a path holds a held value, `data` for what is written. */
export function heldCuts(redact: Redact) {
  const text = requestCut(redact, { keep: false, left: "throw", readBudget: fileReadBudget });
  const bytes = bytesHold(redact);
  const none = (): boolean => redact.heldValues?.().length === 0;
  /** `cut(of)`, or undefined when it holds a value no cut in place covers. */
  const cutOr = (cut: (of: string) => string, of: string): string | undefined => {
    try {
      return cut(of);
    } catch (error) {
      if (error instanceof HeldLeft) return undefined;
      throw error;
    }
  };
  return {
    /** True when bytes read one to a character hold a held value (bytesHold). */
    holds: (latin1: string): boolean => !none() && bytes(latin1),
    /** True when `path` holds a held value. */
    path: (path: string): boolean => !none() && cutOr(text, path) !== path,
    /** `data` cut, or the words it is refused in. */
    data: (data: Uint8Array | string): { readonly data: Uint8Array | string } | { readonly refused: string } => {
      if (none()) return { data };
      const left = { refused: HELD_LEFT_WORDS };
      if (typeof data === "string") {
        const cut = cutOr(text, data);
        return cut === undefined ? left : { data: cut };
      }
      const asText = textOf(data);
      if (asText !== undefined) {
        const cut = cutOr(text, asText);
        return cut === undefined ? left : { data: cut === asText ? data : Buffer.from(cut, "utf8") };
      }
      const latin1 = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("latin1");
      return bytes(latin1) ? { refused: HELD_BINARY_WORDS } : { data };
    },
  };
}

/** heldCuts' `data` and `holds`, made in the worker past HELD_INLINE_BYTES when `redact`'s layers are known, else here.
 *  A check the worker does not make is refused in HELD_UNSERVED_WORDS (`data`), or answers "unserved" (`holds`): never
 *  said as a value found, since none was. One that had the worker to itself and ran out of its time says so (`late`). */
function pooledCuts(redact: Redact, cuts: ReturnType<typeof heldCuts>, owner: object | "search", said?: (words: string) => void) {
  const big = (size: number): HeldCutSpec | undefined => (size > (owner === "search" ? 0 : HELD_INLINE_BYTES) && redact.heldValues?.().length !== 0 ? specOf(redact) : undefined);
  /** Said as the check starts, so a check that never ends is in the log too: its kind and size, never its path. */
  const starts = (kind: string, size: number): void => {
    try {
      said?.(heldCutStartWords(kind, size));
    } catch {
      // The caller's log.
    }
  };
  return {
    data: async (data: Uint8Array | string): Promise<{ readonly data: Uint8Array | string } | { readonly refused: string; readonly late?: true }> => {
      const size = typeof data === "string" ? data.length : data.byteLength;
      const spec = big(size);
      if (!spec) return cuts.data(data);
      heldCutsPooled.data += 1;
      // Named by what was handed, never read for it here: reading a file of megabytes for its kind is what this avoids.
      starts(typeof data === "string" ? "text" : "file", size);
      try {
        const got = await askedOff(owner, { kind: "data", spec, data: typeof data === "string" ? data : ownBytes(data) }, size);
        if ("same" in got) return { data };
        if ("refused" in got) return { refused: got.refused };
        if ("data" in got) return { data: typeof got.data === "string" ? got.data : Buffer.from(got.data.buffer, got.data.byteOffset, got.data.byteLength) };
        return { refused: HELD_UNSERVED_WORDS };
      } catch (error) {
        if (error instanceof HeldCutUnserved) return { refused: HELD_UNSERVED_WORDS, ...(error.late ? { late: true as const } : {}) };
        throw error;
      }
    },
    holds: async (bytes: Buffer): Promise<boolean | "unserved" | "late"> => {
      const spec = big(bytes.length);
      if (!spec) return cuts.holds(bytes.toString("latin1"));
      heldCutsPooled.holds += 1;
      starts("streamed piece of a", bytes.length);
      try {
        const got = await askedOff(owner, { kind: "holds", spec, bytes: ownBytes(bytes) }, bytes.length);
        return "holds" in got ? got.holds : "unserved";
      } catch (error) {
        if (error instanceof HeldCutUnserved) return error.late ? "late" : "unserved";
        throw error;
      }
    },
  };
}

/** The rule above asked of bytes read back (folder-search.ts), nothing cut or written: whether they hold a held value.
 *  `whole` checks a file held whole as a write of it is checked, `piece` a streamed piece joined to the `tail()` bytes
 *  before it as a sync's is, each in the searches' own worker (searchPoolOf). "unserved" and "late" are a check not made (pooledCuts). */
export function heldFinds(redact: Redact) {
  const cuts = heldCuts(redact);
  const pooled = pooledCuts(redact, cuts, "search");
  return {
    path: cuts.path,
    tail: (): number => tailOf(redact),
    piece: pooled.holds,
    whole: async (data: Uint8Array): Promise<boolean | "unserved" | "late"> => {
      const got = await pooled.data(data);
      if (!("refused" in got)) return got.data !== data;
      if (got.refused !== HELD_UNSERVED_WORDS) return true;
      return got.late ? "late" : "unserved";
    },
  };
}

/** A long file's bytes searched as they come, in pieces of at most APART_BYTES, each joined to the bytes before it.
 *  `end` answers for all of them: whether a value was found, or why a piece was not checked. */
export function pieceSearch(finds: Pick<ReturnType<typeof heldFinds>, "piece" | "tail">) {
  const piece = Buffer.alloc(APART_BYTES);
  /** Bytes of `piece` filled, and of those the ones searched with the piece before. */
  let filled = 0;
  let carried = 0;
  let holds = false as Awaited<ReturnType<typeof finds.piece>>;
  const check = async (): Promise<void> => {
    if (holds === false) holds = await finds.piece(piece.subarray(0, filled));
    carried = Math.min(filled, finds.tail());
    piece.copyWithin(0, filled - carried, filled);
    filled = carried;
  };
  return {
    push: async (chunk: Uint8Array): Promise<void> => {
      for (let at = 0; at < chunk.length; ) {
        const take = Math.min(chunk.length - at, piece.length - filled);
        piece.set(chunk.subarray(at, at + take), filled);
        filled += take;
        at += take;
        if (filled === piece.length) await check();
      }
    },
    end: async (): Promise<typeof holds> => {
      if (filled > carried) await check();
      return holds;
    },
  };
}

/** `ws` with what it sends cut of every value `redact` holds: its writes, creates and appends cut, a file that is not
 *  text and holds one refused, a path that holds one refused, and the same of the Workspace its attach hands back and of
 *  the store its syncStore hands. Reads, lists, exec and the rest go to `ws` as they are. */
export function heldFilesWorkspace(ws: Workspace, redact: Redact, shared: HeldFolder = { tails: new Map(), turns: new Map() }, said?: (words: string) => void): Workspace {
  const cuts = heldCuts(redact);
  const pooled = pooledCuts(redact, cuts, shared, said);
  const refuse = (words: string): never => {
    throw new WorkspaceError("REFUSED", `${REFUSED_FILE} ${words}`, { words });
  };
  const pathChecked = (path: string): void => {
    if (cuts.path(path)) throw new WorkspaceError("REFUSED", HELD_PATH_WORDS, { words: HELD_PATH_WORDS });
  };
  const cutFor = async (path: string, data: Uint8Array | string): Promise<Uint8Array | string> => {
    pathChecked(path);
    const got = await pooled.data(data);
    if ("refused" in got) return refuse(got.refused);
    return got.data;
  };
  /** The last bytes sent to each file through this Workspace or one attached from it (tailOf), so an append is read
   *  joined to them. */
  const { tails, turns } = shared;
  const bytesOf = (data: Uint8Array | string): Buffer => (typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  const keepTail = (path: string, sent: Buffer): void => {
    tails.delete(path);
    tails.set(path, Buffer.from(sent.subarray(Math.max(0, sent.length - tailOf(redact)))));
    for (const [old] of tails) {
      if (tails.size <= TAILS_KEPT) break;
      tails.delete(old);
    }
  };
  /** The last bytes of file `path` (tailOf): the ones kept as sent, else read from the file itself (one this Workspace
   *  never wrote, or whose kept bytes were let go past TAILS_KEPT); none where nothing is there. */
  const tailFor = async (path: string): Promise<Buffer> => {
    const kept = tails.get(path);
    if (kept !== undefined) return kept;
    const at = await ws.stat(path);
    if (at?.kind !== "file" || at.size === 0) return Buffer.alloc(0);
    const length = tailOf(redact);
    return Buffer.from(await ws.read(path, { offset: Math.max(0, at.size - length), length }));
  };
  /** `data` cut for an append to `path`, refused when, joined to `tail` (the file's last bytes), it completes a held
   *  value. */
  const appendFor = async (path: string, data: Uint8Array | string, tail: Buffer): Promise<Buffer> => {
    const sent = bytesOf(await cutFor(path, data));
    if (tail.length) {
      const join = Buffer.concat([tail, sent.subarray(0, tailOf(redact))]);
      const got = cuts.data(join);
      if ("refused" in got || got.data !== join) refuse(HELD_JOIN_WORDS);
    }
    return sent;
  };
  /** The last call to change each file (turns, shared with an attached Workspace), so the next waits for it: a file's
   *  check, its send and its tail's update run one at a time, and two appends started together each read the other's
   *  bytes. A failed call lets the next run. */
  const inTurn = <T>(path: string, call: () => Promise<T>): Promise<T> => {
    const before = turns.get(path);
    const mine = before === undefined ? call() : before.then(call, call);
    turns.set(path, mine);
    const done = (): void => void (turns.get(path) === mine && turns.delete(path));
    mine.then(done, done);
    return mine;
  };
  const writeNew = ws.writeNew?.bind(ws);
  const syncStore = ws.syncStore?.bind(ws);
  return {
    read: (path, range) => ws.read(path, range),
    write: (path, data) => inTurn(path, async () => {
      const sent = await cutFor(path, data);
      await ws.write(path, sent);
      keepTail(path, bytesOf(sent));
    }),
    ...(writeNew
      ? {
          writeNew: (path: string, data: Uint8Array | string) => inTurn(path, async () => {
            const sent = await cutFor(path, data);
            const made = await writeNew(path, sent);
            if (made) keepTail(path, bytesOf(sent));
            return made;
          }),
        }
      : {}),
    append: (path, data) => inTurn(path, async () => {
      // The path first: a path that holds a value is refused before the file's last bytes are asked for.
      pathChecked(path);
      const tail = await tailFor(path);
      const sent = await appendFor(path, data, tail);
      await ws.append(path, sent);
      keepTail(path, Buffer.concat([tail, sent]));
    }),
    stat: (path) => ws.stat(path),
    list: (dir) => ws.list(dir),
    mkdir: async (dir) => {
      pathChecked(dir);
      return ws.mkdir(dir);
    },
    grep: (pattern, options) => ws.grep(pattern, options),
    remove: (path, options) => inTurn(path, async () => {
      const removed = await ws.remove(path, options);
      for (const kept of [...tails.keys()]) if (kept === path || kept.startsWith(`${path}/`)) tails.delete(kept);
      return removed;
    }),
    exec: (argv, options) => ws.exec(argv, options),
    get process() {
      return ws.process;
    },
    mountSpec: () => ws.mountSpec(),
    // The computer mounts the same folder: its Workspace reads and keeps the same files' tails and turns.
    attach: async (computer, check) => heldFilesWorkspace(await ws.attach(computer, check), redact, shared, said),
    ...(syncStore ? { syncStore: () => heldFolderStore(syncStore(), redact, said, shared) } : {}),
  };
}

/** How long a folder's paths are read before the event loop is given back. */
const PATHS_MS = 20;

/** `store` with what a sync lands cut as heldFilesWorkspace cuts a write: a put of text cut, one of a file that is not
 *  text and holds a held value refused, a file streamed in pieces that holds one refused (the store's own putStream
 *  kept, so a large file is never held whole), a path or a link that holds one refused, each refusal a Result in words,
 *  which the sync reports and sends again at the next (synced-folder.ts); one whose check ran out of its own time or memory
 *  is `untilChanged`, so the sync does not send it again until the file changes. `owner`: whose turn its big files take
 *  (checks-apart.ts), the run's. */
export function heldFolderStore(store: FolderStore, redact: Redact, said?: (words: string) => void, owner: object = store): FolderStore {
  const cuts = heldCuts(redact);
  const pooled = pooledCuts(redact, cuts, owner, said);
  const refused = (): Result<void> => fail("refused", HELD_PATH_WORDS);
  const late = (): Result<void> => ({ ok: false, error: { code: "refused", message: `${REFUSED_FILE} ${HELD_LATE_WORDS}`, untilChanged: true } });
  /** The paths and link targets of the last list let through, and the values they were read for. */
  let clear: { readonly values: readonly string[]; readonly paths: ReadonlySet<string> } | undefined;
  /** Whether a path or a link's target of `meta` holds a held value: every one is read, PATHS_MS of them at a time with
   *  the event loop given back between, but for those read before for the same values. A value held meanwhile may be in
   *  one read already, so all are read again. A redactor that does not know its values can't say that: in one go. */
  const metaHolds = async (meta: FolderMeta): Promise<boolean> => {
    const paths = new Set([...Object.keys(meta.modes), ...Object.entries(meta.links).flat()]);
    for (;;) {
      const values = redact.heldValues?.();
      const same = (others: readonly string[] | undefined): boolean => values !== undefined && others?.length === values.length && values.every((value, n) => value === others[n]);
      const read = same(clear?.values) ? clear?.paths : undefined;
      let from = performance.now();
      for (const path of paths) {
        if (read?.has(path)) continue;
        if (cuts.path(path)) return true;
        if (values === undefined || performance.now() - from < PATHS_MS) continue;
        await new Promise((resolve) => setImmediate(resolve));
        from = performance.now();
      }
      if (values === undefined) return false;
      if (!same(redact.heldValues?.())) continue;
      clear = { values, paths };
      return false;
    }
  };
  const { putStream } = store;
  return {
    put: async (path, body) => {
      if (cuts.path(path)) return refused();
      const got = await pooled.data(body);
      if ("refused" in got) return got.late ? late() : fail("refused", `${REFUSED_FILE} ${got.refused}`);
      return store.put(path, typeof got.data === "string" ? Buffer.from(got.data, "utf8") : got.data);
    },
    // A file the sync streams (one larger than it hands whole): each piece read joined to the last bytes before it
    // (tailOf), so a value across two pieces is found; one that holds a value ends the stream, and nothing lands.
    ...(putStream === undefined
      ? {}
      : {
          putStream: async (path: string, size: number, chunks: AsyncIterable<Uint8Array>): Promise<Result<void>> => {
            if (cuts.path(path)) return refused();
            /** Why the stream was refused: a value found in it, or a check of a piece not made in time. */
            let held: string | undefined;
            async function* checked(): AsyncGenerator<Uint8Array> {
              let tail = Buffer.alloc(0);
              for await (const chunk of chunks) {
                const joined = Buffer.concat([tail, Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)]);
                const found = await pooled.holds(joined);
                if (found !== false) {
                  held = found === "late" ? HELD_LATE_WORDS : found === "unserved" ? HELD_UNSERVED_WORDS : HELD_STREAM_WORDS;
                  throw new WorkspaceError("REFUSED", `${REFUSED_FILE} ${held}`, { words: held });
                }
                tail = Buffer.from(joined.subarray(Math.max(0, joined.length - tailOf(redact))));
                yield chunk;
              }
            }
            const streamRefused = (words: string): Result<void> => words === HELD_LATE_WORDS ? late() : fail("refused", `${REFUSED_FILE} ${words}`);
            try {
              const got = await putStream.call(store, path, size, checked());
              return held ? streamRefused(held) : got;
            } catch (error) {
              if (held) return streamRefused(held);
              throw error;
            }
          },
        }),
    mkdir: async (path) => (cuts.path(path) ? refused() : store.mkdir(path)),
    remove: (path, type) => store.remove(path, type),
    meta: async (meta) => ((await metaHolds(meta)) ? refused() : store.meta(meta)),
    entries: (onPage) => store.entries(onPage),
    read: (path, size, signal) => store.read(path, size, signal),
    readMeta: (signal) => store.readMeta(signal),
  };
}
