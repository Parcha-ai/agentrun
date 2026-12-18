// The agent's own session store, mirrored into the session's records and given back to the next agent process. ACP has
// no hook before a paid request, so the mirror is taken at the points the adapter sees: after session/new, after each
// finished tool call, and at each turn's end. Written for AgentRun.
//  - Each file under the recipe's `state` paths is cut into pieces of STATE_PIECE bytes, each kept by its sha256 and
//    written once per session, whichever file or take holds it again; a file's record lists its pieces in order, or says
//    it was deleted. Only a file whose bytes changed since its last record is written again, and then only its new
//    pieces: a store that grows by appending (SQLite's WAL) costs a take what it wrote, never a whole copy. A file's
//    pieces and its record go in one batch, so a kill leaves the previous whole set. The record shape is this file's own:
//    a reader goes through stateFiles or restoreState.
//  - SQLite's shared-memory index (`*-shm`) is never mirrored: SQLite builds it again from the WAL when it opens the store.
//  - A SQLite store and its WAL (`X` and `X-wal`) are taken as one pair, while the agent writes them: the WAL is read
//    first, then the store, and the pair is kept only when the WAL's header (its salts and checkpoint sequence) is the
//    same after the store was read, so no WAL restart fell between the reads. A checkpoint in between writes the store
//    only with pages the WAL read holds, so replaying it on open gives the store as of that WAL. A pair still moving
//    after SQLITE_PAIR_TRIES reads is left as last recorded, said in the log, and taken again next time.
//  - The pair is then folded into one store (foldSqlite: the WAL's committed pages written over the store's, as SQLite's
//    reader sees them) and the store alone is recorded, as if its WAL were gone. A WAL holds every version of each page
//    written since its last checkpoint: an agent that writes the same rows again at each step (agy, its conversation
//    while a reply streams) grows it by megabytes a turn while the store barely changes, and recorded as it is, one
//    turn passed the budget. Folded, a take
//    costs the store's changed pieces (SQLITE_PIECE). A pair that does not fold is recorded as it was read. A WAL past
//    MAX_SQLITE_WAL is never read: its store is left as last recorded.
//  - A file whose name says it holds a credential (a token, a key, an auth or credentials file) is never mirrored, and the
//    recipe's own files (written fresh at every start) and the credentials it names (whatever their names) are not either.
//  - A session's mirror holds at most STATE_BUDGET bytes of records. A take that would pass it writes one record saying
//    so and the mirror stops: from then on a resume gives the agent no store, and it starts fresh with the conversation
//    so far (the adapter's path for an agent that cannot load its session). The journal stays bounded whatever the turns.
//  - The next process's HOME gets the newest record of each path back, before the agent starts.
//  - A host whose agent comes back on many claims of one run (a pane, parked and woken, or moved by a redeploy) marks
//    each claim's start with a base record (STATE_BASE): the budget and a drop count from the newest base, and a reader
//    that asks for the last good set (stateFiles' `lastGood`) gets the files as of the newest take before a drop, never
//    nothing. Its whole journal is bounded by a ceiling of its own (`runBudget`): past it the mirror stops for the run's
//    life, and says so once. Without a base the budget is the session's whole, as above.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import type { NativeJournal } from "@parcha/agentrun-kernel/process";

/** The journal stream that holds the agent's session store. */
export const STATE_STREAM = "acp.state";

/** One record of STATE_STREAM. Its shape is the mirror's own (stateFiles reads it). */
export type StateRecord = Readonly<Record<string, unknown>>;

/** A piece of a file's bytes, by its sha256 (base64 `data`): written once per session. */
interface PieceRecord { piece: string; data: string }
/** A file: its path in HOME, its sha256, and its pieces in order; or that it was deleted. */
type FileRecord = { path: string; sha256: string; pieces: string[]; deleted?: undefined } | { path: string; deleted: true };
/** The mirror passed its budget: `bytes` its records would have held, past `limit`. No file is restored after it, but for
 *  a reader that asks for the last good set. `run`: the ceiling of the run's whole journal (`runBudget`), which no base
 *  lifts. */
