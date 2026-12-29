// The store's connection on Postgres (packages/serve/src/store/sqlite/connection.ts StoreConnection): a pool of node-postgres clients, every one in
// the store's schema (search_path), its lock waits bounded (lock_timeout) and its commits durable (synchronous_commit on),
// but a journal's lazy commit (TransactionOptions.lazy: synchronous_commit off, durable at the next flush). Statements are the shared code's, with `?` parameters, numbered here. Postgres has many writers, so unlike SQLite's one
// queue, calls run side by side; what must not interleave locks (packages/serve/src/store/postgres/dialect.ts), and a fenced statement that changes
// no row rolls its transaction back with the typed error, as SQLite's worker does. A server's connection also holds the
// store's owner lock (one server per schema): a session advisory lock on a client of its own, held until close. Beside its
// pool it keeps two connections of their own, each a pool of one: the lease connection (a claim's renew) and the readiness
// connection (the reads GET /v2/health makes: PgConnection.readiness), so work holding every client of the pool holds up
// neither.
import pg from "pg";
import { type RunnableDeadline, runnableDeadline } from "../deadline.js";
import { cleanText } from "../dialect.js";
import { ONE_ANSWER_INDEX } from "../schema.js";
import { AnswerTaken, type ConstraintRule, Fenced, RunFinal, StoreBusy, StoreClosed, StoreConstraint, StoreDeadline, StoreOwned, STORE_WRITE_DEADLINE_MS } from "../store.js";
import { DEFAULT_TRANSACTION_DEADLINE_MS, type SqliteValue, type Statement, type StatementResult, type StoreConnection, type TransactionOptions, type Tx } from "../sqlite/connection.js";
import type { Dialect } from "../dialect.js";
import { postgresDialect } from "./dialect.js";

/** Which store this is, as two opens of the same data agree on it (StoreConnection.where): "postgres:" and the URL's host
 *  (and port), database and the schema, read from the parsed URL, never its user, password or query. */
export function postgresWhere(url: string, schema: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // URL's own TypeError holds the whole input (its `input`), the password with it: refused in words of its own.
    throw new TypeError("the store's URL is not a valid Postgres URL (its text is not shown: it may hold a password)");
  }
  return `postgres:${parsed.host}/${decodeURIComponent(parsed.pathname.replace(/^\//, ""))}/${schema}`;
}

/** A schema name the store takes: a plain lower-case identifier, so it is never quoted, and never input in SQL. */
export const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

export interface PgConnectionOptions {
  /** postgres:// or postgresql:// URL. Never printed: it may carry a password. */
  readonly url: string;
  readonly schema: string;
  /** Take the owner lock (a server): waited for while another server holds the schema (ownerWaitMs), StoreOwned past it. */
  readonly owner?: boolean;
  /** Take the owner lock shared (AGENTRUN_SHARED_STORE): beside every other server that does, never beside one that takes
   *  it alone (a server with the switch off, or a build from before it), which waits for them all to let go, as they wait
   *  for it. */
  readonly shared?: boolean;
  /** How long a server waits for the owner lock another server holds, at its open and to take its own back once its
   *  lock's connection is lost (OWNER_WAIT_MS by default; 0 refuses at once). */
  readonly ownerWaitMs?: number;
  /** Told once, in words, when the open waits for another server to let the schema go (a deploy's old server stopping). */
  readonly onOwnerWait?: (message: string) => void;
  /** Told when this server's owner lock is lost for good (another server took the schema, or it could not be taken back
   *  within ownerWaitMs): every call is refused from then, and the process should exit so its platform restarts it. */
  readonly onOwnerLost?: (error: StoreOwned) => void;
  /** Asked on the owner connection each time the lock is taken back: why the schema is not one this build serves (a newer
   *  server migrated it while the lock was not held), or undefined. A reason gives the lock up for good (onOwnerLost). */
  readonly ownerCheck?: (client: pg.Client) => Promise<string | undefined>;
  /** A server that hands over (AGENTRUN_HANDOFF): it waits for another server's owner lock as a standby (waitAsStandby)
   *  instead of asking again every OWNER_POLL_MS, and takes the lock the moment the owner lets it go. */
  readonly handoff?: OwnerHandoff;
  /** How long a statement waits for another writer's lock before StoreBusy. */
  readonly busyTimeoutMs?: number;
  /** Most clients open at once. */
  readonly poolSize?: number;
  /** Deadlines on the store's own (test) clock, bound as parameters, instead of the database's (postgresDialect). */
  readonly testClock?: boolean;
  /** How long a new connection's connect and startup may take (STORE_CONNECT_TIMEOUT_MS by default). Past it the call is
   *  refused (StoreDeadline, naming the database's place, never its URL, in words that say it does not answer), never left
   *  hanging on a database that does not answer. */
  readonly connectTimeoutMs?: number;
  /** How long a call may wait for one of the pool's connections to come free while every one is in use
   *  (STORE_WRITE_DEADLINE_MS by default, and never less than connectTimeoutMs): a busy pool is waited out to a write's own
   *  deadline, never failed at the connect timeout. Past it the call is refused (StoreDeadline, in words that say every
   *  connection stayed in use), nothing of it sent. */
  readonly poolWaitMs?: number;
}

/** The default bound on a new connection's connect and startup to the store's Postgres (PgConnectionOptions.connectTimeoutMs),
 *  in ms; a wait for a busy pool's connection to come free has its own, longer bound (PgConnectionOptions.poolWaitMs). Below
 *  the runner's stop margin (runner.ts: lease 30 s, renew every 10 s, stop margin 5 s; a claim is let go when no renew has
 *  landed within lease - margin = 25 s of the last one's send, so two renew ticks, at +10 s and +20 s, fall inside it): a
 *  renew that cannot get a connection gives up within 4 s, inside the 5 s margin, and the next tick tries again. A renew
 *  never waits for a client behind other work: it has the lease connection (TransactionOptions.lease), and the whole
 *  renew, connect to commit, is bounded from its call (LEASE_DEADLINE_MS), so one sent at +10 s whose connection went
 *  silent fails by +19 s and the +20 s tick renews on a fresh connection before +25 s. */
export const STORE_CONNECT_TIMEOUT_MS = 4_000;

/** pg's and pg-pool's words for a new connection's connect or startup that never finished in time. */
const CONNECT_TIMEOUT = /timeout expired|Connection terminated due to connection timeout/i;
/** pg-pool's words for a wait in its queue that no client came free for in time (every one in use). */
const POOL_WAIT_TIMEOUT = /timeout exceeded when trying to connect/i;

/** Whether `error`, or an error it was made from, says `words`. */
function says(error: unknown, words: RegExp): boolean {
  for (let e = error as { message?: unknown; cause?: unknown } | undefined, depth = 0; e && depth < 5; e = e.cause as typeof e, depth++) {
    if (words.test(String(e.message ?? ""))) return true;
  }
  return false;
}

/** Whether `error`, or an error it was made from, is a new connection not had in time. */
const connectTimedOut = (error: unknown): boolean => says(error, CONNECT_TIMEOUT);

/** A COMMIT is bounded by what is left of its transaction's deadline, never less than this (a commit sent at the deadline
 *  still gets an answer's time). Past it the connection is taken as silent and let go (destroyed); the commit's outcome is
 *  then unknown, and the caller is told so (Unanswered). STORE_WRITE_DEADLINE_MS's users keep 2 s spare for it. */
const COMMIT_FLOOR_MS = 1_000;
/** How long the ROLLBACK after a failed statement may go unanswered before its client is let go (destroyed) instead:
 *  nothing waits on its answer, and a destroyed session's transaction is rolled back by the database. */
export const ROLLBACK_ANSWER_MS = 2_000;
/** A claim renew's bound, from its call (TransactionOptions.lease): its connect, its statements and its commit (with
 *  COMMIT_FLOOR_MS, 9 s in all), under the runner's renew interval (RUNNER_RENEW_EVERY_MS, 10 s), so a renew on a
 *  connection gone silent has failed before the next tick, which renews on a fresh connection instead of being skipped
 *  (STORE_CONNECT_TIMEOUT_MS). As long as fits: a renewMany of many claims on a loaded database still lands. */
export const LEASE_DEADLINE_MS = 8_000;
/** How far past its time a wall-clock bound may fire and still be on time (wallBound): a timer on a loop that is not held
 *  fires within a few ms. */
const LATE_FIRE_MS = 100;

/** Calls `expire` once `ms` of wall time have passed, as a plain timer does; but a timer that fires late (this process's
 *  event loop held past its time) expires one turn of I/O later, so an answer that came while the loop was held is read
 *  first. Node runs due timers before it reads its sockets: without the turn, an answer the database sent in time would
 *  be thrown away for the hold, and a renew it took called failed. */
export function wallBound(ms: number, expire: () => void): { clear(): void } {
  const due = performance.now() + ms;
  let turn: NodeJS.Immediate | undefined;
  const wall = setTimeout(() => {
    if (performance.now() - due > LATE_FIRE_MS) turn = setImmediate(expire);
    else expire();
  }, ms);
  return {
    clear: () => {
      clearTimeout(wall);
      if (turn !== undefined) clearImmediate(turn);
    },
  };
}
/** How long the database lets a transaction sit idle, past its own deadline, before ending its session: a client that
 *  vanished mid-transaction (a partition: no FIN reached the database) holds its row locks no longer than this. */
const IDLE_IN_TRANSACTION_SLACK_MS = 5_000;
/** TCP keepalives, on both ends: a peer that vanished without a word is found dead in about 25 s (10 s idle, then 3 probes
 *  5 s apart on the database's end; the OS default waits 2 h). */
const KEEPALIVE_IDLE_S = 10;
/** How long a lost LISTEN connection for queued runs (PgConnection.listenQueued) waits before it is opened again (ms). */
const LISTEN_RETRY_MS = 2_000;

/** A statement the database never answered within its bound: its connection taken as silent and let go. For a COMMIT,
 *  whether it landed is unknown. */
