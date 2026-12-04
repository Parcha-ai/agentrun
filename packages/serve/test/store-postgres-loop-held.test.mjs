// The store's Postgres connection when this process's own event loop is held (a long synchronous build: a run's view of a
// long journal). Getting a connection is bounded by the time the process could run, as an open transaction's deadline is
// (store/deadline.ts runnableDeadline): a connect or a wait for a busy pool's client that spans a hold is not refused for
// time the database never had. A host that takes the connection and never answers is still refused within its bound
// (store-postgres.test.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { dropSchema, freshSchema, PG_URL, postgresOnly } from "./store-target.mjs";

const { PgConnection } = await import("../dist/store/postgres/connection.js");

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
  // The pool has no client yet: this read opens one, its connect under way as the loop is held.
  const read = connection.get("SELECT 1 AS one");
  read.catch(() => undefined);
  hold(900);
  const row = await read;
  assert.equal(row.one, 1);
});

test("a call waiting for a busy pool's one client across a hold of the event loop longer than its wait gets the client once it is let go", ONLY, async (t) => {
  const connection = await connectionFor(t, { poolSize: 1, connectTimeoutMs: 300, poolWaitMs: 300 });
  // The pool's one client, opened before.
  assert.equal((await connection.get("SELECT 1 AS one")).one, 1);
  // Held by a transaction that lets it go 100 ms on; a read waits for it, and the loop is held past both.
  const busy = connection.transaction(async (tx) => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    return tx.step({ sql: "SELECT 1 AS one", params: [] });
  });
  const waiting = connection.get("SELECT 2 AS two");
  waiting.catch(() => undefined);
  hold(900);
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