interface DroppedRecord { dropped: true; bytes: number; limit: number; run?: true }
/** A claim's start (a pane's): the budget and a drop count from the newest one. */
interface BaseRecord { base: true }
/** The record a host appends at a claim's start, before the claim's mirror is made (StateMirror counts from it). */
export const STATE_BASE: StateRecord = Object.freeze({ base: true } satisfies BaseRecord);

/** A file the mirror never takes: its name says it holds a credential. */
export const CREDENTIAL_FILE = /(^|[._-])(credentials?|tokens?|auth|secrets?|keyring|keychain|cookies?)([._-]|$)|\.(pem|key|p12)$/i;
/** The most bytes one file may have to be mirrored; a larger one is skipped, said in the log. */
export const MAX_STATE_FILE = 16 * 1024 * 1024;
/** The most bytes a SQLite WAL beside its store may have to be read and folded (foldSqlite); past it the store is left
 *  as last recorded, its WAL never read. */
export const MAX_SQLITE_WAL = 64 * 1024 * 1024;
/** The bytes of one piece of a mirrored file. Small enough that a take of a store that grows by appending costs little
 *  past what it wrote (its last piece again), large enough that a file's record stays short. */
export const STATE_PIECE = 64 * 1024;
/** The bytes of one piece of a SQLite store folded with its WAL (foldSqlite): four of its pages, at SQLite's default
 *  page size. Its pages change in place, its first at every commit, so a smaller piece costs a take the pages it
 *  changed rather than a STATE_PIECE around each. */
export const SQLITE_PIECE = 16 * 1024;
/** The most bytes a session's mirror records hold: a quarter of the run channel's frame (32 MiB), so a resume that reads
 *  them back always fits. */
export const STATE_BUDGET = 8 * 1024 * 1024;
/** What the run is told when its mirror passes the ceiling of the run's whole journal (`limit` bytes). */
export const stateCeilingPassed = (limit: number): string =>
  `The agent's session state passed this run's ${Number((limit / (1024 * 1024)).toFixed(2))} MiB of records, so it is kept no more: what the conversation does from here won't come back after the run parks or moves to another runner (a redeploy).`;
/** What the run is told when a claim's mirror (a base's) passes its budget (`limit` bytes): the files come back as of its
 *  last take before. */
export const stateClaimPassed = (limit: number): string =>
  `The agent's session state passed ${Number((limit / (1024 * 1024)).toFixed(2))} MiB since this runner took the run up, so it is kept no more until the run parks: if it parks or moves to another runner (a redeploy), the conversation comes back as it was before this point.`;
/** What the run is told when its mirror passes its budget (`limit` bytes, STATE_BUDGET unless a test's). */
export const stateBudgetPassed = (limit = STATE_BUDGET): string =>
  `The agent's session state passed ${Number((limit / (1024 * 1024)).toFixed(2))} MiB, so a resume starts it fresh with the conversation so far.`;

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
/** The bytes a record holds in the journal, as its JSON. */
const sizeOf = (record: unknown) => Buffer.byteLength(JSON.stringify(record));
const isPiece = (record: unknown): record is PieceRecord => typeof (record as PieceRecord)?.piece === "string" && typeof (record as PieceRecord).data === "string";
const isDropped = (record: unknown): record is DroppedRecord => (record as DroppedRecord)?.dropped === true;
const isBase = (record: unknown): record is BaseRecord => (record as BaseRecord)?.base === true;
/** The records since the newest base (all of them, when there is none). */
const sinceBase = (records: readonly unknown[]): readonly unknown[] => records.slice(records.findLastIndex(isBase) + 1);
/** SQLite's shared-memory index beside a WAL store: built again from the WAL at open, never mirrored. */
const SHARED_MEMORY = /-shm$/;
/** A SQLite store's WAL, beside its store (`X-wal` beside `X`). */
const WAL = /-wal$/;
/** The bytes of a WAL's header that a restart changes: its checkpoint sequence and both salts (SQLite's WAL format). */
const WAL_HEADER = 32;
/** How many times a store and its WAL are read again for a pair no restart fell between. */
export const SQLITE_PAIR_TRIES = 5;

