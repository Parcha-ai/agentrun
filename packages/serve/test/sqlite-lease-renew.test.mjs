// A claim's renew on SQLite (a transaction asked with `lease`: store.ts renew and renewMany) is never answered after
// the calls queued before it on the same connection. A runner's one connection takes its loops' commits in order, and
// on a slow disk each holds the database's write lock a while: a renew queued behind them would wait for all of them,
// past its lease. A lease transaction waits only for the one write that holds the lock when it is asked, and not at all
// for a read.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const { Connection } = await import("../dist/store/sqlite/connection.js");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// How long each slow write holds the write lock (a commit on a starved disk), and how many are queued.
const HOLD_MS = 800;
const QUEUED = 5;

async function connection(t) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-lease-"));
  const db = await Connection.open(join(dir, "store.sqlite"));
  t.after(async () => {
    await db.close().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  });
  await db.write([{ sql: "CREATE TABLE runs (id TEXT PRIMARY KEY, claimed_until INTEGER)" }, { sql: "CREATE TABLE log (n INTEGER)" }, { sql: "INSERT INTO runs VALUES ('run-1', 0)" }]);
  return db;
}

/** A write that holds the write lock `HOLD_MS` before it commits, as a commit on a starved disk does. */
const slowWrite = (db, n) =>
  db.transaction(async (tx) => {
    await tx.run("INSERT INTO log VALUES (?)", n);
    await sleep(HOLD_MS);
  });

/** A renew as the store sends it: one update, on the lease. Resolves how long it took from its call. */
async function renew(db, until) {
  const asked = performance.now();
  await db.transaction(async (tx) => tx.run("UPDATE runs SET claimed_until = ? WHERE id = 'run-1'", until), { lease: true });
  return performance.now() - asked;
}

test("a renew asked behind a queue of slow writes on its connection waits only for the one holding the lock", async (t) => {
  const db = await connection(t);
  const writes = Array.from({ length: QUEUED }, (_, n) => slowWrite(db, n));
  // The first write holds the lock; the others wait in the connection's queue.
  await sleep(50);
  const tookMs = await renew(db, 42);
  assert.ok(tookMs < 2 * HOLD_MS, `the renew took ${Math.round(tookMs)} ms: it waited behind the ${QUEUED} writes queued before it (${QUEUED * HOLD_MS} ms), not only the one holding the lock (${HOLD_MS} ms)`);
  await Promise.all(writes);
  assert.deepEqual((await db.all("SELECT n FROM log")).map(({ n }) => n), [0, 1, 2, 3, 4], "the queued writes all land, in their order");
  assert.equal((await db.get("SELECT claimed_until FROM runs")).claimed_until, 42);
});

test("a renew asked behind a long read on its connection is answered at once", async (t) => {
  const db = await connection(t);
  // One snapshot held open 2 s: it takes no write lock.
  const reading = db.transaction(async (tx) => {
    await tx.all("SELECT * FROM runs");
    await sleep(2_000);
  }, { read: true });
  await sleep(50);
  const tookMs = await renew(db, 7);
  assert.ok(tookMs < 1_000, `the renew took ${Math.round(tookMs)} ms behind a read that holds no lock`);
  await reading;
  assert.equal((await db.get("SELECT claimed_until FROM runs")).claimed_until, 7);
});

// The renew's deadline counts from its call, whatever it waits for: the lease connection's first open (a worker and the
// database file on a starved disk), and, where that open fails, its turn on the connection's own queue.
const DEADLINE_MS = 600;

/** Connection.open, for the lease connection's open only, held `stallMs` then answered by `outcome` ("open": opened as
 *  ever, else refused). Put back at the test's end. */
function leaseOpen(t, stallMs, outcome = "open") {
  const open = Connection.open;
  Connection.open = async (...args) => {
    await sleep(stallMs);
    if (outcome !== "open") throw new Error("the lease connection's worker could not start");
    return open.apply(Connection, args);
  };
  t.after(() => { Connection.open = open; });
}

test("a renew whose lease connection's open stalls past the renew's deadline fails at that deadline, and the calls queued behind it go on", async (t) => {
  const db = await connection(t);
  leaseOpen(t, 4 * DEADLINE_MS);
  const asked = performance.now();
  const renewing = db.transaction(async (tx) => tx.run("UPDATE runs SET claimed_until = 5 WHERE id = 'run-1'"), { lease: true, deadlineMs: DEADLINE_MS })
    .then(() => ({ renewed: performance.now() - asked }), (error) => ({ error, failed: performance.now() - asked }));
  // A read on the connection's own queue, asked after the renew: it waits for the renew, and no longer.
  const read = db.get("SELECT claimed_until FROM runs").then(() => performance.now() - asked);
  const outcome = await renewing;
  assert.equal(outcome.renewed, undefined, `the renew waited past its ${DEADLINE_MS} ms deadline for the lease connection's open and renewed after ${Math.round(outcome.renewed)} ms`);
  assert.equal(outcome.error?.name, "StoreDeadline", String(outcome.error));
  assert.ok(outcome.failed < DEADLINE_MS + 300, `the renew failed ${Math.round(outcome.failed)} ms after its call`);
  const readMs = await read;
  assert.ok(readMs < DEADLINE_MS + 300, `the read queued behind the renew waited ${Math.round(readMs)} ms: the queue was held past the renew's deadline`);
  assert.equal((await db.get("SELECT claimed_until FROM runs")).claimed_until, 0, "nothing of the renew written");
});

test("a renew whose lease connection does not open takes its turn on the connection's queue within the same deadline from its call", async (t) => {
  const db = await connection(t);
  const writes = Array.from({ length: QUEUED }, (_, n) => slowWrite(db, n));
  await sleep(50);
  leaseOpen(t, DEADLINE_MS / 3, "refused");
  const asked = performance.now();
  const outcome = await db.transaction(async (tx) => tx.run("UPDATE runs SET claimed_until = 6 WHERE id = 'run-1'"), { lease: true, deadlineMs: DEADLINE_MS })
    .then(() => ({ renewed: performance.now() - asked }), (error) => ({ error, failed: performance.now() - asked }));
  assert.equal(outcome.renewed, undefined, `the renew renewed ${Math.round(outcome.renewed)} ms after its call, behind the ${QUEUED} writes queued before it, past its ${DEADLINE_MS} ms deadline`);
  assert.equal(outcome.error?.name, "StoreDeadline", String(outcome.error));
  assert.ok(outcome.failed < DEADLINE_MS + 300, `the renew failed ${Math.round(outcome.failed)} ms after its call`);
  await Promise.all(writes);
  assert.equal((await db.get("SELECT claimed_until FROM runs")).claimed_until, 0, "nothing of the renew written");
});

test("a renew on an in-memory database, which has one connection only, runs on it in its turn", async () => {
  const db = await Connection.open(":memory:");
  try {
    await db.write([{ sql: "CREATE TABLE runs (id TEXT PRIMARY KEY, claimed_until INTEGER)" }, { sql: "INSERT INTO runs VALUES ('run-1', 0)" }]);
    await renew(db, 9);
    assert.equal((await db.get("SELECT claimed_until FROM runs")).claimed_until, 9);
  } finally {
    await db.close();
  }
});
