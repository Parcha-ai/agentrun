// The Postgres connection's pipeline (store/postgres/connection.ts): its pool's clients write each statement at once, so
// statements sent together are one round trip; a transaction's BEGIN goes ahead of its first SELECTs unanswered, while a
// write never leaves before BEGIN has answered; a statement sent with Tx.later rides with the COMMIT behind it, and one
// that fails rolls the whole transaction back with its own error. Counted at the wire (fixtures/round-trip-proxy.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { client, dropSchema, freshSchema, PG_URL, postgresOnly } from "./store-target.mjs";

const { PgConnection, StoreConstraint } = await import("../dist/store/index.js");
const { roundTripProxy } = await import("./fixtures/round-trip-proxy.mjs");

const ONLY = postgresOnly("the Postgres connection's pipeline");

/** A schema of the test's own with one table `t (k int PRIMARY KEY)`, and a connection to it through a counting proxy. */
async function setup(t) {
  const schema = await freshSchema();
  t.after(() => dropSchema(schema));
  const c = await client();
  try {
    await c.query(`CREATE SCHEMA ${schema}`);
    await c.query(`CREATE TABLE ${schema}.t (k int PRIMARY KEY)`);
  } finally {
    await c.end();
  }
  const proxy = await roundTripProxy(t, PG_URL);
  const connection = await PgConnection.open({ url: proxy.url, schema });
  t.after(() => connection.close());
  // A first statement opens the pool's connection, so the counts below are the transactions' own.
  await connection.get("SELECT 1 AS warm");
  const trips = async (work) => {
    const before = proxy.count();
    const value = await work();
    return { value, trips: proxy.count() - before };
  };
  const rows = async () => (await connection.all("SELECT k FROM t ORDER BY k")).map((row) => row.k);
  return { connection, proxy, trips, rows };
}

test("statements sent together are one round trip: a transaction's first SELECTs ride with its BEGIN, and writes sent later ride with its COMMIT", ONLY, async (t) => {
  const { connection, trips, rows } = await setup(t);
  // BEGIN and two SELECTs, then the COMMIT.
  const reads = await trips(() => connection.transaction(async (tx) => Promise.all([tx.get("SELECT 1 AS a"), tx.get("SELECT 2 AS b")])));
  assert.deepEqual(reads.value, [{ a: 1 }, { b: 2 }]);
  assert.equal(reads.trips, 2, "BEGIN with its SELECTs, then the COMMIT");
  // BEGIN with a SELECT, then two writes sent later and the COMMIT behind them.
  const later = await trips(() => connection.transaction(async (tx) => {
    const seen = await tx.get("SELECT count(*)::int AS n FROM t");
    tx.later({ sql: "INSERT INTO t VALUES (?)", params: [1] });
    tx.later({ sql: "INSERT INTO t VALUES (?)", params: [2] });
    return seen.n;
  }));
  assert.equal(later.value, 0);
  assert.equal(later.trips, 2, "BEGIN with its SELECT, then the writes with the COMMIT");
  assert.deepEqual(await rows(), [1, 2]);
  // A write of fixed statements: BEGIN, then its statements with the COMMIT behind them.
  const written = await trips(() => connection.write([{ sql: "INSERT INTO t VALUES (?)", params: [3] }, { sql: "INSERT INTO t VALUES (?)", params: [4] }]));
  assert.deepEqual(written.value.map((result) => result.changes), [1, 1]);
  assert.equal(written.trips, 2, "BEGIN, then the writes with the COMMIT");
  assert.deepEqual(await rows(), [1, 2, 3, 4]);
});

