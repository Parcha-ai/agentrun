// The store's Postgres answers read while this process's own event loop was held (a long synchronous build: a run's view
// of a long journal). A COMMIT, and a statement on its own, are bounded by the time the process could run, as the
// transaction's deadline and getting a connection are (store/deadline.ts runnableDeadline): an answer that came during a
// hold is read once the hold ends, never refused as Unanswered by a timer due during the hold. A database that
// never answers is still refused within a wall-clock ceiling however often the process is held.
import assert from "node:assert/strict";
import { test } from "node:test";
import { dropSchema, freshSchema, PG_URL, postgresOnly } from "./store-target.mjs";

const { ANSWER_CEILING_MS, answered, PgConnection } = await import("../dist/store/postgres/connection.js");

const ONLY = postgresOnly("the Postgres connection's bound on a commit's answer");

/** Holds this process's event loop for `ms`: synchronous work, as a long view build is. */
function hold(ms) {
  const until = performance.now() + ms;
  while (performance.now() < until);
}

async function connectionFor(t, options = {}) {
  const schema = await freshSchema();
  t.after(() => dropSchema(schema));
  const connection = await PgConnection.open({ url: PG_URL, schema, ...options });
  t.after(() => connection.close());
  return { connection, schema };
}

test("a write whose COMMIT is answered while the event loop is held past the commit's bound lands, never Unanswered", ONLY, async (t) => {
  // A pool of one: the client the write ran on is the one the next call gets, unless the commit let it go (destroyed).
  const { connection, schema } = await connectionFor(t, { poolSize: 1 });
  await connection.transaction(async (tx) => {
    await tx.exec(`CREATE SCHEMA ${schema}`);
    await tx.exec("CREATE TABLE marks (n integer)");
  });
  // A 300 ms deadline: its COMMIT's bound is the 1 s floor. The loop is held 1.5 s from just after the COMMIT is sent
  // (the callback's return is a microtask chain to the send; the hold runs in the check phase after it), so the
  // database's answer waits in the socket past the bound.
  let pid;
  const wrote = connection.transaction(async (tx) => {
    await tx.run("INSERT INTO marks (n) VALUES (?)", 1);
    pid = (await tx.get("SELECT pg_backend_pid() AS pid")).pid;
    setImmediate(() => hold(1_500));
    return "done";
  }, { deadlineMs: 300 });
  assert.equal(await wrote, "done");
  assert.deepEqual(await connection.all("SELECT n FROM marks"), [{ n: 1 }]);
  assert.equal((await connection.get("SELECT pg_backend_pid() AS pid")).pid, pid, "the commit's client was kept, not let go");
});

test("a statement on its own answered while the event loop is held past its 12 s bound is read, never Unanswered", ONLY, async (t) => {
  const { connection } = await connectionFor(t, { poolSize: 1 });
  const pid = (await connection.get("SELECT pg_backend_pid() AS pid")).pid;
  // The statement's bound is a transaction's deadline and 2 s (12 s). It is sent on the pool's one client, the database
  // answers 200 ms on, and the loop is held from 50 ms on for 12.5 s: past the bound, inside its 36 s wall-clock ceiling.
  // The hold runs in the check phase (setImmediate), as a request's work does outside the timers phase: held inside a
  // timer's callback, Node's timers phase would not look at the clock again before the poll phase read the answer.
  const read = connection.get("SELECT pg_sleep(0.2), 1 AS one, pg_backend_pid() AS pid");
  read.catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 50));
  await new Promise((resolve) => setImmediate(resolve));
  hold(12_500);
  const row = await read;
  assert.equal(row.one, 1);
  assert.equal(row.pid, pid);
  assert.equal((await connection.get("SELECT pg_backend_pid() AS pid")).pid, pid, "the statement's client was kept, not let go");
});

test("an answer that arrives while the event loop is held past its bound is taken, not Unanswered", async () => {
  let answer;
  const query = new Promise((resolve) => (answer = resolve));
  const asked = answered(query, 300, "a statement", ANSWER_CEILING_MS);
  asked.catch(() => undefined);
  // The answer is read after the hold, in a later phase of the loop than its timers, as a socket's answer is (the poll
  // phase): the bound's timer, due 700 ms before the hold ends, runs first.
  setImmediate(() => {
    hold(1_000);
    setImmediate(() => answer("answered"));
  });
  assert.equal(await asked, "answered");
});

test("a query never answered is still Unanswered at its bound of the time this process could run", async () => {
  const started = performance.now();
  const refused = await answered(new Promise(() => undefined), 300, "a statement", ANSWER_CEILING_MS).then(() => undefined, (error) => error);
  const took = performance.now() - started;
  assert.equal(refused?.name, "Unanswered");
  assert.match(refused.message, /did not answer a statement within 300 ms/);
  assert.ok(took >= 280 && took < 1_500, `refused at its bound (${Math.round(took)} ms)`);
});

test("a query never answered is refused within its wall-clock ceiling while the event loop is held again and again", async () => {
  // Held 400 ms of every 410: the 300 ms bound alone would take some 2 s of wall time. A 1 s wall-clock ceiling refuses
  // it by then and the hold after.
  let holding = true;
  const holds = (async () => {
    while (holding) {
      hold(400);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  })();
  const started = performance.now();
  let refused;
  try {
    refused = await answered(new Promise(() => undefined), 300, "a statement", 1_000).then(() => undefined, (error) => error);
  } finally {
    holding = false;
    await holds;
  }
  const took = performance.now() - started;
  assert.equal(refused?.name, "Unanswered");
  assert.ok(took < 1_000 + 1_000, `refused within the ceiling and a hold or two (${Math.round(took)} ms)`);
});

test("an answer's wall-clock ceiling is at least 12 s, above the longest hold seen in prod (10 s)", () => {
  assert.equal(ANSWER_CEILING_MS, 12_000);
});
