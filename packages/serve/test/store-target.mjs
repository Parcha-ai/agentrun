// Which store the store's tests run on: SQLite by default, Postgres when AGENTRUN_TEST_PG_URL is set (a local one:
// `npm run test:pg:up`, test/pg/compose.yaml). On Postgres every store a test opens is in a schema of its own, made by
// the server's migrations and dropped after the test; a run of this file that crashed leaves schemas behind, and the
// next run of the same file sweeps them first. `raw` reads and writes a store's rows directly, on either database, with
// the same `?` statements.
import { createHash } from "node:crypto";
import { connect, createServer } from "node:net";
import { basename, join } from "node:path";
import { beforeEach } from "node:test";
import { isMainThread, Worker } from "node:worker_threads";

export const PG_URL = process.env.AGENTRUN_TEST_PG_URL || undefined;
/** Whether this run's stores are on Postgres. */
export const onPostgres = PG_URL !== undefined;

/** A test's options that skip it on Postgres, saying which SQLite-only thing it tests. */
export const sqliteOnly = (what) => ({ skip: onPostgres ? `SQLite only: ${what}` : false });
/** node:test's `test` for a file of the SQLite adapter's own tests (its worker, its file, its locks): each of them skipped
 *  on Postgres, saying `what`: the Postgres job doesn't ask such a file for a store there. */
export function sqliteAdapterTests(test, what) {
  if (!onPostgres) return test;
  asked = true;
  const skip = `SQLite only: ${what}`;
  const skipped = (name, options, fn) => (typeof options === "function" ? test(name, { skip }, options) : test(name, { ...options, skip }, fn));
  // node:test's forms too (a file's test.skip, test.todo, test.only), each skipped the same way: a file that calls one
  // must load on Postgres, never fail as a whole.
  return Object.assign(skipped, { skip: skipped, todo: skipped, only: skipped });
}
/** A test's options that skip it on SQLite (a Postgres adapter test). */
export const postgresOnly = (what) => ({ skip: onPostgres ? false : `Postgres only (AGENTRUN_TEST_PG_URL): ${what}` });

const pg = onPostgres ? (await import("pg")).default : undefined;
const { numberParams } = onPostgres ? await import("../dist/store/postgres/connection.js") : {};

/** This test file's tag in its schemas' names: the same for every run of the file, so a later run sweeps an earlier one's
 *  (a process no longer running; sweep). */
const fileTag = createHash("sha256").update(basename(process.argv[1] ?? "unknown")).digest("hex").slice(0, 10);
/** This file's tag, as its schemas' names carry it (a test of the sweep makes such names). */
export const schemaTag = fileTag;
let made = 0;
let swept;

/** int8 as a number, as the store reads it. */
const types = onPostgres ? { getTypeParser: (oid, format) => (oid === 20 ? Number : pg.types.getTypeParser(oid, format)) } : undefined;

/** Whether this process has asked for the test database, or handed its tests to sqliteAdapterTests. */
let asked = false;
/** The test database's address, for a suite that opens the store there by it: counted as asked for. None on SQLite. */
export function askedPgUrl() {
  asked = true;
  return PG_URL;
}
// A file of the Postgres job whose stores are all somewhere else would say nothing about Postgres: it fails, by name.
if (process.env.AGENTRUN_TEST_PG_OPENS === "1" && isMainThread && /\.test\.mjs$/.test(process.argv[1] ?? "")) process.once("exit", () => {
  if (asked) return;
  console.error(`test-pg: ${basename(process.argv[1])} opened no store on Postgres. Open it with serverStoreOnTarget(), storeOn() or stores(), or name the file in NONE_OPENED (scripts/test-pg-files.mjs)`);
  process.exitCode = 1;
});

