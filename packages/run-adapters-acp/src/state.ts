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
//    costs the store's changed pieces (SQLITE_PIECE, a pane's PANE_SQLITE_PIECE). A pair that does not fold is recorded as it was read. A WAL past
//    MAX_SQLITE_WAL is never read.
//  - A file too large to mirror gives an ACP session up, as past its budget: its older copy would open without what was
//    said last. A pane's is left as last recorded.
//  - A file whose name says it holds a credential (a token, a key, an auth or credentials file) is never mirrored, and the
//    recipe's own files (written fresh at every start) and the credentials it names (whatever their names) are not either.
//  - A take writes at most STATE_BUDGET bytes of records, a session's mirror holds at most STATE_SESSION_BUDGET, and a
//    run's, over all its sessions, STATE_RUN_CEILING. A take that would pass one of them writes one record saying so and the mirror stops: from then on a resume gives the agent no store, and it starts fresh with the conversation
//    so far (the adapter's path for an agent that cannot load its session). The journal stays bounded whatever the turns.
//  - The next process's HOME gets the newest record of each path back, before the agent starts.
//  - A host whose agent comes back on many claims of one run (a pane, parked and woken, or moved by a redeploy) marks
//    each claim's start with a base record (STATE_BASE): the budget and a drop count from the newest base, and a reader
//    that asks for the last good set (stateFiles' `lastGood`) gets the files as of the newest take before a drop, never
//    nothing. Its whole journal is bounded by a ceiling of its own (`runBudget`): past it the mirror stops for the run's
//    life, and says so once. Without a base the budget is the session's whole, as above.
//  - An agent that starts fresh because its mirror was given up is kept again: a base goes in as the first record of a
//    take of its new session (StateMirror.take, `anew`), or not at all, so the next message loads that session.
//  - An ACP session's records are written in two shorter forms once the plain ones would pass STATE_BUDGET, where an
//    engine from before these forms gives the session up: a piece packed (`packed`), and a file's list told as what
//    changed in it (`from`). The record that says so (ShortRecord) reads to such an engine as given up, so it never loads
//    part of a session; here it counts so only when the run's last session is another one, opened by such an engine.
//    A session that would pass its own budget is told whole again after a new base, while the run's ceiling has room.
//    Before the newest base the shorter forms count for nothing (counted), and the take that wrote it told every file
//    again: such an engine, which counts from the base too, reads the same files after it as this one.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import type { NativeJournal } from "@parcha/agentrun-kernel/process";

/** The journal stream that holds the agent's session store. */
export const STATE_STREAM = "acp.state";

/** One record of STATE_STREAM. Its shape is the mirror's own (stateFiles reads it). */
export type StateRecord = Readonly<Record<string, unknown>>;

/** A piece of a file's bytes, by its sha256 (base64 `data`): written once per session. */
interface PieceRecord { piece: string; data: string }
/** The same, its bytes deflated (raw, base64). */
interface PackedRecord { piece: string; packed: string }
/** A file: its path in HOME, its sha256, and its pieces in order; or that it was deleted. */
type FileRecord = { path: string; sha256: string; pieces: string[]; deleted?: undefined } | { path: string; deleted: true };
/** A file whose list is told as what changed in it: the first `length` pieces of the list whose file was `from` (its
 *  sha256), each of `set` put at its place. */
type ChangedRecord = { path: string; sha256: string; from: string; length: number; set: [at: number, piece: string][] };
/** A file as the records tell it: its sha256, its pieces in order, and how many records in a row told only changes. */
interface FileList { sha256: string; pieces: readonly string[]; changes: number }
/** A file the next take tells whole, or says is gone, whatever its bytes. */
const UNTOLD: FileList = Object.freeze({ sha256: "", pieces: [], changes: 0 });
/** The mirror passed its budget: `bytes` its records would have held, past `limit`. No file is restored after it, but for
 *  a reader that asks for the last good set. `run`: the ceiling of the run's whole journal (`runBudget`), which no base
 *  lifts. */
interface DroppedRecord { dropped: true; bytes: number; limit: number; run?: true }
/** From here the session named `short` is recorded in the shorter forms: given up, to an engine that does not read them. */
interface ShortRecord { dropped: true; bytes: number; limit: number; short: string }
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
/** The bytes of one piece of a SQLite store folded with its WAL (foldSqlite): one page, at SQLite's default page size.
 *  Its pages change in place, scattered over the store at every commit, so a larger piece costs a take the unchanged pages
 *  around each changed one. */