/** A store and its WAL (`db`, `wal`: absolute paths) read as one pair (the module's head): the WAL first, then the store,
 *  then the WAL's header again, which must be the bytes the WAL read began with. Undefined when it kept moving for
 *  `tries` reads, or one of them is gone. `read`: how a file is read (readFileSync; a test's own). */
export function readSqlitePair(db: string, wal: string, tries = SQLITE_PAIR_TRIES, read: (path: string) => Buffer = (path) => readFileSync(path)): { db: Buffer; wal: Buffer } | undefined {
  for (let attempt = 0; attempt < tries; attempt++) {
    const walBytes = unlessGone(() => read(wal));
    const dbBytes = unlessGone(() => read(db));
    if (walBytes === undefined || dbBytes === undefined) return undefined;
    const header = unlessGone(() => read(wal).subarray(0, WAL_HEADER));
    if (header !== undefined && header.equals(walBytes.subarray(0, WAL_HEADER))) return { db: dbBytes, wal: walBytes };
  }
  return undefined;
}

/** A WAL's magic number (SQLite's WAL format): its low bit says its checksums read big-endian words. */
const WAL_MAGIC = 0x377f0682;
/** The first bytes of every SQLite store (SQLite's file format). */
const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "latin1");
/** The bytes of a WAL frame's header, before its page. */
const WAL_FRAME_HEADER = 24;

/** SQLite's WAL checksum of `bytes` (a multiple of 8 long) from `s0`, `s1`: its words big- or little-endian. */
function walChecksum(bytes: Buffer, bigEndian: boolean, s0: number, s1: number): [number, number] {
  for (let at = 0; at + 8 <= bytes.length; at += 8) {
    const x0 = bigEndian ? bytes.readUInt32BE(at) : bytes.readUInt32LE(at);
    const x1 = bigEndian ? bytes.readUInt32BE(at + 4) : bytes.readUInt32LE(at + 4);
    s0 = (s0 + x0 + s1) >>> 0;
    s1 = (s1 + x1 + s0) >>> 0;
  }
  return [s0, s1];
}

/** A store and its WAL as read together (readSqlitePair) made one store, as SQLite's own reader sees it: each page of the
 *  WAL's frames up to its last valid commit written over the store's, the store cut or grown to the size that commit
 *  gives (SQLite's WAL format). A frame counts only while its salts are the header's and its checksum follows the
 *  frame before it, so a torn or stale tail is left out, as SQLite leaves it out. The store as it was when the WAL holds
 *  no commit (or no valid header); undefined when the store is not SQLite's (nor empty beside a WAL), or the two do not
 *  make a store (a page size the store does not have) or
 *  it would be past MAX_STATE_FILE, and the caller then keeps the pair. Nothing is opened or written: no SQLite runs on the agent's files. */