/** A client of its own on the test database, in `schema` when one is named. */
export async function client(schema) {
  asked = true;
  // Named after its schema, so the schema's drop ends it first (a test that failed with its transaction open).
  const c = new pg.Client({ connectionString: PG_URL, types, application_name: schema ? `agentrun-test:${schema}` : "agentrun-test", ...(schema ? { options: `-c search_path=${schema}` } : {}) });
  c.on("error", () => undefined);
  await c.connect();
  return c;
}

/** Whether process `pid` on this host is still running: its schemas are in use (another run of the same file at once). */
function running(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/** Drops the schemas an earlier run of this file left (once per process): only those of a process no longer running, never
 *  those of another run of the file going on at the same time. Each schema's name carries its process's pid. */
function sweep() {
  swept ??= (async () => {
    const c = await client();
    try {
      const left = await c.query("SELECT nspname FROM pg_namespace WHERE nspname LIKE $1", [`t\\_${fileTag}\\_%`]);
      for (const { nspname } of left.rows) {
        const pid = Number(new RegExp(`^t_${fileTag}_(\\d+)_\\d+$`).exec(nspname)?.[1]);
        if (Number.isSafeInteger(pid) && pid !== process.pid && !running(pid)) await c.query(`DROP SCHEMA IF EXISTS ${nspname} CASCADE`);
      }
    } finally {
      await c.end();
    }
  })();
  return swept;
}

/** A new schema name for one store of this file (Postgres), counted to test `t`, else the one running now (its end checks it). */
export async function freshSchema(t) {
  await sweep();
  const schema = `t_${fileTag}_${process.pid}_${++made}`;
  scopeOf(t)?.schemas.push(schema);
  return schema;
}

/** The tests running now, innermost last: a file's tests run one at a time, and a subtest runs inside its test. Tests that
 *  run side by side name themselves (`t`), as the last one started is not theirs. */
const tests = [];
const scopeOf = (t) => (t ? tests.find((scope) => scope.t === t) : tests.at(-1));

/** On Postgres, the server a test starts opens a schema of its own (AGENTRUN_STORE_URL and AGENTRUN_STORE_SCHEMA, as the
 *  server reads them with no launcher), dropped at the test's end; on SQLite, nothing: the server's data directory. */
export async function serverStoreOnTarget() {
  if (!onPostgres) return;
  const schema = await freshSchema();
  const scope = scopeOf();
  if (scope && !scope.storeEnvRestored) {
    scope.storeEnvRestored = true;
    const before = [process.env.AGENTRUN_STORE_URL, process.env.AGENTRUN_STORE_SCHEMA];
    atTestEnd(() => {
      for (const [name, value] of [["AGENTRUN_STORE_URL", before[0]], ["AGENTRUN_STORE_SCHEMA", before[1]]]) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });
  }
  process.env.AGENTRUN_STORE_URL = PG_URL;
  process.env.AGENTRUN_STORE_SCHEMA = schema;
  atTestEnd(() => dropSchema(schema));
}

/** How long a closed connection's backend may take to leave pg_stat_activity (the client ends its socket, the backend's
 *  exit follows it) before it counts as left open. */
const LEFT_OPEN_WAIT_MS = 5_000;

/** `close` runs at the end of test `t`, else of the one running now, after every after-hook of the test's own (a runner it closes there is
 *  closed first). False when no test is running (a file's before-hook or top level) or on SQLite: the caller closes at
 *  the file's end then. */
export function atTestEnd(close, t) {
  const scope = scopeOf(t);
  if (!scope) return false;
  scope.closers.push(close);
  return true;
}

/** The connections still open to `schemas` (each store's names its schema: the pool's, the lease's, the owner lock's, a
 *  test client's), as "count × application_name (state: query)", waited for up to `waitMs` to close; [] once none is. */
export async function connectionsLeft(schemas, waitMs = LEFT_OPEN_WAIT_MS) {
  const c = await client();
  try {
    const until = Date.now() + waitMs;
    for (;;) {
      const { rows } = await c.query(
        `SELECT application_name AS name, state, left(regexp_replace(query, '\\s+', ' ', 'g'), 100) AS query, count(*)::int AS n FROM pg_stat_activity
          WHERE pid <> pg_backend_pid() AND split_part(application_name, ':', 2) = ANY($1) GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`,
        [schemas],
      );
      if (rows.length === 0 || Date.now() >= until) return rows.map((row) => `${row.n} × ${row.name} (${row.state ?? "no state"}: ${row.query || "no query"})`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  } finally {
    await c.end();
  }
}

/** A test's end: what its helpers handed to atTestEnd closes, then no connection to a schema made in the test may be left
 *  open. A test that leaves one fails here, naming each connection: on CI's Postgres (100 connections, four files at a
 *  time) those of a file's earlier tests pile up until a later test meets "too many clients". */
async function endTest(scope) {
  tests.splice(tests.indexOf(scope), 1);
  const failed = scope.hookErrors.splice(0);
  for (const close of scope.closers.splice(0)) await Promise.resolve().then(close).catch((error) => failed.push(error));
  if (scope.schemas.length > 0) {
    const left = await connectionsLeft(scope.schemas);
    if (left.length > 0) {
      failed.push(new Error(`Postgres connections left open after the test, ${LEFT_OPEN_WAIT_MS / 1000} s after its after-hooks: ${left.join("; ")}. Close every store, pool and client the test opens (t.after), or open it with storeOn, stores or scratchConnection, which close theirs.`));
    }
  }
  if (failed.length > 0) throw failed.length === 1 ? failed[0] : new AggregateError(failed, failed.map((error) => error.message).join(" | "));
}

// Each test's end on Postgres (endTest). The hook added here is the test's first after-hook, so it runs first, and the
// end it adds then runs last: after the test's own hooks, a failing test's too. node:test skips every after-hook still
// to run once one throws, the end with them, so each of the test's own hooks runs caught: its error fails the test at
// the end, after the rest of its hooks and the end have run. (beforeEach's context is the test's own.)
if (onPostgres) {
  beforeEach((t) => {
    const scope = { t, closers: [], schemas: [], hookErrors: [], storeEnvRestored: false };
    tests.push(scope);
    const after = t.after.bind(t);
    t.after = (fn, options) =>
      after(async function (...args) {
        try {
          await fn.apply(this, args);
        } catch (error) {
          scope.hookErrors.push(error);
        }
      }, options);
    after(() => after(() => endTest(scope)));
  });
}

/** Drops `schema` and everything in it, ending first any test client of it still holding a transaction open. A server
 *  still connected to the schema (one a test drops it under) keeps its own transactions going, in its own table order: the
 *  drop takes each table's lock in the order Postgres drops them, so it can meet one of them in a cycle, and Postgres
 *  ends the drop as the victim ("deadlock detected", 40P01). Nothing was dropped (it is one statement), so it is asked
 *  again: the other side's transaction has ended by then. `tries` bounds it. */
export async function dropSchema(schema, tries = 10) {
  const c = await client();
  try {
    await c.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1 AND pid <> pg_backend_pid()", [`agentrun-test:${schema}`]);
    for (let attempt = 1; ; attempt++) {
      try {
        await c.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
        return;
      } catch (error) {
        if (error?.code !== "40P01" || attempt >= tries) throw error;
      }
    }
  } finally {
    await c.end();
  }
}

/** A loopback link to the test Postgres that holds every chunk `ms` each way before it passes it on: each round trip
 *  costs at least 2 × `ms`, whatever the database's own speed (a database a few ms away, as a loaded host's is). Its URL,
 *  and `close()`, which ends it and its connections: call it after the stores opened on the URL are closed. */
export async function farLink(ms) {
  const target = new URL(PG_URL);
  const sockets = new Set();
  const server = createServer((socket) => {
    const upstream = connect(Number(target.port || 5432), target.hostname);
    for (const [from, to] of [[socket, upstream], [upstream, socket]]) {
      sockets.add(from);
      from.setNoDelay(true);
      from.on("error", () => undefined);
      // Timers of one length fire in the order they were set: the chunks keep their order.
      from.on("data", (chunk) => setTimeout(() => to.writable && to.write(chunk), ms));
      from.on("close", () => setTimeout(() => to.destroy(), ms));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = new URL(PG_URL);
  url.host = `127.0.0.1:${server.address().port}`;
  return {
    url: url.toString(),
    close: () => new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(resolve);
    }),
  };
}

/** A store's place as a test passes it around: SQLite's file path, or "pg:<schema>". */
export const schemaOf = (place) => (typeof place === "string" && place.startsWith("pg:") ? place.slice(3) : undefined);

/** Everything the store at `place` holds at rest, as [where, bytes]: on SQLite its file (required: an unreadable file
 *  fails, never passes having read nothing) and the -wal and -shm beside it when they are there (a fresh write sits in
 *  the WAL first); on Postgres every value of every column of every table in its schema (text and JSON as their text,
 *  bytea as its bytes, the rest as their text). A secret is at rest in the store when one of them holds its bytes. */
export async function storeAtRest(place) {
  const schema = schemaOf(place);
  if (schema === undefined) {
    const { readFileSync } = await import("node:fs");
    const found = [[place, readFileSync(place)]];
    for (const side of [`${place}-wal`, `${place}-shm`]) {
      try {
        found.push([side, readFileSync(side)]);
      } catch {}
    }
    return found;
  }
  const c = await client(schema);
  try {
    const tables = (await c.query("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY 1", [schema])).rows.map((row) => row.name);
    if (tables.length === 0) throw new Error(`no tables in the schema ${schema}: nothing was read`);
    const found = [];
    for (const table of tables) {
      for (const [index, row] of (await c.query(`SELECT * FROM ${table}`)).rows.entries()) {
        for (const [column, value] of Object.entries(row)) {
          if (value === null || value === undefined) continue;
          found.push([`${table}[${index}].${column}`, Buffer.isBuffer(value) ? value : Buffer.from(typeof value === "string" ? value : String(value), "utf8")]);
        }
      }
    }
    return found;
  } finally {
    await c.end();
  }
}

/** raw()'s SQLite connection, its statements on a worker thread (fixtures/raw-sqlite-worker.mjs). node:sqlite waits for a
 *  write lock synchronously, and a store this process opened (a test's in-process server or runner) commits an open
 *  transaction from this thread: a write waiting here held it up until the wait ran out, "database is locked" at any
 *  timeout. Rows, bytes and errors (message, code, errcode) come back as node:sqlite gives them. */
async function sqliteRaw(file, { readOnly, timeout }) {
  const worker = new Worker(new URL("./fixtures/raw-sqlite-worker.mjs", import.meta.url), { workerData: { file, readOnly, timeout } });
  const waiting = new Map();
  let next = 1, lost;
  worker.on("message", ({ id, ok, value, error }) => {
    const waiter = waiting.get(id);
    if (!waiter) return;
    waiting.delete(id);
    // Idle, the worker keeps the process alive no more than the connection on this thread did.
    if (waiting.size === 0) worker.unref();
    if (ok) waiter.resolve(value);
    else waiter.reject(Object.assign(new Error(error.message), { code: error.code, errcode: error.errcode, errstr: error.errstr }));
  });
  const fail = (error) => {
    lost ??= error;
    for (const waiter of waiting.values()) waiter.reject(lost);
    waiting.clear();
  };
  worker.on("error", fail);
  worker.on("exit", (code) => fail(new Error(`raw()'s SQLite worker for ${file} exited (${code})`)));
  const ask = (id, message) => new Promise((resolve, reject) => {
    if (lost) return reject(lost);
    waiting.set(id, { resolve, reject });
    worker.ref();
    if (message) worker.postMessage({ id, ...message });
  });
  const send = (op, sql, params) => ask(next++, { op, sql, params });
  try {
    await ask(0);
  } catch (error) {
    await worker.terminate();
    throw error;
  }
  return {
    kind: "sqlite",
    run: (sql, ...params) => send("run", sql, params),
    get: (sql, ...params) => send("get", sql, params),
    all: (sql, ...params) => send("all", sql, params),
    exec: async (sql) => void (await send("exec", sql)),
    close: async () => {
      try {
        await send("close");
      } finally {
        await worker.terminate();
      }
    },
  };
}

/** Direct access to a store's rows at `place` (raw SQL with `?` parameters, on either database): run (its changes), get,
 *  all, exec (statements with no parameters), close. Bytes read back as Uint8Array on both. `timeout`: how long a SQLite
 *  write waits for a live server's or runner's write to end (a loaded box can hold one past the default). A SQLite
 *  connection's statements run on a worker thread of its own (sqliteRaw), so that wait never holds this thread. */
export async function raw(place, { readOnly = false, timeout = 5_000 } = {}) {
  const schema = schemaOf(place);
  if (schema === undefined) return sqliteRaw(place, { readOnly, timeout });
  const c = await client(schema);
  // Rows as SQLite's raw reads give them: bytes as a plain Uint8Array (ints are numbers already: client()'s parser).
  const plain = (row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, Buffer.isBuffer(value) ? new Uint8Array(value) : value]));
  const query = (sql, params) => c.query(numberParams(sql), params.map((value) => (value instanceof Uint8Array && !Buffer.isBuffer(value) ? Buffer.from(value) : value)));
  return {
    kind: "postgres",
    client: c,
    run: async (sql, ...params) => ({ changes: (await query(sql, params)).rowCount ?? 0 }),
    get: async (sql, ...params) => {
      const row = (await query(sql, params)).rows[0];
      return row === undefined ? undefined : plain(row);
    },
    all: async (sql, ...params) => (await query(sql, params)).rows.map(plain),
    exec: async (sql) => void (await c.query(sql)),
    close: async () => c.end(),
  };
}

/** The store's claim on run `id` taken from its runner, as a lost one's. */
export async function loseClaim(data, id) {
  const db = await raw(join(data, "store.sqlite"));
  await db.exec(`UPDATE runs SET runner = NULL, claimed_until = 0, epoch = epoch + 1 WHERE id = '${id}'`);
  await db.close();
}

/** A test server's runner is this checkout's, its version before `expect_mode`'s floor: its row written as a release's. */
export const releasedRunners = async ({ data }) => {
  // The store that test's server opened: Postgres where it asked for one (serverStoreOnTarget), else its data directory's.
  const schema = onPostgres ? process.env.AGENTRUN_STORE_SCHEMA : undefined;
  const db = await raw(schema ? `pg:${schema}` : join(data, "store.sqlite"));
  const version = "UPDATE runners SET version = '0.1.0-beta.570'";
  const set = `BEGIN ${version} WHERE runner = NEW.runner; END`;
  await db.exec(schema
    // Only a row that says another: Postgres runs a trigger on its own write again.
    ? `CREATE FUNCTION released() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.version <> '0.1.0-beta.570' THEN ${version} WHERE runner = NEW.runner; END IF; RETURN NEW; END $$;
       CREATE TRIGGER released_put AFTER INSERT ON runners FOR EACH ROW EXECUTE FUNCTION released();
       CREATE TRIGGER released_beat AFTER UPDATE OF version ON runners FOR EACH ROW EXECUTE FUNCTION released(); ${version};`
    : `CREATE TRIGGER released_put AFTER INSERT ON runners ${set}; CREATE TRIGGER released_beat AFTER UPDATE OF version ON runners ${set}; ${version};`);
  await db.close();
};