export class Unanswered extends Error {
  constructor(what: string, ms: number) {
    super(`the store's Postgres did not answer ${what} within ${ms} ms: its connection is taken as silent and let go${what === "its commit" ? ", and whether the commit landed is unknown" : ""}`);
    this.name = "Unanswered";
  }
}

/** A setup transaction could not confirm its commit or rollback. Its client must be discarded. */
export class SetupTransactionUncertain extends Error {
  readonly name = "SetupTransactionUncertain";
}

/** The least wall-clock ceiling on a statement's or commit's answer bounded by the time this process could run
 *  (answerCeiling): above a 10 s hold of the event loop, so a commit sent near its deadline, bounded by
 *  COMMIT_FLOOR_MS alone, is not refused for one. */
export const ANSWER_CEILING_MS = 12_000;

/** The wall-clock ceiling on an answer bounded by `ms` of the time this process could run: GETTING_CEILING times `ms`,
 *  never under ANSWER_CEILING_MS. */
const answerCeiling = (ms: number): number => Math.max(ms * GETTING_CEILING, ANSWER_CEILING_MS);

/** `query`'s answer, or Unanswered past `ms`. With `ceilingMs`, `ms` is of the time this process could run, and the
 *  bound also ends at `ceilingMs` of wall-clock time (gettingDeadline): an answer that came while other work held the
 *  event loop was waiting in the socket, and a timer due during the hold would fire before it is read. Without it, `ms`
 *  is the wall clock's (a lease's commit, the owner lock's asks, a rollback nothing waits on). */
export async function answered<T>(query: Promise<T>, ms: number, what: string, ceilingMs?: number): Promise<T> {
  let timer: { clear(): void } | undefined;
  query.catch(() => undefined);
  try {
    return await Promise.race([query, new Promise<never>((_, reject) => {
      const expire = () => reject(new Unanswered(what, ms));
      if (ceilingMs !== undefined) timer = gettingDeadline(ms, expire, ceilingMs);
      else {
        const wall = setTimeout(expire, ms);
        timer = { clear: () => clearTimeout(wall) };
      }
    })]);
  } finally {
    timer?.clear();
  }
}

/** Rolls `client`'s transaction back and lets the client go: kept when ROLLBACK answers, destroyed when it fails or goes
 *  unanswered (a silent connection is never waited on past its bound). */
async function rollBackAndRelease(client: pg.PoolClient): Promise<void> {
  await answered(client.query("ROLLBACK"), ROLLBACK_ANSWER_MS, "its rollback").then(() => client.release(), (error: Error) => client.release(error));
}

/** The refusal for a new connection not made within `ms` to the database at `where` (postgresWhere: no user or password). */
function connectDeadline(where: string, ms: number): StoreDeadline {
  return new StoreDeadline(ms, `no connection to the store's Postgres at ${where} within ${ms} ms: it does not answer`);
}

/** The refusal for a call that waited `ms` for one of the `size` connections of the store's pool on the database at
 *  `where`, every one of them in use all that time: the store is busier than its pool, and the database answers. */
function poolBusy(where: string, ms: number, size: number): StoreDeadline {
  return new StoreDeadline(ms, `no connection of the store's Postgres at ${where} came free within ${ms} ms: all ${size} of this store's connections stayed in use, so the call was never sent`);
}

/** int8 as a JavaScript number: every integer the store keeps (ms, ids, epochs, counts) is one, and one outside the safe
 *  range is refused, as node:sqlite refuses it. */
function int8(text: string): number {
  const value = Number(text);
  if (!Number.isSafeInteger(value)) throw new RangeError(`the store read the integer ${text}, outside JavaScript's safe range`);
  return value;
}
const types = { getTypeParser: (oid: number, format?: "text" | "binary") => (oid === 20 ? int8 : pg.types.getTypeParser(oid, format as "text")) } as pg.CustomTypesConfig;

/** How long a server waits for the owner lock another server holds before it gives up (StoreOwned), in ms, at its open
 *  and to take its own back after its lock's connection is lost: a deploy's new server waits out the old one's drain
 *  (a runner's 35 s graceful stop, the server's own) instead of exiting, and a lost lock is never a 503 forever. */
export const OWNER_WAIT_MS = 120_000;
/** How often a waiting server asks for the owner lock again (ms). */
const OWNER_POLL_MS = 250;
/** How long after its lock's connection ends a server first asks for it back (ms): a server already waiting for the
 *  schema (a deploy's new one) takes it first, and this one then exits. */
const OWNER_RETAKE_DELAY_MS = 1_000;
/** The owner session's own keepalives on the database's end: a dead server's session, and its lock, end in about 60 s,
 *  later than this end finds the connection dead (Node's keepalive: 10 s, then 10 probes 1 s apart), so the database
 *  never lets the lock go while this server still believes it holds it. */
const OWNER_SESSION = "-c tcp_keepalives_idle=30 -c tcp_keepalives_interval=10 -c tcp_keepalives_count=3";
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The owner lock's session: its client, and the backend holding the lock (its pid and start), by which a later
 *  connection tells this server's own dead session from another server's. */
type OwnerSession = { readonly client: pg.Client; readonly pid: number; readonly startedAt: string };
/** What a server needs to take its owner lock back: the URL, how long it may take, and who is told when it is lost for
 *  good. */
type OwnerConfig = {
  readonly url: string;
  readonly waitMs: number;
  readonly onLost: ((error: StoreOwned) => void) | undefined;
  /** Why the schema, as the lock is taken back, is not one this build serves (another server migrated it meanwhile), or
   *  undefined when it is: PgConnectionOptions.ownerCheck. */
  readonly check: ((client: pg.Client) => Promise<string | undefined>) | undefined;
  /** PgConnectionOptions.shared. */
  readonly shared: boolean;
};
/** One ask for the owner lock: taken, or held by a backend (undefined when none holds it now: let go meanwhile). */
type OwnerTry = { readonly taken: OwnerSession } | { readonly heldBy: LockHolder | undefined };

/** How long one ask for the owner lock may wait for the database's answer once connected (ms): a connection that stays
 *  open but never answers is destroyed past it, so a wait or a take-back always reaches its own end. */
const OWNER_ASK_MS = 5_000;

/** A server's standby wait for another server's owner lock (PgConnectionOptions.handoff). */
export type OwnerHandoff = {
  /** Told once, as the wait begins, when another server holds the schema: this one is a standby from then. */
  readonly onStandby?: () => void;
  /** How long after this server first sees the owner say it drains (markDraining) it ends that owner's lock session
   *  itself: an owner that hangs in its drain lets the schema go within this bound, never only at its platform's kill. */
  readonly takeoverAfterMs: number;
  /** Told, in words, when this server ends a draining owner's lock session. */
  readonly onTakeover?: (message: string) => void;
  /** Read-only checks that this server can serve the schema once it holds it (its migrations applied, say), run on the
   *  standby's session before it stands by: one that throws fails this start while the owner still serves, instead of
   *  after the owner has handed over. */
  readonly readyCheck?: (client: Pick<pg.ClientBase, "query">) => Promise<void>;
};
/** How long one wait for the owner lock lasts on the standby's session (its lock_timeout, ms): between two, the standby
 *  reads whether the owner said it drains. The wait itself is the database's queue, so the lock is taken the moment the
 *  owner lets it go, not at the next ask. */
const STANDBY_SLICE_MS = 1_000;
/** The second key of each advisory lock a server takes on its schema (the first is hashtext(schema)): the owner lock; the
 *  standby's mark, held while a server waits to take over (PgConnection.standbyWaiting); and, on the owner's session, its
 *  word that it drains (PgConnection.markDraining) and, of one that shares the store, that its start is done and it
 *  answers callers (PgConnection.markServing). */
type LockKey = "owner" | "standby" | "draining" | "serving";
/** pg_lock_not_available: a lock not granted within the session's lock_timeout. */
const LOCK_NOT_AVAILABLE = "55P03";

/** A session holding one of a schema's advisory locks: its backend (pid and start), and whether it holds it shared. */
type LockHolder = { readonly pid: number; readonly startedAt: string | null; readonly shared: boolean };

/** Who holds `key` on `schema` in this database now (granted advisory locks, their two keys as pg_locks shows them): one
 *  session, or each server that shares the lock. */
async function holdersOf(client: pg.Client, schema: string, key: LockKey): Promise<LockHolder[]> {
  const rows = (await answered(client.query(`SELECT l.pid, l.mode = 'ShareLock' AS shared, a.backend_start::text AS started FROM pg_locks l LEFT JOIN pg_stat_activity a ON a.pid = l.pid
    WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 2 AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND l.classid::bigint = (hashtext($1)::bigint & 4294967295) AND l.objid::bigint = (hashtext($2)::bigint & 4294967295)`, [schema, key]), OWNER_ASK_MS, `the ${key} lock's holder`)).rows as { pid: number; shared: boolean; started: string | null }[];
  return rows.map((row) => ({ pid: Number(row.pid), startedAt: row.started ?? null, shared: row.shared }));
}

/** How many times its own length of wall-clock time a bound on getting a connection may take at most, however much of
 *  it the process was held (gettingDeadline): a database that never answers is refused within it even while the event
 *  loop is held again and again, never hidden for good behind a busy process. 3: a 4 s connect is refused by 12 s of
 *  wall time, above the longest hold seen in prod (8.4 s, 12-04). */
export const GETTING_CEILING = 3;

/** The bound on getting a connection (and on an answer, `answered`): `expire` once `ms` of the time this process could
 *  run have passed (runnableDeadline), or `ceilingMs` of wall-clock time (GETTING_CEILING times `ms` by default),
 *  whichever comes first; once. `clear()` stops both. */
function gettingDeadline(ms: number, expire: () => void, ceilingMs = ms * GETTING_CEILING): { clear(): void } {
  let done = false;
  const once = () => {
    if (done) return;
    done = true;
    clear();
    expire();
  };
  const runnable = runnableDeadline(ms, once);
  const ceiling = setTimeout(once, ceilingMs);
  const clear = () => {
    runnable.clear();
    clearTimeout(ceiling);
  };
  return { clear };
}