export const SQLITE_PIECE = 4 * 1024;
/** The same in a pane's records: four pages. Each of its pieces is a record of its own that every read of the run on the
 *  server passes, where a session's stand many in one, so smaller ones cost the server more memory than they save. */
export const PANE_SQLITE_PIECE = 16 * 1024;
/** The most bytes the records of one take hold, and those of a pane's claim: a quarter of the run channel's frame
 *  (32 MiB), so what one step writes always crosses it. The first copy of a session that follows one given up is the one
 *  take that may hold more, up to its session's budget (half a frame). */
export const STATE_BUDGET = 8 * 1024 * 1024;
/** The most bytes one session's mirror records hold: half of STATE_RUN_CEILING, so the session a run opens after this is
 *  passed is kept too, and the messages after it load that one. */
export const STATE_SESSION_BUDGET = 16 * 1024 * 1024;
/** The most bytes a run's mirror records hold, over all its takes and sessions: past it the mirror stops for the run's
 *  life. What bounds it is the memory of a run's process, which holds them all: the journal is read a page at a time,
 *  never in one frame. */
export const STATE_RUN_CEILING = 32 * 1024 * 1024;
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
/** What the run is told when one take of its mirror passes `limit` bytes (STATE_BUDGET). */
export const stateStepPassed = (limit = STATE_BUDGET): string =>
  `The agent's session state grew by more than ${Number((limit / (1024 * 1024)).toFixed(2))} MiB in one step, so a resume starts it fresh with the conversation so far.`;
/** What the run is told, once, when its mirror passes the ceiling of the whole run: no later session is kept. */
export const stateRunFull = "This conversation has grown too long for all of it to be kept. From here on, each message starts from a shortened copy of it: its first message and the newest ones. A new conversation remembers more and costs less.";
/** What the run is told at each start of an agent whose state passed its budget: it has no session to go on with. */
export const stateRestarted = "The agent's own session had grown past what is kept, so it starts fresh with the conversation so far, its long messages and results cut short.";

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
/** The bytes a record holds in the journal, as its JSON. */
const sizeOf = (record: unknown) => Buffer.byteLength(JSON.stringify(record));
const sizesOf = (records: readonly unknown[]) => records.reduce<number>((sum, record) => sum + sizeOf(record), 0);
const isPiece = (record: unknown): record is PieceRecord | PackedRecord =>
  typeof (record as PieceRecord)?.piece === "string" && (typeof (record as PieceRecord).data === "string" || typeof (record as PackedRecord).packed === "string");
/** A piece's bytes, or undefined for a packed one that does not unpack to a piece. */
function bytesOf(record: PieceRecord | PackedRecord): Buffer | undefined {
  if ("data" in record) return Buffer.from(record.data, "base64");
  try {
    return inflateRawSync(Buffer.from(record.packed, "base64"), { maxOutputLength: STATE_PIECE });
  } catch {
    return undefined;
  }
}
const isShort = (record: unknown): record is ShortRecord => typeof (record as ShortRecord)?.short === "string";
const isDropped = (record: unknown): record is DroppedRecord => (record as DroppedRecord)?.dropped === true && !isShort(record);
const isBase = (record: unknown): record is BaseRecord => (record as BaseRecord)?.base === true;
/** The records since the newest base (all of them, when there is none). */
const sinceBase = (records: readonly unknown[]): readonly unknown[] => records.slice(records.findLastIndex(isBase) + 1);
/** The session the records are in the shorter forms for, or undefined while they are in the plain ones. */
const shortFor = (records: readonly unknown[]): string | undefined => sinceBase(records).findLast(isShort)?.short;
/** The records as a reader counts them: those in the shorter forms only since the newest base. */
const counted = <T>(records: readonly T[]): readonly T[] => {
  const base = records.findLastIndex(isBase);
  return records.filter((record, at) => at > base || !(isShort(record) || typeof (record as PackedRecord | null)?.packed === "string" || typeof (record as ChangedRecord | null)?.from === "string"));
};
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
 *  inside the walk is neither a file nor a directory. `over`: the WALs past MAX_SQLITE_WAL, and `left`: the
 *  other files too large to read, each with its size. */
