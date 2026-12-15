// The main thread's side of the store's one connection (worker.ts). It is a Chord SqliteDatabase
// (@earendil-works/chord/sqlite: exec, run, runCounted, get, all, transaction, close), the shape pi's SqliteStorage takes,
// so the journal (store/journal) runs on it as written. Every call is a message to the worker, answered in order, on one
// queue: a call starts when the one before it has answered, and a transaction holds every other call until it commits or
// rolls back. Errors come back typed: Fenced, RunFinal, StoreBusy, StoreConstraint, StoreClosed, StoreOwned.
import { realpathSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { runnableDeadline } from "../deadline.js";
import { cleanText, type Dialect, SQLITE } from "../dialect.js";
import { inMemory } from "./memory.js";
import { ONE_ANSWER_INDEX } from "../schema.js";
import { AnswerTaken, type ConstraintRule, Fenced, RunFinal, StoreBusy, StoreClosed, StoreConstraint, StoreDeadline, StoreOwned, StoreWorkerLost } from "../store.js";
import type { CheckpointResult, Mode, Params, Reply, Request, Statement, StatementResult, WorkerError } from "./worker.js";
import { serveFile } from "../../serve-file.js";

export type { Params, Statement, StatementResult } from "./worker.js";

/** How long a transaction may stay open (it holds every other call of the process) before it is rolled back. */
export const DEFAULT_TRANSACTION_DEADLINE_MS = 10_000;
/** How long a connection waits for another process's lock on the store file by default (its open's busyTimeoutMs). */
export const DEFAULT_BUSY_TIMEOUT_MS = 10_000;
/** A lease transaction's whole bound from its call (TransactionOptions.lease): the wait for the write lock, its statements
 *  and its commit. As Postgres's LEASE_DEADLINE_MS: a renew that cannot land in it has failed before the runner's next
 *  tick, with the lease's margin still ahead. */
export const SQLITE_LEASE_DEADLINE_MS = 8_000;
/** The interactive transactions open in this process, on any of its connections: each with where it was opened and when
 *  it began. A transaction's StoreDeadline, and a begin's StoreBusy, name them in their stack (never their message, which
 *  an answer may carry), so a log says who held the store: the deadline's own transaction, or another of this process's
 *  (an in-process runner's) holding the lock a begin waited on. `where`: its database (Connection.where), so a wait for
 *  the write lock knows a holder of this process on the same database (lockWait). */
const OPEN = new Set<{ readonly opened: Error; readonly began: number; readonly where: string }>();
/** The interactive transactions of this process whose begin is with its worker, not yet answered: each on its database
 *  (`where`). Such a begin may hold the write lock already, its answer waiting for the event loop, and after a hold-up
 *  the answers of two workers come back in no set order, so a wait that ran out then can be read before that begin's
 *  answer adds it to OPEN (lockWait). */
const BEGINNING = new Set<{ readonly where: string }>();
/** How many interactive transactions of this process have ended on each database (`where`), counted once the worker has
 *  answered their commit or rollback. A wait whose busy answer is read after a holder of this process let go (its
 *  commit's answer read first: two workers' answers come back in no set order) finds it in neither set, yet that holder
 *  held the lock through the wait: the count moved since the wait was sent says so (lockWait). */
const ENDED = new Map<string, number>();

/** `opened`'s frames: where a transaction was asked for, without the Error line itself. */
const framesOf = (opened: Error): string => (opened.stack ?? "").split("\n").slice(1).join("\n");

/** `error` with its stack naming who held the store: `opened` (its own transaction's opener, when it has one), and every
 *  other transaction open in this process with its age. */
export function holderNamed<E extends Error>(error: E, { opened }: { opened?: Error } = {}): E {
  const lines: string[] = [];
  if (opened) lines.push(`  the transaction was opened at:\n${framesOf(opened)}`);
  const now = Date.now();
  const others = [...OPEN].filter((open) => open.opened !== opened);
  if (others.length) lines.push(`  other transactions open in this process:\n${others.map((open) => `  open ${now - open.began} ms, opened at:\n${framesOf(open.opened)}`).join("\n")}`);
  if (lines.length) error.stack = `${error.stack ?? `${error.name}: ${error.message}`}\n${lines.join("\n")}`;
  return error;
}

/** A value SQLite takes or gives back (Chord's SqliteValue). */
export type SqliteValue = null | number | bigint | string | Uint8Array;
/** Chord's SqliteExecutor: what a database and a transaction handle both do. */
export interface SqliteExecutor {
  exec(sql: string): Promise<void>;
  run(sql: string, ...params: SqliteValue[]): Promise<void>;
  runCounted(sql: string, ...params: SqliteValue[]): Promise<number>;
  get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined>;
  all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]>;
}
/** Chord's SqliteDatabase. */
export interface SqliteDatabase extends SqliteExecutor {
  transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}
