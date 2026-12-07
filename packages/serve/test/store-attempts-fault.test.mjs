// Postgres migration 0042 (run_attempts.fault): why a claim handed its run back when that was no death, `store` for a store
// fault a retry can mend. It only adds the column: a store at 0041 keeps every attempt it has, each with no fault, so a
// turn's count of store faults starts at 0 there; a store fault's hand-back after it is counted by the run's next claim.
// Its check is added NOT VALID, as 0041's is, and validated by the server after the migration's transaction commits.
import assert from "node:assert/strict";
import { test } from "node:test";
import { client, dropSchema, freshSchema, PG_URL, postgresOnly } from "./store-target.mjs";

const { migrate, migrationsIn, openPostgresStore, runnerFloorOf } = await import("../dist/store/index.js");
/** The floor this build's migrations leave: the version of the last one marked "-- runners: breaking". */
const lastBreaking = () => Math.max(...migrationsIn().filter((m) => m.breaking).map((m) => m.version));

/** A schema at 0041 with one agent, revision and run handed back (retry) by the build before, its attempt with no fault. */
async function atBefore(t) {
  const schema = await freshSchema();
  const sql = await client(schema);
  t.after(async () => {
    await sql.end();
    await dropSchema(schema);
  });
  await migrate(sql, schema, Date.now(), migrationsIn().filter((m) => m.version <= 41));
  await sql.query("INSERT INTO agents (id, name, created_at) VALUES ('kept', 'kept', 1)");
  await sql.query("INSERT INTO revisions (id, agent_id, kind, body, created_at) VALUES ('rev-kept', 'kept', 'agentic', $1, 1)", [JSON.stringify({ instructions: "Answer." })]);
  await sql.query("INSERT INTO runs (id, agent_id, revision_id, state, epoch, started_at) VALUES ('run-kept', 'kept', 'rev-kept', 'running', 2, 1)");
  await sql.query("INSERT INTO run_attempts (run_id, epoch, turn, attempt, cause, cut, runner, from_state, journal_from, claimed_at) VALUES ('run-kept', 1, 1, 1, NULL, 'retry', 'old', 'queued', 1, 1)");
  return { schema, sql };
}

const checkValidated = async (sql) => (await sql.query("SELECT convalidated FROM pg_constraint WHERE conrelid = 'run_attempts'::regclass AND conname = 'run_attempts_fault_check'")).rows.map((row) => row.convalidated);

test("Postgres migration 0042 adds run_attempts.fault to a store at 0041: an attempt kept from before has none, a claim after it counts none for it, and the floor stays the last breaking migration's", postgresOnly("the upgrade from 0041"), async (t) => {
  const { schema, sql } = await atBefore(t);
  const column = async () => (await sql.query("SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'run_attempts' AND column_name = 'fault'", [schema])).rowCount;
  assert.deepEqual([(await sql.query("SELECT schema_version FROM store_meta")).rows[0].schema_version, await column()], [41, 0], "the build before: version 41, no fault");

  const store = await openPostgresStore({ url: PG_URL, schema });
  t.after(() => store.close());
  assert.equal(await column(), 1, "this build's server adds the column");
  assert.deepEqual((await sql.query("SELECT name, runners_breaking FROM schema_migrations WHERE version = 42")).rows, [{ name: "run_attempts_fault", runners_breaking: false }]);
  assert.deepEqual((await runnerFloorOf(sql, schema)).runnerFloor, lastBreaking(), "additive: the floor stays the last breaking migration's");
  assert.deepEqual((await sql.query("SELECT run_id, cut, died, fault FROM run_attempts")).rows, [{ run_id: "run-kept", cut: "retry", died: null, fault: null }], "the kept attempt, as it was, with no fault");
  assert.deepEqual(await checkValidated(sql), [true], "the server's open validated its check, after the migration's transaction");

  const [claim] = await store.runs.claimMany("runner-new", 1, { leaseMs: 60_000 });
  assert.deepEqual([claim?.runId, claim?.attempt, claim?.storeFaults], ["run-kept", 2, 0], "the kept hand-back is a retry, no store fault");
  await store.release(claim, { cut: "retry", fault: "store" });
  const [again] = await store.runs.claimMany("runner-new", 1, { leaseMs: 60_000 });
  assert.deepEqual([again?.runId, again?.storeFaults, again?.deaths], ["run-kept", 1, 0], "the store fault its release said is counted by the next claim, as no death");
  await store.release(again, {});
  assert.deepEqual((await sql.query("SELECT epoch::int AS epoch, fault FROM run_attempts ORDER BY epoch")).rows.map((row) => row.fault), [null, "store", null]);
});

test("Postgres migration 0042 reads no row of run_attempts in its transaction: its check is added NOT VALID and binds every write", postgresOnly("0042's locks"), async (t) => {
  const { schema, sql } = await atBefore(t);
  await migrate(sql, schema, Date.now(), migrationsIn().filter((m) => m.version <= 42));
  assert.deepEqual(await checkValidated(sql), [false], "added NOT VALID: the migration's transaction scanned none of run_attempts' rows");
  await assert.rejects(sql.query("UPDATE run_attempts SET fault = 'eaten' WHERE run_id = 'run-kept'"), (error) => error.code === "23514", "a check NOT VALID binds every write still");
  assert.equal((await sql.query("UPDATE run_attempts SET fault = 'store' WHERE run_id = 'run-kept'")).rowCount, 1);
});