/** A client of the store's whose connect and startup are bounded by `connectMs` of the time this process could run, and
 *  by GETTING_CEILING times it of wall time (gettingDeadline), never by pg's own wall-clock timer: a hold of this
 *  process's event loop (a long run's view built synchronously) is time the database never had, and pg's timer, due
 *  during the hold, fires before the database's answer is read once the hold ends. Past the bound the socket is
 *  destroyed in pg's own words ("timeout expired", CONNECT_TIMEOUT), as pg's timer would. */
function storeClient(connectMs: number): typeof pg.Client {
  return class StoreClient extends pg.Client {
    constructor(config?: string | pg.ClientConfig) {
      super({ ...(typeof config === "string" ? { connectionString: config } : config), connectionTimeoutMillis: 0 });
    }

    override connect(): Promise<pg.Client>;
    override connect(callback: (err: Error) => void): void;
    override connect(callback?: (err: Error) => void): Promise<pg.Client> | void {
      const deadline = gettingDeadline(connectMs, () => {
        const connection = (this as unknown as { connection?: { _ending?: boolean; stream?: { destroy(error?: Error): void } } }).connection;
        if (!connection) return;
        connection._ending = true;
        connection.stream?.destroy(new Error("timeout expired"));
      });
      if (callback) {
        super.connect((error: Error) => {
          deadline.clear();
          callback(error);
        });
        return;
      }
      return super.connect().finally(() => deadline.clear());
    }
  };
}

/** A pool whose wait for a client, while every one is in use, is bounded by `waitMs` of the time this process could run,
 *  and by GETTING_CEILING times it of wall time (gettingDeadline), never by pg-pool's wall-clock timer, for the reason
 *  storeClient's connect is. Past it the call is refused in pg-pool's words (POOL_WAIT_TIMEOUT) and leaves the pool's
 *  queue then, as pg-pool's own timeout takes it out. A call that finds an idle client or room for a new one waits for no
 *  other: a new client's connect keeps its own bound (storeClient), never cut short as a busy pool's wait. */
export class StorePool extends pg.Pool {
  readonly #waitMs: number;

  constructor(config: pg.PoolConfig, waitMs: number) {
    super({ ...config, connectionTimeoutMillis: 0 });
    this.#waitMs = waitMs;
  }

  override connect(): Promise<pg.PoolClient>;
  override connect(callback: (err: Error | undefined, client: pg.PoolClient | undefined, done: (release?: unknown) => void) => void): void;
  override connect(callback?: (err: Error | undefined, client: pg.PoolClient | undefined, done: (release?: unknown) => void) => void): Promise<pg.PoolClient> | void {
    if (callback) return super.connect(callback);
    if (this.idleCount > 0 || this.totalCount < (this.options.max ?? 10)) return super.connect();
    return new Promise<pg.PoolClient>((resolve, reject) => {
      let late = false;
      // pg-pool's own queue of waiters (its timeout takes a waiter out of it the same way); a pg-pool without one leaves
      // a waiter past its bound in the queue, and the client it is handed later goes back at once (below).
      const queue = (this as unknown as { _pendingQueue?: unknown[] })._pendingQueue;
      const deadline = gettingDeadline(this.#waitMs, () => {
        late = true;
        const at = queue && waiter !== undefined ? queue.indexOf(waiter) : -1;
        if (at >= 0) queue!.splice(at, 1);
        reject(new Error("timeout exceeded when trying to connect"));
      });
      const waiting = super.connect();
      // The waiter this call just queued: the queue's last, as pg-pool pushes it.
      const waiter = Array.isArray(queue) ? queue.at(-1) : undefined;
      waiting.then(
        (client) => {
          deadline.clear();
          if (late) client.release();
          else resolve(client);
        },
        (error: unknown) => {
          deadline.clear();
          if (!late) reject(error);
        },
      );
    });
  }
}

/** Destroys `client`'s socket and lets it go: for a connection that never answered, whose own end would wait on it. */
function destroyed(client: pg.Client): Promise<void> {
  (client as unknown as { connection?: { stream?: { destroy(): void } } }).connection?.stream?.destroy();
  return client.end().catch(() => undefined);
}

/** Ends backend `pid` (this server's own lost owner session) from a connection of its own, bounded as an ask is. */
async function endSession(url: string, pid: number, connectMs: number): Promise<void> {
  const client = new (storeClient(connectMs))({ connectionString: url, types, application_name: "agentrun-store" });
  client.on("error", () => undefined);
  try {
    await client.connect();
    await answered(client.query("SELECT pg_terminate_backend($1)", [pid]), OWNER_ASK_MS, "the end of the lost owner session");
    await client.end().catch(() => undefined);
  } catch {
    await destroyed(client);
  }
}

/** Asks for `schema`'s owner lock once, on a connection of its own: kept open, holding the lock, when taken. Bounded: its
 *  connect by `connectMs`, each of its statements by OWNER_ASK_MS (Unanswered past it, the connection destroyed). */
async function tryOwner(url: string, schema: string, connectMs: number, where: string, shared: boolean): Promise<OwnerTry> {
  const client = new (storeClient(connectMs))({ connectionString: url, types, options: OWNER_SESSION, application_name: `agentrun-store-owner:${schema}`, keepAlive: true, keepAliveInitialDelayMillis: KEEPALIVE_IDLE_S * 1_000 });
  // A lost owner connection lets the lock go: its error is never left unhandled (the store watches its end).
  client.on("error", () => undefined);
  try {
    await client.connect();
  } catch (error) {
    await client.end().catch(() => undefined);
    throw connectTimedOut(error) ? connectDeadline(where, connectMs) : typed(error);
  }
  try {
    const asked = (await answered(client.query(`SELECT pg_try_advisory_lock${shared ? "_shared" : ""}(hashtext($1), hashtext('owner')) AS held, pg_backend_pid() AS pid, (SELECT backend_start::text FROM pg_stat_activity WHERE pid = pg_backend_pid()) AS started`, [schema]), OWNER_ASK_MS, "the owner lock's ask")).rows[0] as { held: boolean; pid: number; started: string };
    if (asked.held === true) return { taken: { client, pid: Number(asked.pid), startedAt: String(asked.started) } };
    // Who holds it (holdersOf: advisory locks are per database; pg_locks shows the whole cluster's).
    const holders = await holdersOf(client, schema, "owner");
    await client.end().catch(() => undefined);
    return { heldBy: holders.find((holder) => !holder.shared) ?? holders[0] };
  } catch (error) {
    await destroyed(client);
    throw error instanceof Unanswered ? error : typed(error);
  }
}

/** Waits for `schema`'s owner lock as a standby (PgConnectionOptions.handoff), on one connection of its own kept as the
 *  owner session once the lock is taken. Free, it is taken at once and no standby begins. Held, this session takes the
 *  standby mark (another standby may hold it: this one waits all the same), says so (onOwnerWait, onStandby), and waits in
 *  the database's queue for the lock, STANDBY_SLICE_MS at a time, so it has the lock the moment the owner's session lets
 *  it go. Between two slices it reads whether the owner said it drains: past takeoverAfterMs from the first such reading,
 *  it ends the owner's lock session (the owner's store then refuses every call and its process exits: #retake). Past
 *  waitMs it refuses (StoreOwned), as the polling wait does. */
async function waitAsStandby(url: string, schema: string, connectMs: number, where: string, waitMs: number, handoff: OwnerHandoff, onOwnerWait: ((message: string) => void) | undefined, shared: boolean): Promise<OwnerSession> {
  const mode = shared ? "_shared" : "";
  const client = new (storeClient(connectMs))({ connectionString: url, types, options: OWNER_SESSION, application_name: `agentrun-store-owner:${schema}`, keepAlive: true, keepAliveInitialDelayMillis: KEEPALIVE_IDLE_S * 1_000 });
  client.on("error", () => undefined);
  try {
    await client.connect();
  } catch (error) {
    await client.end().catch(() => undefined);
    throw connectTimedOut(error) ? connectDeadline(where, connectMs) : typed(error);
  }
  let refused: unknown;
  try {
    const ask = (text: string, what: string, ms = OWNER_ASK_MS) => answered(client.query(text, [schema]), ms, what);
    const self = (await answered(client.query("SELECT pg_backend_pid() AS pid, (SELECT backend_start::text FROM pg_stat_activity WHERE pid = pg_backend_pid()) AS started"), OWNER_ASK_MS, "the standby's session")).rows[0] as { pid: number; started: string };
    const session: OwnerSession = { client, pid: Number(self.pid), startedAt: String(self.started) };
    if ((await ask(`SELECT pg_try_advisory_lock${mode}(hashtext($1), hashtext('owner')) AS held`, "the owner lock's ask")).rows[0].held === true) return session;
    try {
      // Bounded, as it reads tables another session may have locked: past its bound the start fails, and the owner serves on.
      if (handoff.readyCheck) await answered(handoff.readyCheck(client), OWNER_ASK_MS, "the standby's check of the schema");
    } catch (error) {
      refused = error;
      throw error;
    }
    const marked = (await ask("SELECT pg_try_advisory_lock(hashtext($1), hashtext('standby')) AS held", "the standby mark")).rows[0].held === true;
    onOwnerWait?.(`another server holds the store in the Postgres schema ${schema}: standing by up to ${Math.round(waitMs / 1000)} s to take it over as it hands over`);
    handoff.onStandby?.();
    const until = Date.now() + waitMs;
    const drainingSince = new Map<number, number>();
    for (;;) {
      const left = until - Date.now();
      if (left <= 0) throw new StoreOwned(`another server holds the store in the Postgres schema ${schema}, and still held it after ${Math.round(waitMs / 1000)} s`);
      const slice = Math.max(1, Math.min(STANDBY_SLICE_MS, left));
      await answered(client.query(`SET lock_timeout = ${slice}`), OWNER_ASK_MS, "the standby's wait bound");
      const taken = await ask(`SELECT pg_advisory_lock${mode}(hashtext($1), hashtext('owner'))`, "the owner lock's wait", slice + OWNER_ASK_MS).then(() => true, (error: { code?: string }) => {
        if (error?.code === LOCK_NOT_AVAILABLE) return false;
        throw error;
      });
      if (taken) {
        await answered(client.query("SET lock_timeout = 0"), OWNER_ASK_MS, "the owner session's settings");
        if (marked) await ask("SELECT pg_advisory_unlock(hashtext($1), hashtext('standby'))", "the standby mark's release");
        return session;
      }
      // Still held. An owner that said it drains and still holds it past the bound hangs: its session is ended.
      // Each on its own clock: servers that share the store may drain at once.
      const owners = new Set((await holdersOf(client, schema, "owner")).map((holder) => holder.pid));
      const draining = owners.size > 0 ? (await holdersOf(client, schema, "draining")).map((holder) => holder.pid).filter((pid) => owners.has(pid)) : [];
      for (const pid of drainingSince.keys()) if (!draining.includes(pid)) drainingSince.delete(pid);
      for (const pid of draining) if (!drainingSince.has(pid)) drainingSince.set(pid, Date.now());
      const hung = draining.find((pid) => Date.now() - drainingSince.get(pid)! >= handoff.takeoverAfterMs);
      if (hung === undefined) continue;
      await answered(client.query("SELECT pg_terminate_backend($1)", [hung]), OWNER_ASK_MS, "the end of the draining owner's session");
      handoff.onTakeover?.(`the server draining the store in the Postgres schema ${schema} still held it ${Math.round(handoff.takeoverAfterMs / 1000)} s after it said it drains: its owner lock's session was ended, and this server takes the store over`);
      drainingSince.delete(hung);
    }
  } catch (error) {
    await destroyed(client);
    // The ready check's own refusal (StoreAwaitsMigration, say) is the start's answer as it is.
    if (error === refused) throw error;
    throw error instanceof Unanswered || error instanceof StoreOwned ? error : typed(error);
  }
}