/** A transaction's handle: Chord's executor, and step() for one statement with its result (changes and rows), whose
 *  `expect` (a fence, a final run) rolls the transaction back when it changes no row. */
export interface Tx extends SqliteExecutor {
  step(statement: Statement): Promise<StatementResult>;
  /** Postgres only: sends a statement whose answer the transaction needs only to have succeeded (no `expect`: refused).
   *  The callback may return before it is answered: the COMMIT is sent behind it (one round trip for both), and the
   *  transaction resolves only once it and the COMMIT have answered. If it failed, nothing of the transaction landed and
   *  the transaction rejects with its error. Its own promise settles with its answer. SQLite has none: there each
   *  statement is awaited (its worker is in this process). */
  later?(statement: Statement): Promise<StatementResult>;
  /** What this database's SQL says differently, and its locks (store/dialect.ts). */
  readonly dialect: Dialect;
}

/** A transaction's options: `full`, a durable commit (as flush); `read`, one snapshot that only reads; `deadlineMs`, how
 *  long it may stay open before it is rolled back (StoreDeadline). */
export interface TransactionOptions {
  readonly full?: boolean;
  readonly read?: boolean;
  readonly deadlineMs?: number;
  /** The deadline counts from the call, not from the begin: the wait behind this connection's queue, for the database's
   *  write lock, the statements and the commit all fit in it. Past it, it is never begun; reached before its commit, it
   *  is rolled back. Rejects StoreDeadline either way, nothing of it written. */
  readonly fromCall?: boolean;
  /** A claim's renew: on Postgres it runs on the store's own lease connection, never waiting for a client behind the pool's
   *  other work (a runner's loops' commits), so a busy runner still renews within its lease, and all of it, connect to
   *  commit, within 8 s of its call (LEASE_DEADLINE_MS, from the call whatever `fromCall` says), so a renew on a
   *  connection gone silent has failed before the runner's next tick, which renews on a fresh one. On SQLite it runs on a
   *  second connection to the same file (Connection's lease connection), never behind this connection's queue: it waits
   *  only for the write that holds the database's lock when it is asked, not for a read, and the calls queued here wait
   *  for it; all of it within SQLITE_LEASE_DEADLINE_MS of its call. An in-memory database has one connection: there it
   *  takes its turn. */
  readonly lease?: boolean;
  /** A commit that is durable against this process's crash once it returns, and against the database's own crash only
   *  from the next durable commit on (a flush, or any commit not lazy): SQLite's every commit at synchronous=NORMAL, which
   *  this changes nothing on; on Postgres the transaction's `synchronous_commit = off`, so its COMMIT does not wait for
   *  the WAL's fsync. Its rows are seen by every other session once it returns, as any commit's. A database crash loses
   *  only lazy commits after the last durable one, in commit order: the WAL is one sequence, replayed as a prefix. Never
   *  with `full`. */
  readonly lazy?: boolean;
}

/** The store's connection as its shared domain code (store.ts here, run-patch.ts, packages/serve/src/store/journal/storage.ts) uses it, whichever
 *  database is under it: this file's Connection on SQLite, packages/serve/src/store/postgres/connection.ts on Postgres. Statements take `?`
 *  parameters; a statement's `expect` (a fence, a final run) rolls its transaction back when it changes no row. */