export function foldSqlite(db: Buffer, wal: Buffer): Buffer | undefined {
  // Only a SQLite store folds: `X` and `X-wal` of any other format are files like any other, both kept.
  if (db.length > 0 && !db.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER)) return undefined;
  const magic = wal.length >= WAL_HEADER ? wal.readUInt32BE(0) : 0;
  const isWal = (magic & ~1) >>> 0 === WAL_MAGIC;
  // A store with no WAL SQLite would read is the store; with no store either, nothing says they are SQLite's.
  if (!isWal) return db.length > 0 || wal.length === 0 ? db : undefined;
  const bigEndian = (magic & 1) === 1;
  const pageSize = wal.readUInt32BE(8);
  if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) return undefined;
  if (db.length % pageSize !== 0) return undefined;
  let [s0, s1] = walChecksum(wal.subarray(0, 24), bigEndian, 0, 0);
  if (s0 !== wal.readUInt32BE(24) || s1 !== wal.readUInt32BE(28)) return db;
  const salt1 = wal.readUInt32BE(16);
  const salt2 = wal.readUInt32BE(20);
  // Each page's newest frame up to the last commit, and the store's size in pages that commit gives.
  const pages = new Map<number, number>();
  let pending = new Map<number, number>();
  let size: number | undefined;
  for (let at = WAL_HEADER; at + WAL_FRAME_HEADER + pageSize <= wal.length; at += WAL_FRAME_HEADER + pageSize) {
    if (wal.readUInt32BE(at + 8) !== salt1 || wal.readUInt32BE(at + 12) !== salt2) break;
    [s0, s1] = walChecksum(wal.subarray(at, at + 8), bigEndian, s0, s1);
    [s0, s1] = walChecksum(wal.subarray(at + WAL_FRAME_HEADER, at + WAL_FRAME_HEADER + pageSize), bigEndian, s0, s1);
    if (s0 !== wal.readUInt32BE(at + 16) || s1 !== wal.readUInt32BE(at + 20)) break;
    const page = wal.readUInt32BE(at);
    if (page === 0) break;
    pending.set(page, at + WAL_FRAME_HEADER);
    const commit = wal.readUInt32BE(at + 4);
    if (commit !== 0) {
      for (const [n, from] of pending) pages.set(n, from);
      pending = new Map();
      size = commit;
    }
  }
  if (size === undefined) return db;
  // The size is the agent's file's word: a store past the most one file may be is never made.
  if (size * pageSize > MAX_STATE_FILE) return undefined;
  const out = Buffer.alloc(size * pageSize);
  db.copy(out, 0, 0, Math.min(db.length, out.length));
  for (const [page, from] of pages) if (page <= size) wal.copy(out, (page - 1) * pageSize, from, from + pageSize);
  return out;
}

/** A file past MAX_SQLITE_WAL, refused before it is read (boundedRead). */
class TooLarge extends Error {}

/** A store's or WAL's bytes, read only when the file is within MAX_SQLITE_WAL: one past it is refused (TooLarge),
 *  never read whole. */
function boundedRead(path: string): Buffer {
  if (statSync(path).size > MAX_SQLITE_WAL) throw new TooLarge(path);
  return readFileSync(path);
}

/** A file or directory the agent removed (or replaced with a file) while the walk read it: gone, never an error. */
const gone = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException)?.code ?? "");

/** `read()`, or undefined when what it reads is gone. Any other error is thrown: the mirror says nothing it did not read. */
function unlessGone<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    if (gone(error)) return undefined;
    throw error;
  }
}

/** Whether `path` (in HOME, POSIX separators) is one of `skip` or inside one of them. */
const skipped = (path: string, skip: ReadonlySet<string>): boolean => skip.has(path) || [...skip].some((each) => path.startsWith(`${each}/`));

/** Every file under `paths` in `home`, by its path in HOME (POSIX separators). A link is never followed: a state path
 *  whose directories in HOME include one (the agent made `.agent/store` a link out of HOME) is skipped whole, and a link
 *  inside the walk is neither a file nor a directory. */