test("a lazy transaction's synchronous_commit = off rides in its BEGIN's round trip, its SELECTs with it and its writes with the COMMIT", ONLY, async (t) => {
  const { connection, proxy, trips, rows } = await setup(t);
  const at = proxy.connections.map((one) => one.log.length);
  const lazy = await trips(() => connection.transaction(async (tx) => {
    const [setting, seen] = await Promise.all([tx.get("SELECT current_setting('synchronous_commit') AS s"), tx.get("SELECT count(*)::int AS n FROM t")]);
    tx.later({ sql: "INSERT INTO t VALUES (?)", params: [1] });
    tx.later({ sql: "INSERT INTO t VALUES (?)", params: [2] });
    return [setting.s, seen.n];
  }, { lazy: true }));
  assert.deepEqual(lazy.value, ["off", 0], "the SELECTs pipelined behind BEGIN see the lazy setting");
  assert.equal(lazy.trips, 2, "BEGIN (with SET LOCAL synchronous_commit = off) and its SELECTs, then the writes with the COMMIT");
  assert.deepEqual(await rows(), [1, 2]);
  const begins = proxy.connections.flatMap((one, i) => one.log.slice(at[i] ?? 0)).filter((m) => m.type === "Q" && /^BEGIN/.test(m.sql));
  assert.equal(begins.length, 1);
  assert.match(begins[0].sql, /; SET LOCAL synchronous_commit = off$/, "one simple query: no round trip of its own");
  // A durable one (no lazy) keeps the session's own (on), in the same 2.
  const durable = await trips(() => connection.transaction(async (tx) => {
    const setting = await tx.get("SELECT current_setting('synchronous_commit') AS s");
    tx.later({ sql: "INSERT INTO t VALUES (?)", params: [3] });
    return setting.s;
  }));
  assert.equal(durable.value, "on");
  assert.equal(durable.trips, 2);
  // A lazy commit turned durable mid-flight (a take staged on its way: storage.ts): the SET LOCAL lands before the COMMIT.
  const turned = await connection.transaction(async (tx) => {
    tx.later({ sql: "INSERT INTO t VALUES (?)", params: [4] });
    await tx.run("SET LOCAL synchronous_commit = on");
    return (await tx.get("SELECT current_setting('synchronous_commit') AS s")).s;
  }, { lazy: true });
  assert.equal(turned, "on");
  assert.deepEqual(await rows(), [1, 2, 3, 4]);
});

test("a write never leaves before its transaction's BEGIN has answered", ONLY, async (t) => {
  const { connection, proxy } = await setup(t);
  const at = proxy.connections.map((one) => one.log.length);
  await connection.transaction(async (tx) => {
    tx.later({ sql: "INSERT INTO t VALUES (?)", params: [7] });
  });
  await connection.transaction(async (tx) => {
    await tx.run("INSERT INTO t VALUES (?)", 8);
  });
  const log = proxy.connections.flatMap((one, i) => one.log.slice(at[i] ?? 0));
  assert.equal(log.filter((m) => m.type === "P" && /^INSERT INTO t/.test(m.sql)).length, 2, `both inserts were sent: ${JSON.stringify(log)}`);
  // Every INSERT's Parse comes after the ReadyForQuery that answered its transaction's BEGIN.
  let begun = false;
  for (const message of log) {
    if (message.type === "Q" && /^BEGIN/.test(message.sql)) begun = false;
    else if (message.from === "server" && message.type === "Z") begun = true;
    else if (message.type === "P" && /^INSERT/.test(message.sql)) assert.ok(begun, `an INSERT left before BEGIN answered: ${JSON.stringify(log)}`);
  }
});

test("a statement sent later that fails rolls its whole transaction back, and the transaction rejects with its own error", ONLY, async (t) => {
  const { connection, rows } = await setup(t);
  await connection.write([{ sql: "INSERT INTO t VALUES (?)", params: [1] }]);
  const answers = [];
  const outcome = await connection.transaction(async (tx) => {
    answers.push(tx.later({ sql: "INSERT INTO t VALUES (?)", params: [2] }));
    // Refused by the key: the transaction block is aborted, so the COMMIT behind it answers ROLLBACK.
    answers.push(tx.later({ sql: "INSERT INTO t VALUES (?)", params: [1] }));
    answers.push(tx.later({ sql: "INSERT INTO t VALUES (?)", params: [3] }));
    return "returned";
  }).then((value) => ({ value }), (error) => ({ error }));
  assert.ok(outcome.error instanceof StoreConstraint, `StoreConstraint: ${outcome.error?.name ?? ""} ${outcome.error ?? outcome.value}`);
  const settled = await Promise.allSettled(answers);
  assert.equal(settled[0].status, "fulfilled", "the write before it was answered");
  assert.equal(settled[1].reason, outcome.error, "the failed write's own error");
  // A statement sent behind the failed one answers that same first error, not the aborted block's.
  assert.equal(settled[2].reason, outcome.error, "the write after it answers the first error");
  assert.deepEqual(await rows(), [1], "nothing of the transaction landed");
});

test("a statement whose answer decides (an expect) is never sent later", ONLY, async (t) => {
  const { connection, rows } = await setup(t);
  const outcome = await connection.transaction(async (tx) => {
    tx.later({ sql: "INSERT INTO t VALUES (?)", params: [5] });
    tx.later({ sql: "UPDATE t SET k = k WHERE k = ?", params: [6], expect: { kind: "fenced", runId: "r", epoch: 1 } });
  }).then((value) => ({ value }), (error) => ({ error }));
  assert.ok(outcome.error instanceof TypeError, `refused: ${outcome.error ?? "committed"}`);
  assert.deepEqual(await rows(), [], "the transaction rolled back");
});