export interface StoreConnection {
  readonly dialect: Dialect;
  /** Where this connection's data is (Store.where): an identity two connections to the same data share and two to
   *  different data never do. SQLite: "sqlite:" and the database file's real path, or "sqlite:memory:<n>" for each
   *  in-memory database. A database server's: its kind, host, database and schema, never a user, a password or any
   *  credential. An in-process key only: never printed in a log line, an error or an answer. */
  readonly where: string;
  get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined>;
  all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]>;
  /** One write transaction of fixed statements, in order; `full`: a durable commit. */
  write(statements: readonly Statement[], options?: { full?: boolean }): Promise<StatementResult[]>;
  /** A transaction the callback steps through its handle; it commits when the callback resolves, rolls back when it
   *  rejects. */
  transaction<T>(callback: (transaction: Tx) => Promise<T>, options?: TransactionOptions): Promise<T>;
  /** Postgres alone: statements each on its own (autocommit) on the lease connection, bounded together by the wall clock
   *  from the call (PgConnection.leaseAll), so a claim renew is one round trip that a hold of this process's event loop
   *  after it was sent can't roll back. SQLite has none: its renew is a transaction on its own lease connection. */
  leaseAll?<T extends object>(statements: readonly { readonly sql: string; readonly params: readonly SqliteValue[] }[], deadlineMs?: number): Promise<T[][]>;
  close(): Promise<void>;
  /** A database other processes share (Postgres): tells them run `runId` was just committed queued. A hint, after the
   *  commit, never the write's failure. SQLite has none: a runner in another process finds the run at its poll. */
  notifyQueued?(runId: string): void;
  /** Calls `listener` with each run id told queued (notifyQueued) by any process; answers the unsubscribe. */
  listenQueued?(listener: (runId: string) => void): () => void;
}

/** A statement's text parameters as the store writes text (dialect.ts cleanText: no NUL), on both stores alike. */
const cleaned = (params: readonly SqliteValue[] | undefined): Params => (params ?? []).map((value) => (typeof value === "string" ? cleanText(value) : value)) as Params;
const cleanStatement = (statement: Statement): Statement => ({ ...statement, params: cleaned(statement.params as readonly SqliteValue[] | undefined) });

/** SQLite's extended constraint codes, by the rule they name. */
const RULES: Record<number, ConstraintRule> = { 275: "check", 2067: "unique", 1555: "unique", 787: "foreign_key", 1299: "not_null" };

/** Which rule refused a row, from SQLite's extended code; for a duplicate, its table and columns, which SQLite reports
 *  only in its message ("UNIQUE constraint failed: t.a, t.b"), or the index's name for an index on an expression
 *  ("UNIQUE constraint failed: index 'commands_one_answer'"): read here, in the SQLite adapter alone. */
function constraintOf(errcode: number, message: string): { rule?: ConstraintRule; unique?: { table: string; columns: string[] }; index?: string } {
  const rule = RULES[errcode];
  if (rule !== "unique") return rule ? { rule } : {};
  const index = /UNIQUE constraint failed: index '([^']+)'$/.exec(message)?.[1];
  if (index) return { rule, index };
  const named = /UNIQUE constraint failed: (.+)$/.exec(message)?.[1]?.split(", ").map((part) => part.split("."));
  if (!named?.length || named.some((part) => part.length !== 2) || new Set(named.map(([table]) => table)).size !== 1) return { rule };
  return { rule, unique: { table: named[0]![0]!, columns: named.map(([, column]) => column!) } };
}

function typed(error: WorkerError): Error {
  switch (error.kind) {
    case "miss":
      return error.miss.kind === "fenced" ? new Fenced(error.miss.runId, error.miss.epoch) : new RunFinal(error.miss.runId);
    case "busy":
      return new StoreBusy(`the store stayed locked past its busy wait: ${error.message}`);
    case "constraint": {
      const refused = constraintOf(error.errcode, error.message);
      // A second answer to one approval (the one-answer index): the answer written first stands.
      if (refused.rule === "unique" && refused.index === ONE_ANSWER_INDEX) return new AnswerTaken(error.message, refused.index);
      return new StoreConstraint(error.message, refused);
    }
    case "closed":
      return new StoreClosed();
    case "owned":
      return new StoreOwned(error.message);
    default:
      return new Error(`the store's SQLite: ${error.message}`);
  }
}

