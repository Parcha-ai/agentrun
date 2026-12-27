// The store's one SQLite connection, on a worker thread (design 2.2): node:sqlite is synchronous, so a commit that waits for
// the disk (a flush at FULL, or a write behind another process's lock) waits here, never on the event loop the runner's
// loops share. WAL with synchronous=NORMAL: a commit is durable against a process crash at once, and against a lost box
// only after the next FULL commit (flush). Every write starts BEGIN IMMEDIATE, so a write never upgrades a read lock and
// deadlocks another writer; busy_timeout covers another process's write in flight. Foreign keys and secure_delete are on.
//
// The messages (connection.ts sends them one at a time, in order):
//   open {file, busyTimeoutMs, owner}     the connection and its pragmas; `owner` also takes the store's owner lock (one
//                                         server per store file): an exclusive lock on `<file>.owner`, held until close,
//                                         let go by the OS when the process dies
//   exec {sql}                            SQL text, maybe several statements, no bindings
//   stmt {statement, mode, busyMs}        one statement: run, count (its changes), get (first row) or all. Outside a
//                                         transaction, a run or count is its own BEGIN IMMEDIATE transaction
//   write {statements, full, busyMs}      one transaction: BEGIN IMMEDIATE, each statement in order, COMMIT; `full` makes it
//                                         a FULL commit (flush). A statement's `expect` checks it changed a row; a miss
//                                         rolls the whole transaction back with its `miss` (fenced, or a final run)
//   begin {full, busyMs} / commit / rollback
//                                         an interactive transaction (connection.ts transaction()), its statements sent
//                                         as stmt, or as step (one statement, its changes and rows, its `expect` checked)
//                                         in between
//   checkpoint {busyMs}                   a WAL checkpoint (TRUNCATE) that waits `busyMs` at most for another connection's
//                                         reader or writer, not the connection's own busy wait: the requests queued behind
//                                         it never wait on it longer. Its result row (busy, log, checkpointed)
//   close
import { createHash } from "node:crypto";
import { chmodSync, closeSync, openSync } from "node:fs";
import { parentPort } from "node:worker_threads";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { inMemory } from "./memory.js";

export type Params = readonly SQLInputValue[];
/** What a statement that changes no row means: `fenced` (the claim's epoch is not the run's) or `final` (a final or unknown
 *  run). Carried back with the error so the main thread throws the typed one. */
export type Miss = { kind: "fenced"; runId: string; epoch: number } | { kind: "final"; runId: string };
export type Statement = { sql: string; params?: Params; expect?: Miss };
export type StatementResult = { changes: number; rows: Record<string, unknown>[] };
export type Mode = "run" | "count" | "get" | "all";
export type Request =
  | { op: "open"; file: string; busyTimeoutMs: number; owner: boolean }
  | { op: "exec"; sql: string }
  | { op: "stmt"; statement: Statement; mode: Mode; busyMs?: number }
  | { op: "write"; statements: readonly Statement[]; full?: boolean; busyMs?: number }
  | { op: "begin"; full?: boolean; read?: boolean; busyMs?: number }
  | { op: "step"; statement: Statement }
  | { op: "commit" }
  | { op: "rollback" }
  | { op: "checkpoint"; busyMs: number }
  | { op: "close" };
/** A WAL checkpoint's result: whether another connection held it back (`busy` 1), the log's frames, and those copied. */
export type CheckpointResult = { busy: number; log: number; checkpointed: number };
/** An error as the worker reports it: busy (the lock outlasted busy_timeout), constraint, miss (an expectation), owned
 *  (another server holds the store), closed, or sql (anything else). */
export type WorkerError =
  | { kind: "busy" | "sql" | "closed" | "owned"; message: string }
  /** `errcode`: SQLite's extended result code, which names the rule (CHECK, UNIQUE, PRIMARYKEY, FOREIGNKEY, NOTNULL). */
  | { kind: "constraint"; message: string; errcode: number }
  | { kind: "miss"; message: string; miss: Miss };
export type Reply = { id: number; ok: true; value: unknown } | { id: number; ok: false; error: WorkerError };

/** A statement's expectation failed: carried out of the transaction, which is rolled back. */
class MissError extends Error {
  readonly miss: Miss;
  constructor(miss: Miss) {
    super(miss.kind === "fenced" ? `run ${miss.runId}: the claim at epoch ${miss.epoch} is no longer the run's` : `run ${miss.runId} is final or unknown`);
    this.miss = miss;
  }
}
class OwnedError extends Error {}
class ClosedError extends Error {}

let db: DatabaseSync | undefined;
let owner: DatabaseSync | undefined;
const NORMAL = "PRAGMA synchronous = NORMAL";
const FULL = "PRAGMA synchronous = FULL";
/** The most bytes the WAL file keeps once a checkpoint has copied it back (PRAGMA journal_size_limit). */
const WAL_KEPT_BYTES = 16 * 1024 * 1024;
let inTx = false;
let txFull = false;