/** `?` parameters numbered $1, $2 … (outside quoted text and identifiers), kept per statement text. */
const numbered = new Map<string, string>();
export function numberParams(sql: string): string {
  let out = numbered.get(sql);
  if (out !== undefined) return out;
  let n = 0;
  let quote: string | undefined;
  out = "";
  for (const char of sql) {
    if (quote) {
      if (char === quote) quote = undefined;
      out += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      out += char;
    } else out += char === "?" ? `$${++n}` : char;
  }
  if (numbered.size < 10_000) numbered.set(sql, out);
  return out;
}

/** A value as node-postgres binds it: bytes as a Buffer over the same memory, a bigint as its digits, text with no NUL. */
function bound(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return cleanText(value);
  if (typeof value === "bigint") return value.toString();
  if (ArrayBuffer.isView(value) && !Buffer.isBuffer(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  return value;
}

/** Whether `sql` returns rows (a SELECT, or a write with RETURNING): its rows are its changes, as on SQLite's worker. */
const returnsRows = (sql: string): boolean => /^\s*(?:SELECT|WITH)\b/i.test(sql) || /\bRETURNING\b/i.test(sql);

/** Postgres's integrity SQLSTATEs, by the rule they name. */
const RULES: Record<string, ConstraintRule> = { "23514": "check", "23505": "unique", "23503": "foreign_key", "23502": "not_null" };

/** A unique violation's table, columns and index: the table and the index (or constraint) Postgres names, and that
 *  index's columns (a UNIQUE's or a primary key's is an index of the same name), read from the catalog by `columnsOf`.
 *  A violation of the one-answer index (an answer to an approval answered already) is AnswerTaken. Any other error as it
 *  is. */
async function withUnique(error: Error, cause: unknown, columnsOf: (index: string) => Promise<string[]>): Promise<Error> {
  const e = cause as { table?: string; constraint?: string };
  if (!(error instanceof StoreConstraint) || error.rule !== "unique" || !e?.table || !e.constraint) return error;
  if (e.constraint === ONE_ANSWER_INDEX) return new AnswerTaken(error.message, e.constraint);
  const columns = await columnsOf(e.constraint).catch(() => [] as string[]);
  return new StoreConstraint(error.message, { rule: "unique", index: e.constraint, ...(columns.length ? { unique: { table: e.table, columns } } : {}) });
}

/** A Postgres error as the store's own: a refused row StoreConstraint, a lock or a conflict StoreBusy. */
/** Whether `error` says the database ended the session (its idle-in-transaction timeout, SQLSTATE 25P03), or that the
 *  connection is gone and takes no more statements: a transaction's work on it was rolled back by the database. */
export function sessionEnded(error: unknown): boolean {
  const e = error as { code?: unknown; message?: unknown } | null;
  if (e?.code === "25P03") return true;
  const message = typeof e?.message === "string" ? e.message : "";
  return /not queryable|Connection terminated/i.test(message);
}

function typed(error: unknown, deadlineMs?: number): Error {
  // Already the store's own (a failed statement's error, met again at the commit of a callback that caught it).
  if (error instanceof Fenced || error instanceof RunFinal || error instanceof StoreClosed || error instanceof StoreDeadline || error instanceof StoreConstraint || error instanceof StoreBusy || error instanceof Unanswered) return error;
  const e = error as { code?: string; message?: string; detail?: string };
  const message = String(e?.message ?? error);
  const code = typeof e?.code === "string" ? e.code : "";
  // 23: integrity, its rule by SQLSTATE; 22P02 a CHECK's json cast of text that is not JSON.
  if (code.startsWith("23") || code === "22P02") {
    const refused = new StoreConstraint(message, RULES[code] ? { rule: RULES[code] } : code === "22P02" ? { rule: "check" } : {});
    // JSON TEXT can hold lone surrogates that extraction refuses. Keep only a fixed, private diagnostic so a
    // read-only projection can use its legacy JS parser; never retain JSON context, query text or parameters.
    if (code === "22P02" && (e.detail === "Unicode low surrogate must follow a high surrogate." || e.detail === "Unicode high surrogate must not follow a high surrogate."))
      Object.defineProperty(refused, "cause", { value: { code, reason: "json_surrogate" } });
    return refused;
  }
  // 55P03 a lock not granted within lock_timeout; 40P01 a deadlock; 40001 a serialization failure.
  if (code === "55P03" || code === "40P01" || code === "40001") return new StoreBusy(`the store stayed locked past its busy wait: ${message}`);
  // 57014: a statement cancelled by the transaction's statement_timeout, its deadline.
  if (code === "57014" && deadlineMs !== undefined) return new StoreDeadline(deadlineMs);
  // 25P03: the database ended the session, idle in its transaction past the deadline and its slack (sessionEnded). pg
  // hands its FATAL to the statement in flight when one was sent before the client heard it: judged here, on the raw
  // error, since the wrapped one below keeps the code only on its cause and sessionEnded would not see it (GREP-3K2).
  if (code === "25P03" && deadlineMs !== undefined) return new StoreDeadline(deadlineMs);
  return new Error(`the store's Postgres: ${message}`, { cause: error });
}

type Queryable = Pick<pg.PoolClient, "query">;

/** Whether `sql` only reads, so running it twice changes nothing: one SELECT (no second statement), making no table
 *  (INTO), taking no row lock, calling none of Postgres's functions that act (pg_notify, pg_advisory_lock, set_config,
 *  nextval, setval and the like, all named pg_*, set_* or *val) nor any function by a quoted name. Anything else
 *  (INSERT ... RETURNING, a writing WITH, VACUUM) is not one. A check of the text, written for this store's own
 *  statements, not a proof: a function of the schema's own that writes, called by a bare name, would pass it. */
export const pureRead = (sql: string): boolean => /^\s*SELECT\b/i.test(sql) && !sql.includes(";") && !/\bINTO\b/i.test(sql) && !/\bFOR\s+(UPDATE|NO\s+KEY|SHARE|KEY)\b/i.test(sql) && !/\b(pg_\w+|set_\w+|nextval|setval|lo_\w+|dblink\w*)\s*\(/i.test(sql) && !/"\s*\(/.test(sql);

/** Postgres's codes for a session it ended (57P01 an admin shutdown, 57P02 a crash shutdown) and Node's for a socket
 *  reset or broken under a write. */
const DEAD_CODES: ReadonlySet<string> = new Set(["57P01", "57P02", "ECONNRESET", "EPIPE"]);

/** Whether `error`, or one it was made from, says the connection it was sent on was dead: a code above, or pg's words
 *  for a connection that ended under it (sessionEnded). A silent one (Unanswered) is not: its statement may still run. */
export function deadConnection(error: unknown): boolean {
  for (let e = error as { code?: unknown; cause?: unknown } | undefined, depth = 0; e && depth < 5; e = e.cause as typeof e, depth++) {
    if (e instanceof Unanswered) return false;
    if ((typeof e.code === "string" && DEAD_CODES.has(e.code)) || (e.code !== "25P03" && sessionEnded(e))) return true;
  }
  return false;
}

async function step(client: Queryable, statement: Statement, columnsOf: (index: string) => Promise<string[]>, deadlineMs?: number): Promise<StatementResult> {
  let result: pg.QueryResult;
  try {
    result = await client.query(numberParams(statement.sql), (statement.params ?? []).map(bound));
  } catch (error) {
    throw await withUnique(typed(error, deadlineMs), error, columnsOf);
  }
  const rows = result.rows as Record<string, unknown>[];
  const changes = returnsRows(statement.sql) ? rows.length : (result.rowCount ?? 0);
  if (statement.expect && changes === 0) throw statement.expect.kind === "fenced" ? new Fenced(statement.expect.runId, statement.expect.epoch) : new RunFinal(statement.expect.runId);
  return { changes, rows };
}

export class PgConnection implements StoreConnection {
  readonly dialect: Dialect;
  readonly schema: string;
  /** Where this connection's data is (StoreConnection.where): postgresWhere, the URL's host, database and the schema. */
  readonly where: string;
  readonly #pool: pg.Pool;
  /** One connection kept for renewing claims (TransactionOptions.lease). */
  readonly #leasePool: pg.Pool;
  /** One connection kept for the server's readiness reads (readiness). */
  readonly #readyPool: pg.Pool;
  /** The owner lock's session (a server's), replaced when it is taken back after its connection was lost. */
  #owner: OwnerSession | undefined;
  /** What taking the owner lock back needs. */
  readonly #ownerConfig: OwnerConfig | undefined;
  readonly #busyTimeoutMs: number;
  /** The bound on a new connection's connect and startup (PgConnectionOptions.connectTimeoutMs). */
  readonly #connectMs: number;
  /** The bound on a wait for a busy pool's connection to come free (PgConnectionOptions.poolWaitMs), and the pool's size. */
  readonly #poolWait: { readonly ms: number; readonly size: number };
  #closed = false;
  /** The database's URL, for the connection that listens for queued runs (listenQueued); set by open. */
  #url: string | undefined;
  /** Whom a queued run's NOTIFY wakes (listenQueued), and the connection that listens while any does. */
  readonly #queuedListeners = new Set<(runId: string) => void>();
  #listener: pg.Client | undefined;
  /** Set while a listening connection is being opened, or waited for after its loss (LISTEN_RETRY_MS). */
  #listening = false;
  /** Set while the owner lock is not held (its connection ended or failed, and it is being taken back), and for good once
   *  another server has the schema: every call is refused with it meanwhile. */
  #ownerLost: StoreOwned | undefined;
  /** Whether markServing was called: said again on the session a lost lock is taken back on. */
  #serving = false;
  /** Calls in flight: close waits for them. */
  readonly #inFlight = new Set<Promise<unknown>>();
  /** Each unique index's columns, in its order, read from the catalog once (a unique violation names its index). */
  readonly #indexColumns = new Map<string, Promise<string[]>>();
  /** `index`'s columns, read through `via` (the pool, or a transaction's own client once rolled back: a pool of one has no
   *  second client to read it on). */
  readonly #columnsOf = (index: string, via: Queryable = this.#pool): Promise<string[]> => {
    let columns = this.#indexColumns.get(index);
    if (!columns) {
      columns = via.query(
        `SELECT a.attname AS column FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_namespace n ON n.oid = i.relnamespace
           CROSS JOIN LATERAL unnest(x.indkey) WITH ORDINALITY AS k(attnum, ord) JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = k.attnum
           WHERE n.nspname = $1 AND i.relname = $2 ORDER BY k.ord`,
        [this.schema, index],
      ).then((result) => result.rows.map((row: { column: string }) => row.column));
      columns.catch(() => this.#indexColumns.delete(index));
      this.#indexColumns.set(index, columns);
    }
    return columns;
  };

  private constructor(pool: pg.Pool, owner: OwnerSession | undefined, schema: string, busyTimeoutMs: number, where: string, testClock: boolean, connectMs: number, poolWait: { readonly ms: number; readonly size: number }, leasePool: pg.Pool, readyPool: pg.Pool, ownerConfig: OwnerConfig | undefined) {
    this.#connectMs = connectMs;
    this.#poolWait = poolWait;
    this.#pool = pool;
    this.#leasePool = leasePool;
    this.#readyPool = readyPool;
    this.#owner = owner;
    this.#ownerConfig = ownerConfig;
    this.schema = schema;
    this.where = where;
    this.#busyTimeoutMs = busyTimeoutMs;
    this.dialect = postgresDialect(schema, { testClock });
    if (owner) this.#watch(owner);
  }

  /** The owner lock lives on its own connection: when that connection ends or fails (the database restarted, a failover,
   *  an operator killed it), the lock may be gone and another server may take the schema. From then this store refuses
   *  every call (StoreOwned), never writing beside a server that may hold the schema now, and takes the lock back
   *  (#retake). */
  #watch(session: OwnerSession): void {
    const lost = () => {
      if (this.#closed || this.#owner !== session || this.#ownerLost) return;
      this.#ownerLost = new StoreOwned(`the owner lock on the Postgres schema ${this.schema} was lost (its connection ended): this server is taking it back, and refuses every call until it holds it again`);
      void this.#retake(session);
    };
    session.client.on("error", lost);
    session.client.on("end", lost);
  }

  /** Takes the owner lock back on a fresh connection, after OWNER_RETAKE_DELAY_MS (a server waiting for the schema takes
   *  it first). Held by this server's own lost session (the database not yet told its client is gone: a partition), that
   *  session is ended and the lock taken. Held by another server, or not taken within ownerWaitMs, it is lost for good:
   *  every call is refused from then, and onOwnerLost is told, so the process exits and its platform restarts it. */
  async #retake(old: OwnerSession): Promise<void> {
    const config = this.#ownerConfig!;
    const until = Date.now() + OWNER_RETAKE_DELAY_MS + config.waitMs;
    await sleep(OWNER_RETAKE_DELAY_MS);
    while (!this.#closed) {
      const asked = await tryOwner(config.url, this.schema, this.#connectMs, this.where, config.shared).catch(() => undefined);
      if (asked && "taken" in asked) {
        if (this.#closed) return void (await asked.taken.client.end().catch(() => undefined));
        // While the lock was not held, a newer server may have taken the schema, migrated it and let it go: this build
        // serves only the schema it opened, so a schema it does not know gives the lock up for good.
        const unknown = config.check ? await answered(config.check(asked.taken.client), OWNER_ASK_MS, "the schema's check").catch((error: Error) => `its schema could not be read (${error.message})`) : undefined;
        if (unknown !== undefined) {
          await asked.taken.client.end().catch(() => undefined);
          return this.#lostForGood(new StoreOwned(`the owner lock on the Postgres schema ${this.schema} was taken back, but ${unknown}: this server no longer serves the store`));
        }
        // Closed while the schema was checked: close() ended only the old session, so this one lets the lock go here.
        if (this.#closed) return void (await asked.taken.client.end().catch(() => undefined));
        this.#owner = asked.taken;
        this.#watch(asked.taken);
        this.#ownerLost = undefined;
        // The mark was on the lost session.
        if (this.#serving) await this.markServing();
        return;
      }
      const holder = asked?.heldBy;
      if (holder && holder.pid === old.pid && holder.startedAt === old.startedAt) {
        // This server's own session, its client gone but its backend not: ended, so its lock comes back.
        await endSession(config.url, old.pid, this.#connectMs);
      } else if (holder && !(config.shared && holder.shared)) {
        // One that shares the store takes nothing from this server: only a server waiting to hold it alone keeps this
        // one from its share for a moment, and it asks again.
        return this.#lostForGood(new StoreOwned(`another server took the store in the Postgres schema ${this.schema} after this server's owner lock was lost: this server no longer holds it`));
      }
      if (Date.now() >= until) {
        return this.#lostForGood(new StoreOwned(`the owner lock on the Postgres schema ${this.schema} was lost and could not be taken back within ${Math.round(config.waitMs / 1000)} s: this server no longer holds the store`));
      }
      await sleep(OWNER_POLL_MS);
    }
  }

  #lostForGood(error: StoreOwned): void {
    if (this.#closed) return;
    this.#ownerLost = error;
    this.#ownerConfig?.onLost?.(error);
  }

  /** The pool on `url` in `schema`, and (owner) the owner lock: StoreOwned when another server holds the schema. */
  static async open({ url, schema, owner = false, shared = false, busyTimeoutMs = 10_000, poolSize = 10, testClock = false, connectTimeoutMs = STORE_CONNECT_TIMEOUT_MS, poolWaitMs = STORE_WRITE_DEADLINE_MS, ownerWaitMs = OWNER_WAIT_MS, onOwnerWait, onOwnerLost, ownerCheck, handoff }: PgConnectionOptions): Promise<PgConnection> {
    if (!SCHEMA_NAME.test(schema)) throw new TypeError(`the store's schema is a lower-case name of letters, digits and underscores, not ${JSON.stringify(schema)}`);
    // The database's end of the keepalives (KEEPALIVE_IDLE_S): a vanished client's session, and its locks, ended in ~25 s.
    const keepalives = `-c tcp_keepalives_idle=${KEEPALIVE_IDLE_S} -c tcp_keepalives_interval=5 -c tcp_keepalives_count=3`;
    const session = `-c search_path=${schema} -c lock_timeout=${Math.max(0, Math.floor(busyTimeoutMs))} -c synchronous_commit=on ${keepalives}`;
    const connectMs = Math.max(1, Math.floor(connectTimeoutMs));
    // Never below the connect's bound: a busy pool's wait is waited out longer than a database that does not answer.
    const poolWait = Math.max(connectMs, Math.floor(poolWaitMs));
    const where = postgresWhere(url, schema);
    // Two bounds on getting a connection, each in one place, each counted in the time this process could run
    // (runnableDeadline). A new connection's connect and startup: connectMs, on the client itself (storeClient), so a
    // database that does not answer is refused fast. A wait in the pool's queue while every client is in use (a runner's
    // loops' commits behind one another): poolWait (StorePool), so a busy pool of a database that answers is waited out to
    // a write's own deadline, never failed at connectMs.
    // keepAlive: this end's TCP keepalives, from KEEPALIVE_IDLE_S (pg's default delay, 0, is the OS's 2 h).
    const tcp = { keepAlive: true, keepAliveInitialDelayMillis: KEEPALIVE_IDLE_S * 1_000 };
    // Every connection named for its schema, as the lease's and the owner lock's are: pg_stat_activity tells which
    // store holds each one.
    const config: pg.PoolConfig = { connectionString: url, options: session, types, max: poolSize, allowExitOnIdle: true, application_name: `agentrun-store:${schema}`, Client: storeClient(connectMs), ...tcp };
    let lock: OwnerSession | undefined;
    const waitMs = Math.max(0, Math.floor(ownerWaitMs));
    if (owner && handoff) {
      lock = await waitAsStandby(url, schema, connectMs, where, waitMs, handoff, onOwnerWait, shared);
    } else if (owner) {
      // Another server's lock is waited for (a deploy's old server draining and stopping), asked again every
      // OWNER_POLL_MS, up to waitMs; past it StoreOwned. Its keepalives: OWNER_SESSION.
      const until = Date.now() + waitMs;
      let told = false;
      for (;;) {
        const asked = await tryOwner(url, schema, connectMs, where, shared);
        if ("taken" in asked) {
          lock = asked.taken;
          break;
        }
        if (Date.now() >= until) {
          throw new StoreOwned(`another server holds the store in the Postgres schema ${schema}${waitMs > 0 ? `, and still held it after ${Math.round(waitMs / 1000)} s` : ""}`);
        }
        if (!told) {
          told = true;
          onOwnerWait?.(`another server holds the store in the Postgres schema ${schema}: waiting up to ${Math.round(waitMs / 1000)} s for it to let go`);
        }
        await sleep(OWNER_POLL_MS);
      }
    }
    // Its clients in node-postgres's pipeline mode: a statement is written to the socket at once, behind any still
    // unanswered, each with its own Sync, and answered in order. A caller that awaits each statement waits as it always
    // did; one that sends several before awaiting (a journal commit's checks, a transaction's writes and its COMMIT:
    // transaction) waits for one round trip for all of them, not one each: on a database a network hop away that is most
    // of a step's time.
    const pool = new StorePool({ ...config, pipeline: true }, poolWait);
    // The lease connection: one more, for renewing claims only (TransactionOptions.lease), so a renew never waits for a
    // client behind the pool's other work, whatever the runner's loops hold.
    // Its connection named for its schema, as the owner lock's is. A lease connection whose backend dies while idle is
    // dropped by the pool (its 'error', handled below) and the next renew opens a fresh one within the connect deadline.
    // Kept, never idled out (idleTimeoutMillis 0; pg-pool's default lets an idle client go after 10 s), so a renew does
    // not open a fresh connection, and meet a database out of connections, every interval.
    const leasePool = new StorePool({ ...config, max: 1, application_name: `agentrun-store-lease:${schema}`, idleTimeoutMillis: 0 }, poolWait);
    // The readiness connection: one more, for the server's readiness reads only (readiness), so requests holding every
    // client of the pool never make GET /v2/health read as failing. Opened at the first such read (a runner's store makes
    // none), kept as the lease's is, and a wait for it bounded by the connect's bound, never a busy pool's longer one.
    const readyPool = new StorePool({ ...config, max: 1, application_name: `agentrun-store-ready:${schema}`, idleTimeoutMillis: 0 }, connectMs);
    // A client's error (its backend ended, the server went away) is never an unhandled event: an idle client's reaches
    // the pool ('error', below; the pool drops it), and a checked-out one's, which pg-pool does not listen for, its own
    // listener here. The call using it still fails, through its query's rejection.
    for (const each of [pool, leasePool, readyPool]) {
      each.on("error", () => undefined);
      each.on("connect", (fresh) => fresh.on("error", () => undefined));
    }
    const made = new PgConnection(pool, lock, schema, busyTimeoutMs, where, testClock, connectMs, { ms: poolWait, size: poolSize }, leasePool, readyPool, lock ? { url, waitMs, onLost: onOwnerLost, check: ownerCheck, shared } : undefined);
    made.#url = url;
    return made;
  }

  /** The channel a run queued in this schema is told on (NOTIFY): its run id as the payload, a hint to claim now and never
   *  a source of truth (a runner's poll finds the run without it). One per schema, within Postgres's 63-byte names. */
  get #queuedChannel(): string {
    return `agentrun_queued_${this.schema}`.slice(0, 63);
  }

  /** Tells every runner listening on this schema (listenQueued), in any process, that run `runId` was just committed
   *  queued. After the commit, on its own: a NOTIFY that fails is never the write's failure. */
  notifyQueued(runId: string): void {
    if (this.#closed || this.#ownerLost) return;
    void this.#single({ sql: "SELECT pg_notify(?, ?)", params: [this.#queuedChannel, runId] }).catch(() => undefined);
  }

  /** Calls `listener` with each run id queued in this schema by any process (notifyQueued), over one connection of its
   *  own held while any listener is: LISTEN. A lost connection is opened again after LISTEN_RETRY_MS; what is queued
   *  meanwhile the runner's poll finds. Answers the unsubscribe. */
  listenQueued(listener: (runId: string) => void): () => void {
    this.#queuedListeners.add(listener);
    void this.#listen();
    return () => {
      this.#queuedListeners.delete(listener);
      if (this.#queuedListeners.size === 0) this.#unlisten();
    };
  }

  async #listen(): Promise<void> {
    if (this.#listener || this.#listening || this.#closed || this.#url === undefined || this.#queuedListeners.size === 0) return;
    this.#listening = true;
    const client = new (storeClient(this.#connectMs))({ connectionString: this.#url, types, application_name: `agentrun-store-listen:${this.schema}`, keepAlive: true, keepAliveInitialDelayMillis: KEEPALIVE_IDLE_S * 1_000 });
    let ended = false;
    const lost = () => {
      ended = true;
      if (this.#listener !== client) return;
      this.#listener = undefined;
      void client.end().catch(() => undefined);
      this.#retryListen();
    };
    client.on("error", lost);
    client.on("end", lost);
    client.on("notification", (message) => {
      if (message.channel !== this.#queuedChannel) return;
      for (const listener of [...this.#queuedListeners]) {
        try {
          listener(message.payload ?? "");
        } catch {
          // A listener's failure is its own.
        }
      }
    });
    try {
      await client.connect();
      await answered(client.query(`LISTEN "${this.#queuedChannel}"`), OWNER_ASK_MS, "the LISTEN for queued runs");
    } catch {
      await destroyed(client);
      this.#listening = false;
      return this.#retryListen();
    }
    this.#listening = false;
    if (this.#closed || this.#queuedListeners.size === 0) return void (await client.end().catch(() => undefined));
    // Lost between the LISTEN's answer and here: nothing holds it yet, so the retry is this one's to start.
    if (ended) {
      await destroyed(client);
      return this.#retryListen();
    }
    this.#listener = client;
  }

  #retryListen(): void {
    if (this.#closed || this.#queuedListeners.size === 0 || this.#listening) return;
    this.#listening = true;
    setTimeout(() => {
      this.#listening = false;
      void this.#listen();
    }, LISTEN_RETRY_MS).unref();
  }

  #unlisten(): void {
    const client = this.#listener;
    this.#listener = undefined;
    void client?.end().catch(() => undefined);
  }

  /** `work`, counted in flight, refused after close. A connection it never got in time is StoreDeadline, naming the
   *  database's place. */
  #call<T>(work: () => Promise<T>): Promise<T> {
    if (this.#closed) return Promise.reject(new StoreClosed());
    if (this.#ownerLost) return Promise.reject(this.#ownerLost);
    const running = work().catch((error: unknown) => {
      if (connectTimedOut(error)) throw connectDeadline(this.where, this.#connectMs);
      if (says(error, POOL_WAIT_TIMEOUT)) throw poolBusy(this.where, this.#poolWait.ms, this.#poolWait.size);
      throw error;
    });
    this.#inFlight.add(running);
    const done = () => void this.#inFlight.delete(running);
    running.then(done, done);
    return running;
  }

  /** One statement on its own (autocommit) on a client of the pool, bounded past both a transaction's deadline and the
   *  busy wait (lock_timeout), so a statement waiting on a lock gets the database's StoreBusy first: unanswered past it,
   *  its client is let go (destroyed) and the call is Unanswered. The bound is of the time this process could run, as a
   *  transaction's deadline is, under a wall-clock ceiling (answered): a statement answered while other work held the
   *  event loop is read once the hold ends. */
  #single(statement: Statement, pool: pg.Pool = this.#pool): Promise<StatementResult> {
    return this.#call(async () => {
      let client: pg.PoolClient;
      try {
        client = await pool.connect();
      } catch (error) {
        throw typed(error);
      }
      try {
        const bound = Math.max(DEFAULT_TRANSACTION_DEADLINE_MS, this.#busyTimeoutMs) + 2_000;
        const result = await answered(step(client, statement, (index) => this.#columnsOf(index, client)), bound, "a statement", answerCeiling(bound));
        client.release();
        return result;
      } catch (error) {
        // A statement's own failure leaves its client fine; a silent or dead one is destroyed, never handed out again.
        client.release(error instanceof Unanswered || deadConnection(error) ? (error as Error) : undefined);
        throw error;
      }
    });
  }

  /** `statements`, each on its own (autocommit), in order, on the lease connection (TransactionOptions.lease's), all of
   *  them bounded by the wall clock from the call (`deadlineMs`, at most LEASE_DEADLINE_MS): a claim renew in one round
   *  trip for each chunk of claims. Once sent, a statement lands in the database whatever this process does next, so a
   *  hold of the event loop after it costs it nothing while its answer came within the bound (wallBound reads an arrived
   *  answer before it expires). Past the bound it is StoreDeadline and the client is let go (destroyed); whether the
   *  statement in flight landed is then unknown, and the caller takes the whole call as not renewed. */
  async leaseAll<T extends object>(statements: readonly { readonly sql: string; readonly params: readonly SqliteValue[] }[], deadlineMs: number = LEASE_DEADLINE_MS): Promise<T[][]> {
    const ms = Math.min(deadlineMs, LEASE_DEADLINE_MS);
    return this.#call(async () => {
      let expired = false;
      let bound: { clear(): void } | undefined;
      const deadline = new Promise<never>((_, reject) => {
        bound = wallBound(ms, () => {
          expired = true;
          reject(new StoreDeadline(ms));
        });
      });
      deadline.catch(() => undefined);
      try {
        const connecting = this.#leasePool.connect();
        let client: pg.PoolClient;
        try {
          client = await Promise.race([connecting, deadline]);
        } catch (error) {
          if (expired) connecting.then((unused) => unused.release(), () => undefined);
          throw error instanceof StoreDeadline ? error : typed(error);
        }
        try {
          const answers: T[][] = [];
          for (const { sql, params } of statements) {
            const result = await Promise.race([step(client, { sql, params: [...params] }, (index) => this.#columnsOf(index, client)), deadline]);
            answers.push(result.rows as T[]);
          }
          client.release();
          return answers;
        } catch (error) {
          // A statement's own failure leaves its client fine; one past the bound may be silent, and is destroyed.
          client.release(expired ? (error as Error) : undefined);
          throw error;
        }
      } finally {
        bound?.clear();
      }
    });
  }

  /** `statement` on its own (#single), sent once more when it is a plain read (pureRead) and its first client was found
   *  dead as it was sent (deadConnection): a pooled connection the database dropped while it sat idle (a restart, a
   *  failover). The retry runs on a connection opened for it, in a pool of its own: after a failover every idle client of
   *  the pool may be dead, and the pool would hand out the next one. A second failure is the call's. Anything else is sent
   *  once: a write, or a statement that may act, could have landed before the connection died. */
  async #read(statement: Statement): Promise<StatementResult> {
    try {
      return await this.#single(statement);
    } catch (error) {
      if (!pureRead(statement.sql) || !deadConnection(error)) throw error;
      const fresh = new StorePool({ ...this.#pool.options, max: 1 }, this.#connectMs);
      fresh.on("error", () => undefined);
      fresh.on("connect", (client) => client.on("error", () => undefined));
      try {
        return await this.#single(statement, fresh);
      } finally {
        await fresh.end().catch(() => undefined);
      }
    }
  }

  async get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return (await this.#read({ sql, params })).rows[0] as T | undefined;
  }

  async all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return (await this.#read({ sql, params })).rows as T[];
  }

  /** One statement on its own (autocommit), its changes counted: the shared code's run outside a transaction. */
  async runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return (await this.#single({ sql, params })).changes;
  }

  write(statements: readonly Statement[], { full = false }: { full?: boolean } = {}): Promise<StatementResult[]> {
    // Statements whose answers decide nothing (no `expect`) are sent together with the COMMIT behind them (Tx.later): one
    // round trip once BEGIN has answered, not one each. One with an `expect` is stepped, each answered before the next.
    if (statements.every((statement) => statement.expect === undefined)) {
      return this.transaction(async (tx) => statements.map((statement) => tx.later!(statement)), { full }).then((results) => Promise.all(results));
    }
    return this.transaction(async (tx) => {
      const results: StatementResult[] = [];
      for (const statement of statements) results.push(await tx.step(statement));
      return results;
    }, { full });
  }

  /** A transaction on one client of the pool: READ COMMITTED for a write (its locks are explicit, dialect.ts); REPEATABLE
   *  READ READ ONLY for a read, one snapshot. Its statements are bounded by its deadline (statement_timeout), and a callback
   *  still running at the deadline is answered StoreDeadline while the rollback follows its statement in flight. Every
   *  commit is durable (synchronous_commit on), so `full` asks nothing more; but a `lazy` one (TransactionOptions.lazy)
   *  sets synchronous_commit off for itself alone, in the BEGIN's own round trip, and its COMMIT waits for no fsync. */
  transaction<T>(callback: (transaction: Tx) => Promise<T>, options: TransactionOptions = {}): Promise<T> {
    const { read = false, lease = false } = options;
    const lazy = options.lazy === true && !read && options.full !== true;
    // fromCall: the deadline runs from the call, so the wait for a client counts against it (the client got past it is
    // let go unused, nothing begun); else from the begin. A lease's renew runs on the store's own lease connection, never
    // behind the pool's other work, and all of it within LEASE_DEADLINE_MS of its call (TransactionOptions.lease).
    const deadlineMs = lease ? Math.min(options.deadlineMs ?? LEASE_DEADLINE_MS, LEASE_DEADLINE_MS) : (options.deadlineMs ?? DEFAULT_TRANSACTION_DEADLINE_MS);
    const fromCall = lease || (options.fromCall ?? false);
    const calledAt = Date.now();
    return this.#call(async () => {
      const pool = lease ? this.#leasePool : this.#pool;
      let client: pg.PoolClient;
      try {
        const connecting = pool.connect();
        if (!fromCall) client = await connecting;
        else {
          let timer: NodeJS.Timeout | undefined;
          const late = new Promise<"late">((resolve) => {
            timer = setTimeout(() => resolve("late"), Math.max(0, deadlineMs - (Date.now() - calledAt)));
          });
          let got: pg.PoolClient | "late";
          try {
            got = await Promise.race([connecting, late]);
          } finally {
            clearTimeout(timer);
          }
          if (got === "late") {
            connecting.then((unused) => unused.release(), () => undefined);
            throw new StoreDeadline(deadlineMs);
          }
          client = got;
        }
      } catch (error) {
        throw error instanceof StoreDeadline ? error : typed(error);
      }
      const leftMs = fromCall ? deadlineMs - (Date.now() - calledAt) : deadlineMs;
      if (leftMs <= 0) {
        client.release();
        throw new StoreDeadline(deadlineMs);
      }
      let live = true;
      let broken: Error | undefined;
      // The database may end the session while the transaction waits between statements (its idle-in-transaction timeout:
      // this process held up past the deadline and its slack): heard here, a statement or the commit after it answers
      // StoreDeadline (home_busy, retryable), since the database rolled the transaction back and nothing of it was written.
      let ended: Error | undefined;
      const onEnded = (error: Error) => {
        ended ??= error;
      };
      client.on("error", onEnded);
      const lost = (error: unknown): StoreDeadline | undefined => (ended !== undefined || sessionEnded(error) ? new StoreDeadline(deadlineMs) : undefined);
      const check = () => {
        if (!live) throw new Error("the store's transaction is over: its handle takes no more statements");
      };
      // A unique violation names its index; its columns are read on this transaction's own client once it is rolled back,
      // never on a second client of the pool, which a pool of one does not have (the read would wait out the deadline).
      let rolledBack = false;
      const columnsOf = async (index: string) => {
        if (!rolledBack) {
          rolledBack = true;
          await client.query("ROLLBACK");
        }
        return this.#columnsOf(index, client);
      };
      // BEGIN, sent and not awaited (below): `begun` settles with its answer. Until then only a statement that starts with
      // SELECT is sent behind it (pipelined, the same round trip): were BEGIN ever to fail, such a statement would run on its
      // own and write nothing, and its answer is held until BEGIN's, so the callback meets BEGIN's error first. Any other
      // statement waits for BEGIN's answer before it is sent, so no write ever runs outside the transaction.
      // Statements keep the order they are asked in: once one waits for BEGIN's answer, every one asked after it waits too.
      let begun: Promise<void> = Promise.resolve();
      let beginAnswered = false;
      // BEGIN's own failure, in the store's words (typed), as it was when BEGIN was awaited on its own: never read as the
      // session's end (lost) when a statement behind it meets it.
      let beginError: Error | undefined;
      let holding = false;
      // SELECTs that act (pg_advisory_xact_lock, set_config, any function with side effects) also match /^SELECT/; never
      // pipeline such a statement ahead of BEGIN: if BEGIN failed it would run in autocommit. The journal commit's own
      // (its row's FOR KEY SHARE / FOR UPDATE, lockKey's pg_advisory_xact_lock) are the one exception, on purpose: a
      // transaction-scoped lock taken in autocommit is let go as that statement ends, and no write is sent before BEGIN
      // has answered. A session-scoped effect (pg_advisory_lock, set_config(..., false)) must wait for BEGIN.
      const reads = (sql: string) => /^\s*SELECT\b/i.test(sql);
      // The statements sent with Tx.later, not yet answered: the COMMIT goes behind them, and the transaction resolves once
      // they and it have answered.
      const laters = new Set<Promise<StatementResult>>();
      // Each statement's run ends after the one sent before it (`settledBefore`): a statement sent behind one that failed
      // (pipelined) is judged once that failure is known, so it answers the first failure, never the aborted block's.
      let settledBefore: Promise<void> = Promise.resolve();
      const run = async (statement: Statement) => {
        check();
        // A statement that failed has aborted the transaction (or rolled it back): no later statement of it runs.
        if (broken) throw broken;
        const before = settledBefore;
        let settle = () => {};
        settledBefore = new Promise<void>((resolve) => (settle = resolve));
        try {
          if (!beginAnswered && (holding || !reads(statement.sql))) {
            holding = true;
            await begun;
          }
          // Sent now (step writes it before its first await). A statement answered after BEGIN failed is never this
          // transaction's: BEGIN's error is the one met.
          const answer = step(client, statement, columnsOf, deadlineMs);
          answer.catch(() => undefined);
          if (!beginAnswered) await begun;
          return await answer;
        } catch (error) {
          await before;
          // A statement that failed has aborted the transaction: no later statement of it runs. On a session the database
          // ended, it is the transaction's deadline. Statements sent behind one that failed (pipelined) fail with the
          // aborted transaction's own error: the first failure is the one each of them answers.
          const failure = broken ?? (error === beginError ? beginError : (lost(error) ?? (error as Error)));
          broken ??= failure;
          throw failure;
        } finally {
          settle();
        }
      };
      const tx: Tx = {
        dialect: this.dialect,
        step: (statement) => run(statement),
        later: (statement) => {
          // Its answer decides nothing but its own success: a statement whose rows decide (expect) is stepped instead.
          if (statement.expect !== undefined) throw new TypeError("a statement with an expect is stepped (its answer decides whether to commit), never sent later");
          const answer = run(statement);
          answer.catch(() => undefined);
          laters.add(answer);
          return answer;
        },
        exec: async (sql) => void (await run({ sql })),
        run: async (sql, ...params) => void (await run({ sql, params })),
        runCounted: async (sql, ...params) => (await run({ sql, params })).changes,
        get: async <R extends object>(sql: string, ...params: SqliteValue[]) => (await run({ sql, params })).rows[0] as R | undefined,
        all: async <R extends object>(sql: string, ...params: SqliteValue[]) => (await run({ sql, params })).rows as R[],
      };
      const ms = Math.max(1, Math.floor(leftMs));
      // The deadline runs from before BEGIN: a connection that went silent (open, never answering: a load balancer's idle
      // drop, a failover) is bounded from its first statement on, not only once BEGIN has answered. Past it the client is
      // let go with the error, which destroys its socket (Postgres rolls a dead session's transaction back), never
      // waiting on a ROLLBACK that a silent connection would never answer.
      // Counted from its begin, the deadline is the time this process could run (store/deadline.ts runnableDeadline, the
      // rule SQLite's keeps): a statement answered while other work held the event loop waited behind it, and that time
      // was no statement's, so a write that was fine is never rolled back for it. Counted from its call (a lease's), it is
      // the wall clock's.
      let timer: RunnableDeadline | undefined;
      const deadlineAt = performance.now() + ms;
      const deadline = new Promise<never>((_, reject) => {
        const expire = () => reject(new StoreDeadline(deadlineMs));
        if (fromCall) {
          const wall = wallBound(ms, expire);
          timer = { clear: () => wall.clear(), held: () => 0 };
        } else timer = runnableDeadline(ms, expire);
      });
      deadline.catch(() => undefined);
      const abandon = (error: Error) => {
        live = false;
        timer?.clear();
        client.off("error", onEnded);
        // Its socket destroyed here: with no query in flight (a deadline between statements) pg's own end would send a
        // Terminate and wait for a FIN a silent connection never answers.
        (client as unknown as { connection?: { stream?: { destroy(): void } } }).connection?.stream?.destroy();
        client.release(error);
      };
      // statement_timeout: a statement still running at the deadline (a lock wait) is cancelled by the database itself;
      // idle_in_transaction_session_timeout: a transaction whose client vanished between statements is ended, its locks
      // let go (IDLE_IN_TRANSACTION_SLACK_MS). Not awaited here: the callback's first statements go behind it (run's rule),
      // and its answer is raced with the deadline wherever it is awaited.
      begun = Promise.race([client.query(`${read ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : "BEGIN"}; SET LOCAL statement_timeout = ${ms}; SET LOCAL idle_in_transaction_session_timeout = ${ms + IDLE_IN_TRANSACTION_SLACK_MS}${lazy ? "; SET LOCAL synchronous_commit = off" : ""}`), deadline]).then(
        () => void (beginAnswered = true),
        (error: unknown) => {
          beginError = error instanceof StoreDeadline ? error : typed(error, deadlineMs);
          throw beginError;
        },
      );
      begun.catch(() => undefined);
      let value: T;
      try {
        const running = callback(tx);
        running.catch(() => undefined);
        value = await Promise.race([running, deadline]);
        // A callback that sent nothing still meets BEGIN's answer before its commit.
        await begun;
      } catch (error) {
        if (error instanceof StoreDeadline) {
          abandon(error);
          throw error;
        }
        // BEGIN failed (met by a statement, or after the callback): the client let go, its socket destroyed, as before
        // when BEGIN was awaited on its own.
        const failedBegin = await begun.then(() => undefined, (failure: unknown) => failure as Error);
        if (failedBegin !== undefined) {
          abandon(failedBegin);
          throw failedBegin;
        }
        live = false;
        timer?.clear();
        client.off("error", onEnded);
        await rollBackAndRelease(client);
        throw error;
      }
      live = false;
      timer?.clear();
      // Ended before its commit is sent: nothing of it was written, and the commit is never sent on a gone session.
      const endedBefore = ended;
      try {
        if (endedBefore) throw endedBefore;
        // A callback that caught a failed statement's error and went on still rolls back: Postgres aborted the transaction.
        if (broken) throw broken;
        // Behind the statements sent with Tx.later and not yet answered (pipelined: one round trip for them and it). In a
        // transaction block a statement that failed aborts it, and the COMMIT behind it answers ROLLBACK: nothing landed,
        // and the transaction rejects with that statement's own error.
        // Bounded as its transaction's deadline is: of the time this process could run from its begin, under a wall-clock
        // ceiling (answered), so a hold of the event loop after the COMMIT is sent is never counted against it (the answer
        // waits in the socket while the loop is held); of the wall clock's from its call.
        const commitMs = Math.max(COMMIT_FLOOR_MS, deadlineAt + (timer?.held() ?? 0) - performance.now());
        const ceilingMs = fromCall ? undefined : answerCeiling(commitMs);
        const commit = answered(client.query("COMMIT"), commitMs, "its commit", ceilingMs);
        commit.catch(() => undefined);
        // Answered in order, so the statements ahead of the COMMIT have their answers once it has (their settling may lag
        // by a few ticks, so it is still waited for). A COMMIT that fails first (unanswered within its bound, a connection
        // silent since BEGIN) ends the wait: those statements are never answered, and it goes on to its cleanup below.
        // Once the COMMIT has answered, what a statement may still wait on is a failed one's error lookup (its unique
        // index's columns: columnsOf, a ROLLBACK and a catalog read on this client): it gets the commit's bound again, and
        // past it the client is let go (Unanswered), never waited on with nothing left to end the wait.
        if (laters.size > 0) {
          const settled = Promise.allSettled([...laters]);
          await Promise.race([settled, commit.then(() => answered(settled, commitMs, "a statement sent before its commit", ceilingMs), () => undefined)]);
        }
        const committed = await commit;
        if (broken) throw broken;
        if ((committed as { command?: string }).command === "ROLLBACK") throw new Error("the store's Postgres rolled the transaction back at its commit");
      } catch (error) {
        if (endedBefore !== undefined || (error as { code?: unknown } | null)?.code === "25P03") {
          client.off("error", onEnded);
          client.release(error as Error);
          if (read) return value;
          throw new StoreDeadline(deadlineMs);
        }
        client.off("error", onEnded);
        if (error instanceof Unanswered) {
          client.release(error);
          // A read's snapshot has nothing to land: what it read stands.
          if (read) return value;
          throw error;
        }
        await rollBackAndRelease(client);
        throw typed(error, deadlineMs);
      }
      client.off("error", onEnded);
      client.release();
      return value;
    });
  }

  /** This store's readiness reads (the server's GET /v2/health: an agent's row, the runners' rows), each one statement on
   *  its own on the readiness connection, never waiting for a client of the pool: the pool may be full of requests that
   *  hold their clients while the server is busy, and the server is still ready. Reads only: a write is refused. Refused
   *  after close, and while the owner lock is not held, as every call is. */
  get readiness(): StoreConnection {
    const readsOnly = () => Promise.reject(new TypeError("the store's readiness connection takes reads alone"));
    return {
      dialect: this.dialect,
      where: this.where,
      get: async <T extends object>(sql: string, ...params: SqliteValue[]) => (await this.#single({ sql, params }, this.#readyPool)).rows[0] as T | undefined,
      all: async <T extends object>(sql: string, ...params: SqliteValue[]) => (await this.#single({ sql, params }, this.#readyPool)).rows as T[],
      write: readsOnly,
      transaction: readsOnly,
      // This connection's close ends it.
      close: async () => undefined,
    };
  }

  /** The database's clock (ms): the runner compares its own with it at its start. */
  async clock(): Promise<number> {
    return Number((await this.get<{ now: string | number }>("SELECT (extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now"))!.now);
  }

  /** One client of the pool for setup (migrations), released after `work`. With `deadlineMs`, `work` unanswered past it is
   *  Unanswered and its client destroyed, never waited on (a read that runs on a timer: Store.schemaState). The deadline
   *  starts once a client is in hand: taking one waits as every call's does (a new connection's connect timeout, or a full
   *  pool's wait), so a read can take that long beside it. */
  async withClient<T>(work: (client: pg.PoolClient) => Promise<T>, deadlineMs?: number): Promise<T> {
    return this.#call(async () => {
      const client = await this.#pool.connect();
      try {
        const result = await (deadlineMs === undefined ? work(client) : answered(work(client), deadlineMs, "a read of the schema's version"));
        client.release();
        return result;
      } catch (error) {
        client.release(error instanceof Unanswered || error instanceof SetupTransactionUncertain ? error : undefined);
        throw error;
      }
    });
  }

  /** How long a statement waits for a lock (lock_timeout). */
  get busyTimeoutMs(): number {
    return this.#busyTimeoutMs;
  }

  /** Waits for every call in flight, then ends the pool and lets the owner lock go. */
  /** Says, on the owner lock's session, that this server drains to hand the store over (it takes the draining mark there):
   *  a standby that still finds it holding the lock past its takeoverAfterMs ends that session (waitAsStandby). Nothing
   *  on a store that holds no owner lock. Never throws: a mark not taken leaves the drain as it was. */
  async markDraining(): Promise<void> {
    const client = this.#owner?.client;
    if (!client || this.#closed || this.#ownerLost) return;
    await answered(client.query(`SELECT pg_try_advisory_lock${this.#ownerConfig?.shared ? "_shared" : ""}(hashtext($1), hashtext('draining'))`, [this.schema]), OWNER_ASK_MS, "the draining mark").catch(() => undefined);
  }

  /** Says this server answers callers now, to the others that share its store (standbyWaiting): held shared on the owner
   *  lock's session. A mark that cannot be made only costs a draining server its full wait for another. */
  async markServing(): Promise<void> {
    this.#serving = true;
    const client = this.#owner?.client;
    if (!client || !this.#ownerConfig?.shared || this.#closed || this.#ownerLost) return;
    await answered(client.query("SELECT pg_try_advisory_lock_shared(hashtext($1), hashtext('serving'))", [this.schema]), OWNER_ASK_MS, "the serving mark").catch(() => undefined);
  }

  /** Whether another server is there for this schema's callers once this one stops: a standby waiting to take it over
   *  (its standby mark held: waitAsStandby), or one that shares the store, answers callers (its serving mark: one still
   *  starting holds the owner lock before it can) and does not drain. Read on the owner lock's
   *  session; false when it cannot be read, so a drain that cannot tell waits as one with no standby does. */
  async standbyWaiting(): Promise<boolean> {
    const client = this.#owner?.client;
    if (!client || this.#closed || this.#ownerLost) return false;
    try {
      if ((await holdersOf(client, this.schema, "standby")).length > 0) return true;
      if (!this.#ownerConfig?.shared) return false;
      const draining = new Set((await holdersOf(client, this.schema, "draining")).map((holder) => holder.pid));
      return (await holdersOf(client, this.schema, "serving")).some((holder) => holder.pid !== this.#owner?.pid && !draining.has(holder.pid));
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await Promise.allSettled([...this.#inFlight]);
    await this.#pool.end().catch(() => undefined);
    await this.#leasePool.end().catch(() => undefined);
    await this.#readyPool.end().catch(() => undefined);
    this.#queuedListeners.clear();
    this.#unlisten();
    await this.#owner?.client.end().catch(() => undefined);
  }
}