function filesUnder(home: string, paths: readonly string[], skip: ReadonlySet<string>, log: (message: string, fields?: Record<string, unknown>) => void, over = new Map<string, number>(), left = new Map<string, number>()): Map<string, Buffer> {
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
        over.set(path, stat.size);
        return;
      }
    } else if (stat.size > MAX_STATE_FILE) {
      log("acp: a state file too large to mirror was skipped", { path, bytes: stat.size });
      left.set(path, stat.size);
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

/** `before` with a record's changes made, or undefined where they do not make a list. */
function changedList(before: readonly string[], { length, set }: Partial<ChangedRecord>): string[] | undefined {
  if (!Number.isSafeInteger(length) || length! < 0 || length! > MAX_STATE_FILE / SQLITE_PIECE || !Array.isArray(set)) return undefined;
  const list: unknown[] = Array.from({ length: length! }, (_, at) => before[at]);
  for (const each of set) {
    if (!Array.isArray(each) || !Number.isSafeInteger(each[0]) || each[0] < 0 || each[0] >= length!) return undefined;
    list[each[0]] = each[1];
  }
  return list.every((piece): piece is string => typeof piece === "string") ? list : undefined;
}

/** How many times in a row a file's list is told as what changed in it, before the whole list is told again. */
export const STATE_CHANGES_MOST = 20;

/** The newest record of each path, as the records hold them: a file's pieces, or its deletion. `changes`: how many
 *  records in a row told only what changed in its list. `broken`: the paths whose
 *  newest record tells changes to a list the records do not hold (one before it was lost). A change told twice is one. */
function foldFiles(records: readonly unknown[]): { files: Map<string, FileList>; broken: Set<string> } {
  const files = new Map<string, FileList>();
  const broken = new Set<string>();
  for (const record of counted(records) as readonly Partial<{ path: unknown; sha256: unknown; pieces: unknown; deleted: unknown; from: unknown }>[]) {
    if (!record || typeof record.path !== "string") continue;
    const { path, sha256 } = record;
    if (record.deleted === true) {
      files.delete(path);
      broken.delete(path);
    } else if (typeof sha256 !== "string") continue;
    else if (Array.isArray(record.pieces) && record.pieces.every((piece) => typeof piece === "string")) {
      files.set(path, { sha256, pieces: record.pieces as string[], changes: 0 });
      broken.delete(path);
    } else if (typeof record.from === "string") {
      const before = files.get(path);
      if (before?.sha256 === sha256) continue;
      const pieces = before?.sha256 === record.from ? changedList(before.pieces, record as Partial<ChangedRecord>) : undefined;
      if (pieces) files.set(path, { sha256, pieces, changes: before!.changes + 1 });
      else {
        files.delete(path);
        broken.add(path);
      }
    }
  }
  return { files, broken };
}

/** Whether a bound was passed: the budget since the newest base, or the run's ceiling, wherever that was. Or the records
 *  since then are of another session than `session`, the run's last: an engine that could not read them opened that one. */
const boundPassed = (records: readonly StateRecord[], session?: string): boolean =>
  sinceBase(records).some(isDropped) || stateRunEnded(records) || (session !== undefined && (shortFor(records) ?? session) !== session);

/** Whether the records say the mirror passed its budget: then they restore nothing (but the last good set, when asked).
 *  Counted from the newest base; the run's ceiling, wherever it was passed. Said too of records that lost a change to a
 *  file's list: what they still hold is of more than one time, and is given back in no case. */
export const stateDropped = (records: readonly StateRecord[], session?: string): boolean => boundPassed(records, session) || foldFiles(records).broken.size > 0;

/** Whether the records say the run's ceiling was passed: no session after it is kept. */
export const stateRunEnded = (records: readonly StateRecord[]): boolean => records.some((record) => isDropped(record) && record.run === true);

/** The files the records give back, by their path in HOME: the newest record of each, made whole from its pieces. None
 *  once the mirror passed its budget (its newest takes were never written), unless `lastGood`: then the files as of the
 *  newest take the journal holds, each take written whole or not at all, so the set is one the agent had. A file a
 *  piece of which is missing, or whose bytes do not match its sha256, is left out: never a file the agent did not write. */
export function stateFiles(records: readonly StateRecord[], { lastGood = false }: { readonly lastGood?: boolean } = {}): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const { files, broken } = foldFiles(records);
  if (broken.size > 0 || (!lastGood && boundPassed(records))) return out;
  const pieces = new Map<string, PieceRecord | PackedRecord>();
  for (const record of counted(records)) if (isPiece(record)) pieces.set(record.piece, record);
  for (const [path, record] of files) {
    if (path.split("/").includes("..")) continue;
    const parts = record.pieces.map((digest) => (pieces.has(digest) ? bytesOf(pieces.get(digest)!) : undefined));
    if (!parts.every((part): part is Buffer => part !== undefined)) continue;
    const bytes = Buffer.concat(parts);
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
  private known = new Map<string, FileList>();
  /** The session whose records are in the shorter forms from here on (ShortRecord). */
  private short: string | undefined;
  /** The pieces the records hold already, in the plain form. */
  private readonly pieces = new Set<string>();
  /** Those they hold packed, since the newest base. */
  private packed = new Set<string>();
  /** The bytes the session's mirror records hold since the newest base. */
  private spent = 0;
  /** The bytes all of the records hold, every base's included: held to `runBudget`. */
  private runSpent = 0;
  /** The mirror passed its budget: it takes nothing more. */
  private dropped: boolean;
  /** The run's ceiling was passed: no base lifts it. */
  private ended: boolean;
  /** Each store's last fold (foldSqlite), by the sha256 of the pair it was made from: a pair unchanged since is not
   *  folded again. */
  private readonly folds = new Map<string, { from: string; store: Buffer }>();

  constructor(
    private readonly home: string,
    private readonly paths: readonly string[],
    /** Paths in HOME never mirrored, each a file or a folder: the recipe's own files (written at every start), the
     *  credentials it names, and what the agent makes again from the rest (its `rebuilt`). */
    private readonly skip: ReadonlySet<string>,
    records: readonly StateRecord[],
    private readonly log: (message: string, fields?: Record<string, unknown>) => void = () => {},
    /** Says to the run, in words, that the mirror passed its budget (once, when it does). */
    private readonly say: (words: string) => void = () => {},
    private readonly budget = STATE_BUDGET,
    /** The most bytes the records may hold across every base (a pane's run, claim after claim). None: no ceiling past
     *  `budget`, which then holds the whole of them when there is no base. */
    private readonly runBudget?: number,
    /** Whether a resume past either bound starts the agent fresh, and the words say so (an ACP session); else it gets
     *  the last good set back (a pane). */
    private readonly startsFresh = runBudget === undefined,
    /** The run's last session, as its records name it: what the records hold is another's when ShortRecord names another. */
    session?: string,
  ) {
    const { files, broken } = foldFiles(records);
    // A list that lost a change starts an ACP session fresh; a pane's mirror writes the file whole again.
    this.dropped = boundPassed(records, session) || (this.startsFresh && broken.size > 0);
    this.ended = stateRunEnded(records);
    this.short = shortFor(records);
    for (const record of records) {
      this.runSpent += sizeOf(record);
    }
    for (const record of counted(records)) if (isPiece(record)) ("data" in record ? this.pieces : this.packed).add(record.piece);
    for (const record of sinceBase(records)) this.spent += sizeOf(record);
    for (const [path, record] of files) this.known.set(path, record);
    // Known by no sha256: its next take writes it whole, or says it is gone.
    for (const path of broken) this.known.set(path, UNTOLD);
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

  /** What changed in `now` since the newest records, as records: each new piece, then its file; a file gone, deleted.
   *  `short`: in the shorter forms. `whole`: after a new base, so every file is told, its pieces from the plain ones the
   *  records hold. Nothing of the mirror is changed: the caller keeps `known`, `plain` and `packed` once written. */
  private changed(now: ReadonlyMap<string, Buffer>, held: ReadonlySet<string>, folded: ReadonlySet<string>, short: boolean, whole: boolean): { records: StateRecord[]; known: Map<string, FileList>; plain: Set<string>; packed: Set<string> } {
    const records: StateRecord[] = [];
    const known = new Map<string, FileList>(whole ? [...this.known.keys()].map((path) => [path, UNTOLD]) : this.known);
    const plain = new Set<string>();
    const packed = new Set<string>(whole ? [] : this.packed);
    for (const [path, bytes] of now) {
      if (held.has(path)) continue;
      const sha256 = sha(bytes);
      const before = known.get(path);
      if (before?.sha256 === sha256) continue;
      const list: string[] = [];
      const size = !folded.has(path) ? STATE_PIECE : this.startsFresh ? SQLITE_PIECE : PANE_SQLITE_PIECE;
      for (let at = 0; at < bytes.length; at += size) {
        const part = bytes.subarray(at, at + size);
        const piece = sha(part);
        list.push(piece);
        if (this.pieces.has(piece) || plain.has(piece) || packed.has(piece)) continue;
        const small = short ? deflateRawSync(part) : undefined;
        const fits = small !== undefined && small.length < part.length;
        (fits ? packed : plain).add(piece);
        records.push(fits ? { piece, packed: small.toString("base64") } : { piece, data: part.toString("base64") });
      }
      const full = { path, sha256, pieces: list };
      const told = short && before?.sha256 && before.changes < STATE_CHANGES_MOST ? { path, sha256, from: before.sha256, length: list.length, set: list.flatMap((piece, at) => (piece === before.pieces[at] ? [] : [[at, piece]])) } : undefined;
      const changes = told && sizeOf(told) < sizeOf(full) ? told : undefined;
      records.push(changes ?? full);
      known.set(path, { sha256, pieces: list, changes: changes ? before!.changes + 1 : 0 });
    }
    for (const path of [...known.keys()]) {
      if (now.has(path) || held.has(path)) continue;
      records.push({ path, deleted: true });
      known.delete(path);
    }
    return { records, known, plain, packed };
  }

  /** Whether the newest take was written with no store left for the next one to take because it kept changing. What was
   *  too large to mirror stays as last recorded and is not waited for: it may be so at every take. */
  settled = false;

  /** Append what changed to `journal` (the caller flushes): a run's NativeJournal, or anything that takes records in
   *  order (a pane's loop, which appends them to its run's journal itself). Returns how many records it appended.
   *  `anew`: a mirror that was given up takes the agent's new session, its budget counted from here: a base, then every
   *  file of it, and the old one's deleted. All of that or nothing: a take that is not whole leaves the mirror given up.
   *  `session`: the agent's session, whose records may go on in the shorter forms. Without it they never do. */
  take(journal: Pick<NativeJournal, "append">, stream = STATE_STREAM, anew = false, session?: string): number {
    this.settled = this.paths.length === 0;
    const again = this.dropped && anew && !this.ended;
    if (this.paths.length === 0 || (this.dropped && !again)) return 0;
    const over = new Map<string, number>();
    const left = new Map<string, number>();
    const now = filesUnder(this.home, this.paths, this.skip, this.log, over, left);
    // Each store with its WAL, read again as one pair; one that kept moving is left as last recorded (`held`).
    const held = new Set<string>();
    let moving = false;
    const folded = new Set<string>();
    // A store whose WAL is past MAX_SQLITE_WAL: never a store without the WAL it needs.
    for (const [walPath, size] of over) {
      const dbPath = walPath.replace(WAL, "");
      if (now.has(dbPath)) held.add(dbPath).add(walPath);
      left.set(walPath, size);
      this.log("acp: a SQLite WAL too large to read was skipped", { path: walPath });
    }
    for (const walPath of [...now.keys()].filter((path) => WAL.test(path))) {
      const dbPath = walPath.replace(WAL, "");
      // Its store is too large to mirror: never the WAL without it.
      if (left.has(dbPath)) {
        held.add(walPath);
        continue;
      }
      if (!now.has(dbPath)) {
        // A WAL without its store is a file like any other, under the same bound.
        if ((now.get(walPath)?.length ?? 0) > MAX_STATE_FILE) {
          this.log("acp: a state file too large to mirror was skipped", { path: walPath, bytes: now.get(walPath)?.length });
          left.set(walPath, now.get(walPath)!.length);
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
        left.set(walPath, MAX_SQLITE_WAL + 1);
        this.log("acp: a SQLite WAL too large to read was skipped", { path: walPath });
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
        // Too large to mirror, folded or not: never a store without the WAL it needs.
        held.add(dbPath).add(walPath);
        left.set(dbPath, (store ?? pair.wal).length);
        this.log("acp: a SQLite store too large to mirror was skipped", { path: dbPath, bytes: (store ?? pair.wal).length });
      } else {
        held.add(dbPath).add(walPath);
        moving = true;
        this.log("acp: a SQLite store kept changing while it was read; it is taken again next time", { path: dbPath });
      }
    }
    const whole = held.size === 0 && left.size === 0;
    if (again && !whole) return 0;
    // `paths` are where the agent keeps its sessions. One a file of which is too large to mirror could only be opened
    // without what was said last, or not at all: it is given up, and the next start is told the conversation. A pane
    // keeps the copies it has.
    const [large] = left;
    if (large && this.startsFresh) {
      const dropped: DroppedRecord = { dropped: true, bytes: large[1], limit: MAX_STATE_FILE };
      journal.append(stream, dropped);
      this.spent += sizeOf(dropped);
      this.runSpent += sizeOf(dropped);
      this.dropped = true;
      this.log("acp: a file of the agent's session is too large to mirror; it is mirrored no more, and a resume starts fresh", { path: large[0], bytes: large[1], limit: MAX_STATE_FILE });
      this.say(stateBudgetPassed(MAX_STATE_FILE));
      return 1;
    }
    // A session whose store kept moving is taken whole the next time, never its other files alone: whoever reads the
    // records takes any copy for the session as it was then.
    if (moving && this.startsFresh) return 0;
    for (const path of left.keys()) held.add(path);
    // A session this engine opened after that one: named, or the next start would take its records for another's.
    const renamed = this.short !== undefined && session !== undefined && this.short !== session;
    // The take's records, written only once all of them are known to fit: one batch, never part of a take. `base`: after
    // a new one, every file whole.
    const told = (base: boolean) => {
      let short = base ? undefined : this.short;
      let part = this.changed(now, held, folded, short !== undefined, base);
      const spent = base ? 0 : this.spent;
      let bytes = sizesOf(part.records);
      if (this.startsFresh && session !== undefined && ((renamed && !base) || (short === undefined && spent + bytes > STATE_BUDGET))) {
        // Past what an engine that reads only the plain forms keeps: this take, and those after it, in the shorter ones.
        if (short === undefined) part = this.changed(now, held, folded, true, base);
        part.records.unshift({ dropped: true, bytes: spent + bytes, limit: STATE_BUDGET, short: session } satisfies ShortRecord);
        short = session;
      }
      if (base) part.records.unshift(STATE_BASE);
      bytes = sizesOf(part.records);
      return { ...part, short, spent, bytes };
    };
    let part = told(again);
    if (part.records.length === 0) {
      this.settled = !moving;
      return 0;
    }
    // A session about to pass its budget, most of it copies its store has since written over: told whole after a new base,
    // where that wins at least half the budget and the run's ceiling has room, it goes on.
    if (!again && whole && this.startsFresh && this.runBudget !== undefined && session !== undefined && part.bytes <= STATE_BUDGET && part.spent + part.bytes > this.budget) {
      const anewed = told(true);
      if (anewed.bytes <= this.budget / 2 && this.runSpent + anewed.bytes <= this.runBudget) part = anewed;
    }
    const { records, known, plain, packed, short, spent, bytes } = part;
    if (this.runBudget !== undefined && this.runSpent + bytes > this.runBudget) {
      const dropped: DroppedRecord = { dropped: true, bytes: this.runSpent + bytes, limit: this.runBudget, run: true };
      journal.append(stream, dropped);
      this.spent += sizeOf(dropped);
      this.runSpent += sizeOf(dropped);
      this.dropped = this.ended = true;
      this.log("acp: the agent's session state passed the ceiling of the run's records; it is mirrored no more for the run's life", { bytes: dropped.bytes, limit: this.runBudget });
      this.say(this.startsFresh ? stateRunFull : stateCeilingPassed(this.runBudget));
      return 1;
    }
    // A new session's first copy holds all its first message did, taken whole once that ended: as much as a session's may.
    const step = !again && bytes > STATE_BUDGET;
    if (step || spent + bytes > this.budget) {
      if (again) return 0;
      const dropped: DroppedRecord = { dropped: true, bytes: step ? bytes : spent + bytes, limit: step ? STATE_BUDGET : this.budget };
      journal.append(stream, dropped);
      this.spent += sizeOf(dropped);
      this.runSpent += sizeOf(dropped);
      this.dropped = true;
      // With a ceiling (a pane's run, claim after claim), a reader takes the last good set back (stateFiles' lastGood).
      this.log(this.startsFresh ? "acp: the agent's session state passed the mirror's budget; it is mirrored no more, and a resume starts fresh" : "acp: the agent's session state passed the claim's budget; it is mirrored no more until the next claim, which gets the last good set", { bytes: dropped.bytes, limit: dropped.limit });
      this.say(!this.startsFresh ? stateClaimPassed(this.budget) : step ? stateStepPassed() : stateBudgetPassed(this.budget));
      return 1;
    }
    for (const record of records) journal.append(stream, record);
    this.spent = spent + bytes;
    this.runSpent += bytes;
    this.dropped = false;
    this.short = short;
    this.settled = !moving;
    for (const piece of plain) this.pieces.add(piece);
    this.packed = packed;
    this.known = known;
    return records.length;
  }
}
