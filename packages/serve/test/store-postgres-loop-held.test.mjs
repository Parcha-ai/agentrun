// The store's Postgres connection when this process's own event loop is held (a long synchronous build: a run's view of a
// long journal). Getting a connection is bounded by the time the process could run, as an open transaction's deadline is
// (store/deadline.ts runnableDeadline): a connect or a wait for a busy pool's client that spans a hold is not refused for
// time the database never had. A host that takes the connection and never answers is still refused within its bound
// (store-postgres.test.mjs).
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { test } from "node:test";
import { dropSchema, freshSchema, PG_URL, postgresOnly } from "./store-target.mjs";

const { GETTING_CEILING, PgConnection, STORE_CONNECT_TIMEOUT_MS, StorePool } = await import("../dist/store/postgres/connection.js");

const ONLY = postgresOnly("the Postgres connection's bounds on getting a connection");

/** Holds this process's event loop for `ms`: synchronous work, as a long view build is. */
function hold(ms) {
  const until = performance.now() + ms;
  while (performance.now() < until);
}

async function connectionFor(t, options) {
  const schema = await freshSchema();
  t.after(() => dropSchema(schema));
  const connection = await PgConnection.open({ url: PG_URL, schema, ...options });
  t.after(() => connection.close());
  return connection;
}

test("a new connection whose connect spans a hold of this process's event loop longer than its connect deadline lands: the database answered", ONLY, async (t) => {
  const connection = await connectionFor(t, { connectTimeoutMs: 300 });
  // The pool has no client yet: this read opens one, its connect under way as the loop is held 600 ms: past its 300 ms
  // deadline, inside its 900 ms wall-clock ceiling (GETTING_CEILING).
  const read = connection.get("SELECT 1 AS one");
  read.catch(() => undefined);
  hold(600);
  const row = await read;
  assert.equal(row.one, 1);
});

test("a call waiting for a busy pool's one client across a hold of the event loop longer than its wait gets the client once it is let go", ONLY, async (t) => {
  const connection = await connectionFor(t, { poolSize: 1, connectTimeoutMs: 300, poolWaitMs: 300 });
  // The pool's one client, opened before.
  assert.equal((await connection.get("SELECT 1 AS one")).one, 1);
  // Held by a transaction that lets it go 100 ms on; a read waits for it, and the loop is held past both (600 ms: past
  // the 300 ms wait, inside its 900 ms wall-clock ceiling, GETTING_CEILING).
  const busy = connection.transaction(async (tx) => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    return tx.step({ sql: "SELECT 1 AS one", params: [] });
  });
  const waiting = connection.get("SELECT 2 AS two");
  waiting.catch(() => undefined);
  hold(600);
  await busy;
  const row = await waiting;
  assert.equal(row.two, 2);
});

test("a connect that does not land within its deadline of the time this process could run is still refused, a hold before it notwithstanding", ONLY, async (t) => {
  // The pool's wait is the bound a full pool's caller meets; a hold that ended before the call counts nothing.
  const connection = await connectionFor(t, { poolSize: 1, connectTimeoutMs: 300, poolWaitMs: 300 });
  assert.equal((await connection.get("SELECT 1 AS one")).one, 1);
  hold(500);
  let letGo;
  const busy = connection.transaction(async () => new Promise((resolve) => (letGo = resolve)));
  await new Promise((resolve) => setTimeout(resolve, 20));
  const started = performance.now();
  const refused = await connection.get("SELECT 2 AS two").then(() => undefined, (error) => error);
  const took = performance.now() - started;
  letGo();
  await busy;
  assert.equal(refused?.name, "StoreDeadline", `refused as a deadline: ${refused ?? "it got the client"}`);
  assert.match(refused.message, /came free within 300 ms/);
  assert.ok(took >= 280 && took < 2_000, `refused at its bound (${Math.round(took)} ms)`);
});

/** A host that takes a connection and never answers (a database gone silent), on a free local port. */
async function silentHost(t) {
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    return new Promise((resolve) => server.close(resolve));
  });
  return server.address().port;
}

test("a database that never answers is refused within the wall-clock ceiling of its connect deadline, while the event loop is held again and again", async (t) => {
  const port = await silentHost(t);
  const connection = await PgConnection.open({ url: `postgres://agentrun@127.0.0.1:${port}/agentrun`, schema: "agentrun", connectTimeoutMs: 300 });
  t.after(() => connection.close().catch(() => undefined));
  // Held 400 ms of every 410: about 60 ms of each cycle counts as time the process could run, so the 300 ms deadline
  // alone would take some 2 s of wall time. Its ceiling, three times its length, refuses it by 900 ms and the hold after.
  let holding = true;
  const holds = (async () => {
    while (holding) {
      hold(400);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  })();
  const started = performance.now();
  const refused = await connection.get("SELECT 1 AS one").then(() => undefined, (error) => error);
  const took = performance.now() - started;
  holding = false;
  await holds;
  assert.equal(refused?.name, "StoreDeadline", `refused as a deadline: ${refused ?? "it connected"}`);
  assert.match(refused.message, /within 300 ms: it does not answer/);
  assert.ok(took < 300 * 3 + 600, `refused within the ceiling and one hold (${Math.round(took)} ms)`);
});

test("the ceiling on getting a connection is three times its bound: a 4 s connect is refused by 12 s of wall time however the process is held", () => {
  assert.equal(GETTING_CEILING, 3);
  assert.equal(STORE_CONNECT_TIMEOUT_MS * GETTING_CEILING, 12_000);
});

test("a call refused at its wait for a busy pool leaves the pool's queue then: the client let go later goes back to the pool, to no one", ONLY, async (t) => {
  const pool = new StorePool({ connectionString: PG_URL, max: 1 }, 200);
  pool.on("error", () => undefined);
  const held = await pool.connect();
  let released = false;
  t.after(async () => {
    if (!released) held.release();
    await pool.end();
  });
  const refused = await pool.connect().then((client) => client.release(), (error) => error);
  assert.match(String(refused?.message), /timeout exceeded when trying to connect/);
  assert.equal(pool.waitingCount, 0, "no waiter left in the queue");
  held.release();
  released = true;
  assert.equal(pool.idleCount, 1, "the client is idle in the pool, handed to no waiter");
});
