// Postgres migration 0041 (run_attempts.died): how a claim's run process died when its runner handed the run back. It only
// adds the column: a store at 0040 keeps every attempt it has, each with no death, so a run's count of deaths starts at 0
// there; a death's hand-back after it is counted by the run's next claim.
import assert from "node:assert/strict";
import { test } from "node:test";
import { client, dropSchema, freshSchema, PG_URL, postgresOnly } from "./store-target.mjs";

const { migrate, migrationsIn, openPostgresStore, runnerFloorOf } = await import("../dist/store/index.js");

test("Postgres migration 0041 adds run_attempts.died to a store at 0040: an attempt kept from before has none, a claim after it counts none for it, and the floor stays at 39", postgresOnly("the upgrade from 0040"), async (t) => {
  const schema = await freshSchema();
  const sql = await client(schema);
  t.after(async () => {
    await sql.end();
    await dropSchema(schema);
  });
  await migrate(sql, schema, Date.now(), migrationsIn().filter((m) => m.version <= 40));
  const column = async () => (await sql.query("SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'run_attempts' AND column_name = 'died'", [schema])).rowCount;
  assert.deepEqual([(await sql.query("SELECT schema_version FROM store_meta")).rows[0].schema_version, await column()], [40, 0], "the build before: version 40, no died");
  await sql.query("INSERT INTO agents (id, name, created_at) VALUES ('kept', 'kept', 1)");
  await sql.query("INSERT INTO revisions (id, agent_id, kind, body, created_at) VALUES ('rev-kept', 'kept', 'agentic', $1, 1)", [JSON.stringify({ instructions: "Answer." })]);
  // A run its last claim handed back (retry) under the build before: still running, its attempt with no death.
  await sql.query("INSERT INTO runs (id, agent_id, revision_id, state, epoch, started_at) VALUES ('run-kept', 'kept', 'rev-kept', 'running', 2, 1)");
  await sql.query("INSERT INTO run_attempts (run_id, epoch, turn, attempt, cause, cut, runner, from_state, journal_from, claimed_at) VALUES ('run-kept', 1, 1, 1, NULL, 'retry', 'old', 'queued', 1, 1)");

  const store = await openPostgresStore({ url: PG_URL, schema });
  t.after(() => store.close());
  assert.equal(await column(), 1, "this build's server adds the column");
  assert.deepEqual((await sql.query("SELECT name, runners_breaking FROM schema_migrations WHERE version = 41")).rows, [{ name: "run_attempts_died", runners_breaking: false }]);
  assert.deepEqual((await runnerFloorOf(sql, schema)).runnerFloor, 39, "additive: the floor stays where the panes put it");
  assert.deepEqual((await sql.query("SELECT run_id, cut, died FROM run_attempts")).rows, [{ run_id: "run-kept", cut: "retry", died: null }], "the kept attempt, as it was, with no death");

  const [claim] = await store.runs.claimMany("runner-new", 1, { leaseMs: 60_000 });
  assert.deepEqual([claim?.runId, claim?.attempt, claim?.deaths], ["run-kept", 2, 0], "the kept hand-back is a retry, no death");
  await store.release(claim, { cut: "retry", died: "oom-kill" });
  const [again] = await store.runs.claimMany("runner-new", 1, { leaseMs: 60_000 });
  assert.deepEqual([again?.runId, again?.deaths], ["run-kept", 1], "the death its release said is counted by the next claim");
  await store.release(again, {});
  assert.deepEqual((await sql.query("SELECT epoch::int AS epoch, died FROM run_attempts ORDER BY epoch")).rows.map((row) => row.died), [null, "oom-kill", null]);
});

test("Postgres migration 0041 reads no row of run_attempts in its transaction: its check is added NOT VALID and binds every write, and the server validates it after, under a lock no claim or release waits on", postgresOnly("0041's locks"), async (t) => {
  const schema = await freshSchema();
  const sql = await client(schema);
  const other = await client(schema);
  t.after(async () => {
    await sql.end();
    await other.end();
    await dropSchema(schema);
  });
  await migrate(sql, schema, Date.now(), migrationsIn().filter((m) => m.version <= 40));
  await sql.query("INSERT INTO agents (id, name, created_at) VALUES ('kept', 'kept', 1)");
  await sql.query("INSERT INTO revisions (id, agent_id, kind, body, created_at) VALUES ('rev-kept', 'kept', 'agentic', $1, 1)", [JSON.stringify({ instructions: "Answer." })]);
  await sql.query("INSERT INTO runs (id, agent_id, revision_id, state, epoch, started_at) VALUES ('run-kept', 'kept', 'rev-kept', 'running', 1, 1)");
  await sql.query("INSERT INTO run_attempts (run_id, epoch, turn, attempt, cause, cut, runner, from_state, journal_from, claimed_at) VALUES ('run-kept', 1, 1, 1, NULL, NULL, 'old', 'queued', 1, 1)");
  const validated = async () => (await sql.query("SELECT convalidated FROM pg_constraint WHERE conrelid = 'run_attempts'::regclass AND conname = 'run_attempts_died_check'")).rows.map((row) => row.convalidated);

  await migrate(sql, schema, Date.now(), migrationsIn().filter((m) => m.version <= 41));
  assert.deepEqual(await validated(), [false], "added NOT VALID: the migration's transaction, which holds ACCESS EXCLUSIVE on run_attempts to its end, scanned none of its rows");
  await assert.rejects(sql.query("UPDATE run_attempts SET died = 'eaten' WHERE run_id = 'run-kept'"), (error) => error.code === "23514", "a check NOT VALID binds every write still");

  // The validation's own lock (SHARE UPDATE EXCLUSIVE, held here until its transaction ends) holds back no row write: a
  // release's update of an attempt goes through at once beside it.
  await other.query("BEGIN");
  await other.query("ALTER TABLE run_attempts VALIDATE CONSTRAINT run_attempts_died_check");
  await sql.query("SET lock_timeout = '2s'");
  assert.equal((await sql.query("UPDATE run_attempts SET cut = 'retry', died = 'signal' WHERE run_id = 'run-kept' AND epoch = 1")).rowCount, 1);
  await other.query("ROLLBACK");

  const store = await openPostgresStore({ url: PG_URL, schema });
  t.after(() => store.close());
  assert.deepEqual(await validated(), [true], "the server's open validated it, after the migration's transaction");
  assert.deepEqual((await sql.query("SELECT died FROM run_attempts")).rows, [{ died: "signal" }]);
});