function filesUnder(home: string, paths: readonly string[], skip: ReadonlySet<string>, log: (message: string, fields?: Record<string, unknown>) => void, over = new Set<string>()): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const visit = (absolute: string) => {
    const stat = unlessGone(() => lstatSync(absolute));
    if (!stat) return;
    const path = relative(home, absolute).split(sep).join("/");
    if (stat.isDirectory()) {
      for (const name of (unlessGone(() => readdirSync(absolute)) ?? []).sort()) visit(join(absolute, name));
      return;
    }
    const name = path.split("/").at(-1) ?? "";
    if (!stat.isFile() || skipped(path, skip) || CREDENTIAL_FILE.test(name) || SHARED_MEMORY.test(name)) return;
    // A WAL is measured once folded into its store (StateMirror.take), what is recorded being the store; read, it is
    // bounded by MAX_SQLITE_WAL, and one past that is never read: `over` names it.
    if (WAL.test(name) && stat.size > MAX_STATE_FILE) {
      if (stat.size > MAX_SQLITE_WAL) {
        over.add(path);
        return;
      }
    } else if (stat.size > MAX_STATE_FILE) {
      log("acp: a state file too large to mirror was skipped", { path, bytes: stat.size });
      return;
    }
    // A directory on the way swapped for a link after the check below: the file's own resolved path says so.
    const real = unlessGone(() => realpathSync(absolute));
    if (!real) return;
    if (!realHome || !real.startsWith(realHome + sep)) {
      log("acp: a state file outside HOME was skipped", { path });
      return;
    }
    const bytes = unlessGone(() => readFileSync(absolute));
    if (bytes) out.set(path, bytes);
  };
  const realHome = unlessGone(() => realpathSync(home));
  /** Whether each directory between HOME and the state path's last part is a directory of HOME's own, not a link. */
  const withinHome = (parts: readonly string[]) => {
    let at = home;
    for (const part of parts.slice(0, -1)) {
      at = join(at, part);
      const stat = unlessGone(() => lstatSync(at));
      if (!stat) return true; // Not there: the walk finds nothing under it.
      if (!stat.isDirectory()) return false;
    }
    return true;
  };
  for (const path of paths) {
    const parts = path.split(/[\\/]/).filter(Boolean);
    if (!withinHome(parts)) {
      log("acp: a state path that leaves HOME through a link was skipped", { path });
      continue;
    }
    visit(join(home, ...parts));
  }
  return out;
}

/** The newest record of each path, as the records hold them: a file's pieces, or its deletion. */
function foldFiles(records: readonly unknown[]): Map<string, { sha256: string; pieces: string[] }> {
  const out = new Map<string, { sha256: string; pieces: string[] }>();
  for (const record of records as readonly Partial<{ path: unknown; sha256: unknown; pieces: unknown; deleted: unknown }>[]) {
    if (!record || typeof record.path !== "string") continue;
    if (record.deleted === true) out.delete(record.path);
    else if (typeof record.sha256 === "string" && Array.isArray(record.pieces) && record.pieces.every((piece) => typeof piece === "string")) out.set(record.path, { sha256: record.sha256, pieces: record.pieces as string[] });
  }
  return out;
}

/** Whether the records say the mirror passed its budget: then they restore nothing (but the last good set, when asked).
 *  Counted from the newest base; the run's ceiling, wherever it was passed. */
export const stateDropped = (records: readonly StateRecord[]): boolean =>
  sinceBase(records).some(isDropped) || records.some((record) => isDropped(record) && record.run === true);

/** The files the records give back, by their path in HOME: the newest record of each, made whole from its pieces. None
 *  once the mirror passed its budget (its newest takes were never written), unless `lastGood`: then the files as of the
 *  newest take the journal holds, each take written whole or not at all, so the set is one the agent had. A file a
 *  piece of which is missing, or whose bytes do not match its sha256, is left out: never a file the agent did not write. */
export function stateFiles(records: readonly StateRecord[], { lastGood = false }: { readonly lastGood?: boolean } = {}): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  if (!lastGood && stateDropped(records)) return out;
  const pieces = new Map<string, string>();
  for (const record of records) if (isPiece(record)) pieces.set(record.piece, record.data);
  for (const [path, record] of foldFiles(records)) {
    if (path.split("/").includes("..")) continue;
    const parts = record.pieces.map((digest) => pieces.get(digest));
    if (!parts.every((part): part is string => part !== undefined)) continue;
    const bytes = Buffer.concat(parts.map((part) => Buffer.from(part, "base64")));
    if (sha(bytes) === record.sha256) out.set(path, bytes);
  }
  return out;
}

/** Write the mirrored files back into `home` (`lastGood`: as stateFiles'). */
export function restoreState(home: string, records: readonly StateRecord[], options: { readonly lastGood?: boolean } = {}): void {
  for (const [path, bytes] of stateFiles(records, options)) {
    const file = join(home, ...path.split("/"));
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, bytes, { mode: 0o600 });
  }
}