const opened = (): DatabaseSync => {
  if (!db) throw new ClosedError("the store is closed");
  return db;
};

/** Whether `sql` returns rows (a SELECT, or a write with RETURNING). */
const returnsRows = (sql: string): boolean => /^\s*(?:SELECT|WITH|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql);

function step(statement: Statement): StatementResult {
  const prepared = opened().prepare(statement.sql);
  const params = statement.params ?? [];
  let result: StatementResult;
  if (returnsRows(statement.sql)) {
    const rows = prepared.all(...params) as Record<string, unknown>[];
    result = { changes: rows.length, rows };
  } else {
    const run = prepared.run(...params);
    result = { changes: Number(run.changes), rows: [] };
  }
  if (statement.expect && result.changes === 0) throw new MissError(statement.expect);
  return result;
}

/** The connection's own busy wait (its open's busyTimeoutMs): what a begin given a shorter one goes back to. */
let busyTimeout = 0;

/** A transaction: BEGIN IMMEDIATE for a write; for `read`, a deferred one that takes no writer lock (one snapshot).
 *  `busyMs`: the most this begin waits for the database's write lock, when less than the connection's own busy wait is
 *  left (a `fromCall` transaction's deadline, or a wait sent again with its held-up time given back: connection.ts
 *  lockWait); the connection's own is set back after it. */
