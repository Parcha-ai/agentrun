// A pooled connection the database dropped while it sat idle (a restart, a failover) is found dead only when the next
// statement is sent on it: the socket is reset (ECONNRESET). A plain read (GET /v2/runs, /v2/runs/{id}, /v2/agents/{id}:
// runs.list, runs.get, agents.get) is sent once more on another connection and answers; a second reset is the call's, as
// before. A write, in a transaction or on its own, is never sent twice.
import assert from "node:assert/strict";
import { connect, createServer } from "node:net";
import { test } from "node:test";
import { queued, storeOn } from "./store-helpers.mjs";
import { PG_URL, postgresOnly, schemaOf } from "./store-target.mjs";

const { openPostgresStore, PgConnection } = await import("../dist/store/index.js");

const ONLY = postgresOnly("a pooled Postgres connection reset under a statement");

/** A loopback link to the test Postgres whose next `armed` chunks from a client each reset that client's connection
 *  instead of reaching the database: a statement (or a new connection's startup) sent on a connection already dead.
 *  `failover()` makes every connection open now dead (each reset at its next chunk), as a failover leaves a pool's idle
 *  clients; connections opened after it are fine. */
async function resettingLink(t) {
  const target = new URL(PG_URL);
  const sockets = new Set();
  const clients = new Set();
  const dead = new Set();
  const link = { armed: 0, resets: 0, open: () => clients.size, failover: () => clients.forEach((each) => dead.add(each)) };
  const server = createServer((socket) => {
    const upstream = connect(Number(target.port || 5432), target.hostname);
    for (const each of [socket, upstream]) {
      sockets.add(each);
      each.on("error", () => undefined);
    }
    clients.add(socket);
    socket.on("close", () => clients.delete(socket));
    socket.on("data", (chunk) => {
      if (dead.has(socket) || link.armed > 0) {
        if (!dead.delete(socket)) link.armed--;
        link.resets++;
        upstream.destroy();
        return void socket.resetAndDestroy();
      }
      upstream.write(chunk);
    });
    upstream.on("data", (chunk) => socket.writable && socket.write(chunk));
    socket.on("close", () => upstream.destroy());
    upstream.on("close", () => socket.destroy());
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => {
    for (const socket of sockets) socket.destroy();
    server.close(resolve);
  }));
  const url = new URL(PG_URL);
  url.host = `127.0.0.1:${server.address().port}`;
  link.url = url.toString();
  return link;
}

/** A run in a store of the test's own, and a runner's store on its schema through a resetting link, its pool of one
 *  connection warmed by a first read. */
async function readerThroughLink(t, poolSize = 1) {
  const { store, file } = await storeOn(t);
  await queued(store);
  const link = await resettingLink(t);
  const reader = await openPostgresStore({ url: link.url, schema: schemaOf(file), role: "runner", poolSize });
  t.after(() => reader.close());
  assert.equal((await reader.runs.get("run-1"))?.id, "run-1");
  return { link, reader, schema: schemaOf(file) };
}

test("a read whose pooled connection is reset as it is sent answers from a fresh connection: GET /v2/runs/{id}, /v2/agents/{id}, /v2/runs", ONLY, async (t) => {
  const { link, reader } = await readerThroughLink(t);
  // Each answer or its error, so a read that fails is this test's assertion failing, naming the error.
  const answer = (read) => read.catch((error) => error.message);
  link.armed = 1;
  assert.deepEqual(await answer(reader.runs.get("run-1").then((run) => run?.id)), "run-1");
  link.armed = 1;
  assert.deepEqual(await answer(reader.agents.get("agent-1").then((agent) => agent?.id)), "agent-1");
  link.armed = 1;
  assert.deepEqual(await answer(reader.runs.list({}).then((runs) => runs.map((run) => run.id))), ["run-1"]);
  assert.equal(link.resets, 3, "each read met a reset connection first");
});

test("after a failover that left every idle client of a pool of three dead, a read answers: its retry is on a connection opened for it, never the next dead one", ONLY, async (t) => {
  const { link, reader } = await readerThroughLink(t, 3);
  // Three reads at once, until the pool holds three clients (each read takes one while it runs).
  for (let tries = 0; link.open() < 3 && tries < 50; tries++) await Promise.all([1, 2, 3].map(() => reader.runs.get("run-1")));
  assert.equal(link.open(), 3, "the pool holds three warmed clients");
  link.failover();
  const answer = await reader.runs.get("run-1").then((run) => run?.id, (error) => error.message);
  assert.equal(answer, "run-1");
  assert.equal(link.resets, 1, "one dead client met, then the fresh connection");
});

test("a read reset twice in a row fails as it did before: the store's Postgres error for the reset, tried no third time", ONLY, async (t) => {
  const { link, reader } = await readerThroughLink(t);
  link.armed = 3;
  await assert.rejects(reader.runs.get("run-1"), (error) => error.message === "the store's Postgres: read ECONNRESET" && error.cause?.code === "ECONNRESET");
  assert.equal(link.resets, 2);
  link.armed = 0;
  assert.equal((await reader.runs.get("run-1"))?.id, "run-1", "and the pool serves again");
});

test("a write on a reset connection is never sent again: a transaction's (POST) and a statement's on its own (PATCH)", ONLY, async (t) => {
  const { link, schema } = await readerThroughLink(t);
  const connection = await PgConnection.open({ url: link.url, schema, poolSize: 1 });
  t.after(() => connection.close());
  await connection.get("SELECT 1 AS one");
  link.armed = 2;
  await assert.rejects(connection.write([{ sql: "UPDATE agents SET name = ? WHERE id = ?", params: ["renamed", "agent-1"] }]));
  assert.equal(link.resets, 1, "the transaction was not begun again");
  link.armed = 2;
  await assert.rejects(connection.get("UPDATE agents SET name = ? WHERE id = ? RETURNING id", "renamed", "agent-1"));
  assert.equal(link.resets, 2, "the UPDATE ... RETURNING was not sent again");
  link.armed = 2;
  await assert.rejects(connection.runCounted("UPDATE agents SET name = ? WHERE id = ?", "renamed", "agent-1"));
  assert.equal(link.resets, 3, "the counted UPDATE was not sent again");
  link.armed = 0;
  assert.equal((await connection.get("SELECT name FROM agents WHERE id = ?", "agent-1"))?.name, "agent-1", "and none of them landed");
});

test("only one plain SELECT counts as a read that may be sent twice; a write, a row lock or a function that acts does not", async () => {
  const { pureRead } = await import("../dist/store/postgres/connection.js");
  for (const read of ["SELECT id FROM runs WHERE id = ?", "  select count(*) AS n FROM agents"]) assert.equal(pureRead(read), true, read);
  for (const act of ["UPDATE agents SET name = ? RETURNING id", "INSERT INTO runs (id) VALUES (?) RETURNING id", "WITH gone AS (DELETE FROM runs RETURNING id) SELECT id FROM gone", "SELECT 1 FROM runs WHERE id = ? FOR UPDATE", "SELECT 1 FROM runs WHERE id = ? FOR KEY SHARE", "SELECT pg_notify(?, ?)", "SELECT pg_advisory_lock(1)", "SELECT set_config('a.b', ?, false)", "SELECT nextval('s')", "SELECT 1; DELETE FROM runs", "VACUUM", "SELECT * INTO copied FROM runs", "SELECT \"pg_notify\"(?, ?)", "SELECT \"set_config\"('a.b', ?, false)", "SELECT \"nextval\" ('s')", "SELECT public.\"acts\"(?)"]) assert.equal(pureRead(act), false, act);
});