/** The mirror of one agent process's HOME: what changed since the records' newest, appended to `journal`. */
export class StateMirror {
  private known = new Map<string, string>();
  /** The pieces the session's records hold already. */
  private readonly pieces = new Set<string>();
  /** The bytes the session's mirror records hold since the newest base. */
  private spent = 0;
  /** The bytes all of the records hold, every base's included: held to `runBudget`. */
  private runSpent = 0;
  /** The mirror passed its budget: it takes nothing more. */
  private dropped: boolean;
  /** Each store's last fold (foldSqlite), by the sha256 of the pair it was made from: a pair unchanged since is not
   *  folded again. */
  private readonly folds = new Map<string, { from: string; store: Buffer }>();

  constructor(
    private readonly home: string,
    private readonly paths: readonly string[],
    /** Paths in HOME never mirrored, each a file or a folder: the recipe's own files (written at every start) and the
     *  credentials it names. */
    private readonly skip: ReadonlySet<string>,
    records: readonly StateRecord[],
    private readonly log: (message: string, fields?: Record<string, unknown>) => void = () => {},
    /** Says to the run, in words, that the mirror passed its budget (once, when it does). */
    private readonly say: (words: string) => void = () => {},
    private readonly budget = STATE_BUDGET,
    /** The most bytes the records may hold across every base (a pane's run, claim after claim). None: no ceiling past
     *  `budget`, which then holds the whole of them when there is no base. */
    private readonly runBudget?: number,
  ) {
    this.dropped = stateDropped(records);
    for (const record of records) {
      this.runSpent += sizeOf(record);
      if (isPiece(record)) this.pieces.add(record.piece);
    }
    for (const record of sinceBase(records)) this.spent += sizeOf(record);
    for (const [path, record] of foldFiles(records)) this.known.set(path, record.sha256);
  }

  /** The store `path` and its WAL as one store (foldSqlite), or undefined when they do not fold. */
  private fold(path: string, pair: { db: Buffer; wal: Buffer }): Buffer | undefined {
    const from = createHash("sha256").update(pair.db).update(pair.wal).digest("hex");
    const last = this.folds.get(path);
    if (last?.from === from) return last.store;
    const store = foldSqlite(pair.db, pair.wal);
    if (!store) this.log("acp: a SQLite store and its WAL do not make one store; the pair is mirrored as read", { path });
    if (store) this.folds.set(path, { from, store });
    else this.folds.delete(path);
    return store;
  }