function begin(full: boolean, read = false, busyMs?: number): void {
  const conn = opened();
  if (full) conn.exec(FULL);
  const bounded = busyMs !== undefined && busyMs < busyTimeout;
  if (bounded) conn.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(busyMs))}`);
  try {
    conn.exec(read ? "BEGIN DEFERRED" : "BEGIN IMMEDIATE");
  } catch (error) {
    if (full) conn.exec(NORMAL);
    throw error;
  } finally {
    if (bounded) conn.exec(`PRAGMA busy_timeout = ${busyTimeout}`);
  }
  inTx = true;
  txFull = full;
}

function end(commit: boolean): void {
  const conn = opened();
  try {
    conn.exec(commit ? "COMMIT" : "ROLLBACK");
  } catch (error) {
    // A COMMIT that fails (a deferred foreign key, a full disk) leaves the transaction open in SQLite: roll it back
    // before clearing the state, or the next BEGIN IMMEDIATE fails, a transaction within a transaction, for good.
    if (commit) {
      try {
        conn.exec("ROLLBACK");
      } catch {
        // No transaction left open: SQLite already ended it.
      }
    }
    throw error;
  } finally {
    inTx = false;
    if (txFull) conn.exec(NORMAL);
    txFull = false;
  }
}

/** `work` inside its own BEGIN IMMEDIATE transaction when none is open (its begin waiting `busyMs` at most, as begin's);
 *  inside the open one otherwise. */
function written<T>(work: () => T, busyMs?: number): T {
  if (inTx) return work();
  begin(false, false, busyMs);
  try {
    const value = work();
    end(true);
    return value;
  } catch (error) {
    if (inTx) end(false);
    throw error;
  }
}

function errorOf(error: unknown): WorkerError {
  if (error instanceof MissError) return { kind: "miss", message: error.message, miss: error.miss };
  if (error instanceof OwnedError) return { kind: "owned", message: error.message };
  if (error instanceof ClosedError) return { kind: "closed", message: error.message };
  const e = error as { errcode?: number; message?: string };
  const message = String(e?.message ?? error);
  // SQLITE_BUSY (5) and SQLITE_LOCKED (6), with their extended codes in the high bytes.
  if (typeof e?.errcode === "number" && ((e.errcode & 0xff) === 5 || (e.errcode & 0xff) === 6)) return { kind: "busy", message };
  // SQLITE_CONSTRAINT (19).
  if (typeof e?.errcode === "number" && (e.errcode & 0xff) === 19) return { kind: "constraint", message, errcode: e.errcode };
  return { kind: "sql", message };
}

/** The store's owner lock: an exclusive lock on `<file>.owner` that a second owner cannot take. An in-memory database is
 *  this connection's own data, which no other server can open: it takes none (a lock file would be left in the working
 *  directory, named after no file). */
function takeOwnerLock(file: string): void {
  if (inMemory(file)) return;
  const lock = new DatabaseSync(`${file}.owner`);
  try {
    lock.exec("PRAGMA busy_timeout = 0");
    lock.exec("PRAGMA locking_mode = EXCLUSIVE");
    lock.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    lock.close();
    const e = error as { errcode?: number };
    if (typeof e?.errcode === "number" && ((e.errcode & 0xff) === 5 || (e.errcode & 0xff) === 6)) throw new OwnedError(`another server holds the store at ${file}`);
    throw error;
  }
  owner = lock;
}

/** The store's files, the server's alone (0600) whatever the umask: a run's process, a user of its own that may cross the
 *  data directory to its folders, opens none of them. The file is made 0600 before SQLite opens it, and SQLite makes its
 *  WAL and shared-memory files with the database file's mode; each one already there is set again (a store an earlier
 *  start made 0644). A file this process does not own (a runner's on the server's store) is left as it is. */
function keepPrivate(file: string, made: boolean): void {
  if (inMemory(file)) return;
  if (made) {
    try {
      closeSync(openSync(file, "a", 0o600));
    } catch {}
  }
  for (const each of [file, `${file}-wal`, `${file}-shm`, `${file}.owner`, `${file}.owner-journal`]) {
    try {
      chmodSync(each, 0o600);
    } catch {}
  }
}

function handle(request: Request): unknown {
  switch (request.op) {
    case "open": {
      if (request.owner) keepPrivate(request.file, true);
      if (request.owner) takeOwnerLock(request.file);
      db = new DatabaseSync(request.file);
      busyTimeout = Math.max(0, Math.floor(request.busyTimeoutMs));
      db.exec(`PRAGMA busy_timeout = ${busyTimeout}`);
      db.exec("PRAGMA journal_mode = WAL");
      if (request.owner) keepPrivate(request.file, false);
      db.exec(NORMAL);
      db.exec("PRAGMA foreign_keys = ON");
      // Every byte a write of this connection frees (a deleted row, an overwritten value, a freed page) is zeroed in the
      // page it writes, so a purge (or any delete) leaves no copy in the file's free space once the WAL is checkpointed
      // (packages/serve/src/store/sqlite/store.ts #purged). Per connection: the server's and each runner's, every one that writes, set here.
      db.exec("PRAGMA secure_delete = ON");
      db.exec(`PRAGMA journal_size_limit = ${WAL_KEPT_BYTES}`);
      // SQLITE.sha256Hex (dialect.ts): run here, so a text read for its digest never crosses to the caller's thread.
      db.function("agentrun_sha256_hex", { deterministic: true }, (text) => (text === null ? null : createHash("sha256").update(String(text), "utf8").digest("hex")));
      return null;
    }
    case "exec":
      opened().exec(request.sql);
      return null;
    case "stmt": {
      const { statement, mode } = request;
      if (mode === "get" || mode === "all") {
        const prepared = opened().prepare(statement.sql);
        return mode === "all" ? prepared.all(...(statement.params ?? [])) : (prepared.get(...(statement.params ?? [])) ?? null);
      }
      return written(() => step(statement).changes, request.busyMs);
    }
    case "write": {
      begin(request.full === true, false, request.busyMs);
      try {
        const results = request.statements.map(step);
        end(true);
        return results;
      } catch (error) {
        if (inTx) end(false);
        throw error;
      }
    }
    case "begin":
      begin(request.full === true, request.read === true, request.busyMs);
      return null;
    case "step":
      if (!inTx) throw new Error("a step outside a transaction");
      return step(request.statement);
    case "commit":
      end(true);
      return null;
    case "rollback":
      if (inTx) end(false);
      return null;
    case "checkpoint": {
      const conn = opened();
      conn.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(request.busyMs))}`);
      try {
        return conn.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() ?? null;
      } finally {
        conn.exec(`PRAGMA busy_timeout = ${busyTimeout}`);
      }
    }
    case "close": {
      if (inTx) end(false);
      db?.close();
      db = undefined;
      owner?.close();
      owner = undefined;
      return null;
    }
  }
}

/** The buffers of the BLOB values among `value`'s rows (a get's row or an all's rows), each a buffer of its own: handed to
 *  the server's thread with the reply, never copied (a journal record read as its bytes can be megabytes). */
function blobBuffers(value: unknown): ArrayBuffer[] {
  const rows = Array.isArray(value) ? value : value !== null && typeof value === "object" ? [value] : [];
  const buffers = new Set<ArrayBuffer>();
  for (const row of rows) {
    if (row === null || typeof row !== "object") continue;
    for (const cell of Object.values(row as Record<string, unknown>)) {
      // node:sqlite gives each BLOB a buffer of its own; one that is a view into a larger one is copied, as before.
      if (cell instanceof Uint8Array && cell.byteOffset === 0 && cell.buffer instanceof ArrayBuffer && cell.byteLength === cell.buffer.byteLength) buffers.add(cell.buffer);
    }
  }
  return [...buffers];
}

parentPort!.on("message", ({ id, request }: { id: number; request: Request }) => {
  let reply: Reply;
  try {
    reply = { id, ok: true, value: handle(request) };
  } catch (error) {
    reply = { id, ok: false, error: errorOf(error) };
  }
  parentPort!.postMessage(reply, reply.ok && request.op === "stmt" ? blobBuffers(reply.value) : []);
});