/** In-memory databases opened in this process: each is its own data, so each gets its own `where`. */
let memoryDatabases = 0;

/** A SQLite database's identity (StoreConnection.where): its file's real path, so two connections to one file (two roles,
 *  a path given two ways) share it; an in-memory database is its own data, never another's. */
function whereOf(file: string): string {
  if (inMemory(file)) return `sqlite:memory:${++memoryDatabases}`;
  return `sqlite:${realpathSync(file)}`;
}

/** The flags the store's worker is given when this process was started with `--input-type` (`node --input-type=module -e
 *  '…'`, as a test or a server's own `--` command may be): this process's less those that apply only to its command-line
 *  code (`--input-type`, `-e`/`--eval` and `-p`/`--print` with their code). A worker from a file inherits --input-type
 *  and refuses it ("--input-type can only be used with string input via --eval"), so such a process would have no
 *  worker. Undefined otherwise, `-e` alone included (the launcher's `node -e`): the worker then inherits this process's
 *  flags as Node gives them, which leaves out what a worker may not take. A list given to Worker is checked flag by flag
 *  and a process-wide one refused, so a runner the launcher starts with `--max-semi-space-size=4 -e` would have no store
 *  if it were given one. */
export function workerExecArgv(given: readonly string[]): string[] | undefined {
  if (!given.some((flag) => flag.startsWith("--input-type"))) return undefined;
  const out: string[] = [];
  for (let i = 0; i < given.length; i++) {
    const flag = given[i]!;
    if (flag.startsWith("--input-type")) continue;
    if (flag === "-e" || flag === "--eval" || flag === "-p" || flag === "--print") {
      i++;
      continue;
    }
    if (flag.startsWith("--eval=") || flag.startsWith("--print=")) continue;
    out.push(flag);
  }
  return out;
}

export class Connection implements SqliteDatabase, StoreConnection {
  readonly dialect: Dialect = SQLITE;
  #where = "";
  get where(): string {
    return this.#where;
  }
  readonly #worker: Worker;
  #next = 1;
  readonly #waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  /** The tail of the queue: each call chains on it. */
  #tail: Promise<unknown> = Promise.resolve();
  #closed = false;
  /** Set when the store itself ends the worker (close), so its exit is no loss. */
  #closing = false;
  /** The worker's failure or exit: every call after it is refused with it. */
  #lost: StoreWorkerLost | undefined;
  /** The connection's own wait for another process's write lock (its open's busyTimeoutMs). */
  #busyTimeoutMs = 0;
  /** The file it opened, which its lease connection opens too. */
  #file = "";
  /** Its lease connection (TransactionOptions.lease), opened at the first lease transaction; undefined when none is open
   *  (an open that failed is tried again at the next). */
  #lease: Promise<Connection | undefined> | undefined;
  /** This is a lease connection: its own lease transactions run on it. */
  #isLease = false;
  /** The lease transactions under way on the lease connection: the next call of this connection's queue waits for them,
   *  so the lease connection takes the write lock as soon as the one holding it lets go. */
  readonly #leasing = new Set<Promise<unknown>>();

