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