  /** Append what changed to `journal` (the caller flushes): a run's NativeJournal, or anything that takes records in
   *  order (a pane's loop, which appends them to its run's journal itself). Returns how many records it appended. */
  take(journal: Pick<NativeJournal, "append">, stream = STATE_STREAM): number {
    if (this.paths.length === 0 || this.dropped) return 0;
    const over = new Set<string>();
    const now = filesUnder(this.home, this.paths, this.skip, this.log, over);
    // Each store with its WAL, read again as one pair; one that kept moving is left as last recorded (`held`).
    const held = new Set<string>();
    const folded = new Set<string>();
    // A store whose WAL is past MAX_SQLITE_WAL: left as last recorded, never a store without the WAL it needs.
    for (const walPath of over) {
      const dbPath = walPath.replace(WAL, "");
      if (now.has(dbPath)) held.add(dbPath).add(walPath);
      this.log("acp: a SQLite WAL too large to read was skipped; its store is left as last recorded", { path: walPath });
    }
    for (const walPath of [...now.keys()].filter((path) => WAL.test(path))) {
      const dbPath = walPath.replace(WAL, "");
      if (!now.has(dbPath)) {
        // A WAL without its store is a file like any other, under the same bound.
        if ((now.get(walPath)?.length ?? 0) > MAX_STATE_FILE) {
          this.log("acp: a state file too large to mirror was skipped", { path: walPath, bytes: now.get(walPath)?.length });
          now.delete(walPath);
        }
        continue;
      }
      let pair: { db: Buffer; wal: Buffer } | undefined;
      try {
        pair = readSqlitePair(join(this.home, ...dbPath.split("/")), join(this.home, ...walPath.split("/")), SQLITE_PAIR_TRIES, boundedRead);
      } catch (error) {
        if (!(error instanceof TooLarge)) throw error;
        held.add(dbPath).add(walPath);
        this.log("acp: a SQLite WAL too large to read was skipped; its store is left as last recorded", { path: walPath });
        continue;
      }
      const store = pair && this.fold(dbPath, pair);
      if (pair && store && store.length <= MAX_STATE_FILE) {
        now.set(dbPath, store);
        now.delete(walPath);
        folded.add(dbPath);
      } else if (pair && !store && pair.wal.length <= MAX_STATE_FILE) {
        now.set(dbPath, pair.db);
        now.set(walPath, pair.wal);
      } else if (pair) {
        // Too large to mirror, folded or not: left as last recorded, never a store without the WAL it needs.
        held.add(dbPath).add(walPath);
        this.log("acp: a SQLite store too large to mirror is left as last recorded", { path: dbPath, bytes: (store ?? pair.wal).length });
      } else {
        held.add(dbPath).add(walPath);
        this.log("acp: a SQLite store kept changing while it was read; it is taken again next time", { path: dbPath });
      }
    }
    // The take's records, written only once all of them are known to fit: one batch, never part of a take.
    const records: (PieceRecord | FileRecord)[] = [];
    const known = new Map(this.known);
    const pieces = new Set<string>();
    for (const [path, bytes] of now) {
      if (held.has(path)) continue;
      const digest = sha(bytes);
      if (known.get(path) === digest) continue;
      const list: string[] = [];
      const size = folded.has(path) ? SQLITE_PIECE : STATE_PIECE;
      for (let at = 0; at < bytes.length; at += size) {
        const part = bytes.subarray(at, at + size);
        const piece = sha(part);
        list.push(piece);
        if (this.pieces.has(piece) || pieces.has(piece)) continue;
        pieces.add(piece);
        records.push({ piece, data: part.toString("base64") });
      }
      records.push({ path, sha256: digest, pieces: list });
      known.set(path, digest);
    }
    for (const path of [...known.keys()]) {
      if (now.has(path) || held.has(path)) continue;
      records.push({ path, deleted: true });
      known.delete(path);
    }
    if (records.length === 0) return 0;
    const bytes = records.reduce((sum, record) => sum + sizeOf(record), 0);
    if (this.runBudget !== undefined && this.runSpent + bytes > this.runBudget) {
      const dropped: DroppedRecord = { dropped: true, bytes: this.runSpent + bytes, limit: this.runBudget, run: true };
      journal.append(stream, dropped);
      this.spent += sizeOf(dropped);
      this.runSpent += sizeOf(dropped);
      this.dropped = true;
      this.log("acp: the agent's session state passed the ceiling of the run's records; it is mirrored no more for the run's life", { bytes: dropped.bytes, limit: this.runBudget });
      this.say(stateCeilingPassed(this.runBudget));
      return 1;
    }
    if (this.spent + bytes > this.budget) {
      const dropped: DroppedRecord = { dropped: true, bytes: this.spent + bytes, limit: this.budget };
      journal.append(stream, dropped);
      this.spent += sizeOf(dropped);
      this.runSpent += sizeOf(dropped);
      this.dropped = true;
      // With a ceiling (a pane's run, claim after claim), a reader takes the last good set back (stateFiles' lastGood).
      this.log(this.runBudget === undefined ? "acp: the agent's session state passed the mirror's budget; it is mirrored no more, and a resume starts fresh" : "acp: the agent's session state passed the claim's budget; it is mirrored no more until the next claim, which gets the last good set", { bytes: dropped.bytes, limit: this.budget });
      this.say(this.runBudget === undefined ? stateBudgetPassed(this.budget) : stateClaimPassed(this.budget));
      return 1;
    }
    for (const record of records) journal.append(stream, record);
    this.spent += bytes;
    this.runSpent += bytes;
    for (const piece of pieces) this.pieces.add(piece);
    this.known = known;
    return records.length;
  }
}