  private constructor(worker: Worker) {
    this.#worker = worker;
    worker.on("message", (reply: Reply) => {
      const waiter = this.#waiting.get(reply.id);
      if (!waiter) return;
      this.#waiting.delete(reply.id);
      if (this.#waiting.size === 0) worker.unref();
      if (reply.ok) waiter.resolve(reply.value);
      else waiter.reject(typed(reply.error));
    });
    // A worker that fails or exits answers nothing more: every call waiting is refused, and so is every call after it,
    // never posted to a dead worker to wait forever.
    const lost = (why: string) => {
      if (this.#lost || this.#closing) return;
      this.#lost = new StoreWorkerLost(why);
      for (const waiter of this.#waiting.values()) waiter.reject(this.#lost);
      this.#waiting.clear();
    };
    worker.on("error", (error) => lost(`failed: ${error.message}`));
    worker.on("exit", (code) => lost(`exited (code ${code})`));
    // An idle worker never holds the process open by itself (the runner's own work does); a call waiting for its answer
    // does, so a process whose only work is the store's does not end with that work in flight.
    worker.unref();
  }

  /** The worker thread under `connection`: for tests that play a worker crash. */
  static workerOf(connection: Connection): Worker {
    return connection.#worker;
  }

  /** Starts the worker and opens `file` in it; `owner` takes the store's owner lock too (StoreOwned when another holds it). */
  static async open(file: string, { busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS, owner = false }: { busyTimeoutMs?: number; owner?: boolean } = {}): Promise<Connection> {
    const execArgv = workerExecArgv(process.execArgv);
    const worker = new Worker(serveFile("dist/store/sqlite/worker.js"), execArgv ? { execArgv } : {});
    const connection = new Connection(worker);
    try {
      await connection.#send({ op: "open", file, busyTimeoutMs, owner });
      connection.#busyTimeoutMs = busyTimeoutMs;
      connection.#file = file;
      // Opened, the file exists: its real path names it.
      connection.#where = whereOf(file);
    } catch (error) {
      await worker.terminate();
      throw error;
    }
    return connection;
  }

  /** A message straight to the worker, outside the queue: only the queue's own steps call it. */
  #send(request: Request): Promise<unknown> {
    if (this.#lost) return Promise.reject(this.#lost);
    const id = this.#next++;
    return new Promise((resolve, reject) => {
      this.#waiting.set(id, { resolve, reject });
      this.#worker.ref();
      this.#worker.postMessage({ id, request });
    });
  }

  /** Runs `work` when every call queued before it has answered, and no lease transaction is under way (#leasing). */
  #queued<T>(work: () => Promise<T>): Promise<T> {
    if (this.#lost) return Promise.reject(this.#lost);
    if (this.#closed) return Promise.reject(new StoreClosed());
    const turn = async () => {
      while (this.#leasing.size > 0) await Promise.allSettled([...this.#leasing]);
      return work();
    };
    const run = this.#tail.then(turn, turn);
    this.#tail = run.catch(() => undefined);
    return run;
  }

  /** The lease connection: a second connection to this one's file, with its busy wait, opened once. Undefined when it
   *  cannot open (the lease transaction then takes its turn here). */
  #leaseConnection(): Promise<Connection | undefined> {
    this.#lease ??= Connection.open(this.#file, { busyTimeoutMs: this.#busyTimeoutMs }).then(
      (lease) => {
        lease.#isLease = true;
        return lease;
      },
      () => {
        this.#lease = undefined;
        return undefined;
      },
    );
    return this.#lease.then((lease) => {
      // A lease connection whose worker was lost is let go, and a fresh one opened.
      if (lease === undefined || lease.#lost === undefined) return lease;
      this.#lease = undefined;
      return this.#leaseConnection();
    });
  }

  /** A lease transaction (TransactionOptions.lease) on the lease connection, all of it within SQLITE_LEASE_DEADLINE_MS
   *  (or its own shorter deadline) of its call: the lease connection's open, the wait for the lock, its statements and
   *  its commit. An open still not answered then rejects StoreDeadline, nothing written, and lets this connection's queue
   *  go on; an open that failed sends it to this connection's queue under the same deadline. */
  async #onLease<T>(callback: (transaction: Tx) => Promise<T>, options: TransactionOptions): Promise<T> {
    if (this.#lost) throw this.#lost;
    if (this.#closed) throw new StoreClosed();
    const deadlineMs = Math.min(options.deadlineMs ?? SQLITE_LEASE_DEADLINE_MS, SQLITE_LEASE_DEADLINE_MS);
    const until = Date.now() + deadlineMs;
    const opened = new Error("a store transaction");
    // This connection's queue waits from the call, the lease connection's first open included: a claim queued here after
    // the renew never takes the lock first.
    let settle!: () => void;
    const leasing = new Promise<void>((resolve) => (settle = resolve));
    this.#leasing.add(leasing);
    const done = () => {
      this.#leasing.delete(leasing);
      settle();
    };
    let openTimer: NodeJS.Timeout | undefined;
    try {
      const lease = await Promise.race([
        this.#leaseConnection(),
        new Promise<never>((_, reject) => {
          openTimer = setTimeout(() => reject(holderNamed(new StoreDeadline(deadlineMs, `the store's lease connection was not open ${deadlineMs} ms after the renew was asked, so nothing of it was written`), { opened })), Math.max(0, until - Date.now()));
        }),
      ]);
      const on = lease && !this.#closed ? lease : this;
      if (on === this) done();
      return await on.#transaction(callback, { ...options, lease: false, deadlineMs }, until, opened);
    } finally {
      clearTimeout(openTimer);
      done();
    }
  }

  #stmt(sql: string, params: readonly SqliteValue[], mode: Mode, busyMs?: number): Promise<unknown> {
    return this.#send({ op: "stmt", statement: { sql, params: cleaned(params) }, mode, ...(busyMs !== undefined ? { busyMs } : {}) });
  }

  /** `send`, a request that takes the database's write lock (a transaction's begin, a write, a statement outside a
   *  transaction), given how long it may wait for it (`busyMs`; undefined, the connection's own busy wait). A wait that
   *  ran out on a transaction of this process on the same database (another of its connections: the server's and its
   *  in-process runner's) while this process was held up (its event loop held by other work, the machine holding it) is
   *  sent again, with the held-up time given back: that holder's statements wait for the same event loop, and its deadline
   *  counts only the time this process could run (store/deadline.ts runnableDeadline), so the wait for it counts the same
   *  way, and the holder, once it runs again, commits or meets its deadline. A wait on another process's write, or one
   *  this process could run through, ends StoreBusy as ever.
   *  Every wait is measured, and the holder looked for when it runs out, never when it is sent: a holder's begin posted
   *  in the same turn may take the lock before its answer makes it known. A holder that ended while the wait was out
   *  counts too: its commit's answer may be read before the wait's busy answer. `self`: this request's own begin
   *  (BEGINNING), never its own holder. */
  async #lockWait<T>(send: (busyMs: number | undefined) => Promise<T>, self?: { readonly where: string }): Promise<T> {
    let left = this.#busyTimeoutMs;
    for (;;) {
      const clock = runnableDeadline(left, () => {});
      const sent = performance.now();
      const ended = ENDED.get(this.#where) ?? 0;
      try {
        return await send(left < this.#busyTimeoutMs ? left : undefined);
      } catch (error) {
        if (!(error instanceof StoreBusy)) throw error;
        const held = clock.held();
        if (held === 0 || !(this.#heldHere(self) || (ENDED.get(this.#where) ?? 0) !== ended)) throw error;
        left -= performance.now() - sent - held;
        if (left <= 0) throw error;
      } finally {
        clock.clear();
      }
    }
  }

  /** A transaction of this process on this database is open, or its begin is with its worker (other than `self`). */
  #heldHere(self?: { readonly where: string }): boolean {
    for (const open of OPEN) if (open.where === this.#where) return true;
    for (const beginning of BEGINNING) if (beginning !== self && beginning.where === this.#where) return true;
    return false;
  }

  /** The executor that sends straight to the worker: a transaction's handle, valid while `live()` says so. */
  #executor(live: () => boolean): Tx {
    const check = () => {
      if (!live()) throw new Error("the store's transaction is over: its handle takes no more statements");
    };
    return {
      dialect: this.dialect,
      step: async (statement) => (check(), (await this.#send({ op: "step", statement: cleanStatement(statement) })) as StatementResult),
      exec: async (sql) => (check(), void (await this.#send({ op: "exec", sql }))),
      run: async (sql, ...params) => (check(), void (await this.#stmt(sql, params, "run"))),
      runCounted: async (sql, ...params) => (check(), (await this.#stmt(sql, params, "count")) as number),
      get: async <T extends object>(sql: string, ...params: SqliteValue[]) => (check(), ((await this.#stmt(sql, params, "get")) ?? undefined) as T | undefined),
      all: async <T extends object>(sql: string, ...params: SqliteValue[]) => (check(), (await this.#stmt(sql, params, "all")) as T[]),
    };
  }

  exec(sql: string): Promise<void> {
    return this.#queued(async () => void (await this.#send({ op: "exec", sql })));
  }
  run(sql: string, ...params: SqliteValue[]): Promise<void> {
    return this.#queued(async () => void (await this.#lockWait((busyMs) => this.#stmt(sql, params, "run", busyMs))));
  }
  runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return this.#queued(async () => (await this.#lockWait((busyMs) => this.#stmt(sql, params, "count", busyMs))) as number);
  }
  get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return this.#queued(async () => ((await this.#stmt(sql, params, "get")) ?? undefined) as T | undefined);
  }
  all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.#queued(async () => (await this.#stmt(sql, params, "all")) as T[]);
  }
  /** A WAL checkpoint (TRUNCATE) that waits `busyMs` at most for another connection's reader or writer (default: the
   *  connection's own busy wait): every call queued behind it waits that long at most for it. Busy (1) when one held it. */
  checkpoint(busyMs = this.#busyTimeoutMs): Promise<CheckpointResult | undefined> {
    return this.#queued(async () => ((await this.#send({ op: "checkpoint", busyMs })) ?? undefined) as CheckpointResult | undefined);
  }

  /** One write transaction of fixed statements: in order; an expectation miss or an error rolls all of them back. `full`: a
   *  FULL commit, durable against a lost box together with every commit before it. */
  write(statements: readonly Statement[], { full = false }: { full?: boolean } = {}): Promise<StatementResult[]> {
    return this.#queued(async () => {
      const cleanedStatements = statements.map(cleanStatement);
      return (await this.#lockWait((busyMs) => this.#send({ op: "write", statements: cleanedStatements, full, ...(busyMs !== undefined ? { busyMs } : {}) }))) as StatementResult[];
    });
  }

  /** A write transaction (BEGIN IMMEDIATE) the callback steps through its handle, deciding each statement from the ones
   *  before it. It commits when the callback resolves; when the callback rejects it rolls back and rejects with the same
   *  error, or with an AggregateError when the rollback fails too (StoreWorkerLost alone when the worker was lost). `full`: a FULL commit. Every other call of this process
   *  waits for it, so the callback awaits nothing but its own statements (no model or tool call inside), and a transaction
   *  still open `deadlineMs` after it began is rolled back and rejects with StoreDeadline: a later statement of its callback
   *  is refused, and the calls behind it go on. */
  transaction<T>(callback: (transaction: Tx) => Promise<T>, options: TransactionOptions = {}): Promise<T> {
    // A renew's (`lease`): on the lease connection, never behind this one's queue; an in-memory database has no second.
    if (options.lease && !this.#isLease && !inMemory(this.#file)) return this.#onLease(callback, options);
    // `fromCall`: the deadline's end, counted from now (the queue's wait inside it); else counted from the begin.
    return this.#transaction(callback, options, options.fromCall ? Date.now() + (options.deadlineMs ?? DEFAULT_TRANSACTION_DEADLINE_MS) : undefined, new Error("a store transaction"));
  }

  /** transaction(), its deadline's end `until` given (a lease transaction's, set at its call: #onLease), else counted from
   *  its begin; `opened`: where it was asked for, which a deadline or a busy begin names (holderNamed). */
  #transaction<T>(callback: (transaction: Tx) => Promise<T>, options: TransactionOptions, until: number | undefined, opened: Error): Promise<T> {
    const { full = false, read = false, deadlineMs = DEFAULT_TRANSACTION_DEADLINE_MS } = options;
    // Set when its deadline ran out while it still waited in the queue: its turn then begins nothing.
    let gaveUp = false;
    let started = false;
    // `read`: one snapshot in a deferred transaction, taking no writer lock (its statements only read).
    const run = this.#queued(async () => {
      started = true;
      if (gaveUp || (until !== undefined && Date.now() >= until)) throw holderNamed(new StoreDeadline(deadlineMs), { opened });
      // Its wait for the database's lock (another process's write) bounded by what the deadline leaves: a lock still held
      // when that runs out is the deadline's end, not the connection's own busy wait.
      const busyMs = until !== undefined ? Math.max(0, until - Date.now()) : undefined;
      // Until its begin is answered, it may hold the lock unknown to OPEN: another wait that runs out meanwhile finds it.
      const beginning = { where: this.#where };
      BEGINNING.add(beginning);
      try {
        // Counted from its call, its wait is the deadline's, the wall clock's; else its wait for a holder of this process
        // gives back the time this process was held up (lockWait).
        if (busyMs !== undefined) await this.#send({ op: "begin", full, ...(read ? { read } : {}), busyMs });
        else await this.#lockWait((wait) => this.#send({ op: "begin", full, ...(read ? { read } : {}), ...(wait !== undefined ? { busyMs: wait } : {}) }), beginning);
      } catch (error) {
        if (error instanceof StoreBusy && busyMs !== undefined && busyMs < this.#busyTimeoutMs) throw holderNamed(new StoreDeadline(deadlineMs), { opened });
        throw error instanceof StoreBusy ? holderNamed(error, { opened }) : error;
      } finally {
        BEGINNING.delete(beginning);
      }
      const open = { opened, began: Date.now(), where: this.#where };
      OPEN.add(open);
      try {
        let live = true;
        let clear = () => {};
        const deadline = new Promise<never>((_, reject) => {
          const expire = () => reject(holderNamed(new StoreDeadline(deadlineMs), { opened }));
          // Counted from its call (a lease's), the deadline stays the wall clock's: MCP_REFRESH_LEASE_MS is reckoned from
          // it. Counted from its begin, it is the time this process could run (store/deadline.ts runnableDeadline): while other work held
          // the event loop, a statement answered meanwhile waited behind it, and that time was no statement's.
          if (until !== undefined) {
            const timer = setTimeout(expire, Math.max(0, until - Date.now()));
            clear = () => clearTimeout(timer);
          } else clear = runnableDeadline(deadlineMs, expire).clear;
        });
        let value: T;
        try {
          // The worker answers in order: a statement already sent finishes before the rollback a deadline sends after it.
          const running = callback(this.#executor(() => live));
          // Past the deadline the callback's own end is nobody's: its refused next statement must not surface as an
          // unhandled rejection.
          running.catch(() => undefined);
          value = await Promise.race([running, deadline]);
        } catch (error) {
          live = false;
          clear();
          try {
            await this.#send({ op: "rollback" });
          } catch (rollback) {
            // A worker lost mid-transaction failed both: its loss is the one error, as every later call's.
            if (this.#lost) throw this.#lost;
            throw new AggregateError([error, rollback], "the store's transaction failed, and so did its rollback");
          }
          throw error;
        }
        live = false;
        clear();
        // Counted from its call, a deadline reached by now is never committed past: rolled back, nothing written.
        if (until !== undefined && Date.now() >= until) {
          await this.#send({ op: "rollback" });
          throw holderNamed(new StoreDeadline(deadlineMs), { opened });
        }
        await this.#send({ op: "commit" });
        return value;
      } finally {
        // Kept until the worker has answered the commit or rollback: until then this transaction still holds the lock.
        OPEN.delete(open);
        ENDED.set(open.where, (ENDED.get(open.where) ?? 0) + 1);
      }
    });
    if (until === undefined) return run;
    // Counted from its call, its wait behind the queue is inside the deadline too: still queued at its end, it rejects then,
    // and its turn, when it comes, begins nothing. Begun by then, the transaction's own timer above bounds it.
    let waitTimer: NodeJS.Timeout | undefined;
    const queuedPast = new Promise<never>((_, reject) => {
      waitTimer = setTimeout(() => {
        if (started) return;
        gaveUp = true;
        reject(holderNamed(new StoreDeadline(deadlineMs), { opened }));
      }, Math.max(0, until - Date.now()));
    });
    return Promise.race([run, queuedPast]).finally(() => clearTimeout(waitTimer));
  }

  /** Waits for every call queued before it, closes the connection (and the owner lock) and ends the worker, and its lease
   *  connection's. */
  async close(): Promise<void> {
    if (this.#closed) return;
    const lease = this.#lease;
    try {
      // A worker already lost has nothing left to close.
      if (this.#lost) {
        this.#closed = true;
        return;
      }
      const last = this.#queued(async () => this.#send({ op: "close" }));
      this.#closed = true;
      try {
        await last;
      } finally {
        this.#closing = true;
        await this.#worker.terminate();
      }
    } finally {
      await (await lease)?.close();
    }
  }
}
