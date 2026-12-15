// Postgres migration 0041 (run_attempts.died): how a claim's run process died when its runner handed the run back. It only
// adds the column: a store at 0040 keeps every attempt it has, each with no death, so a run's count of deaths starts at 0
// there; a death's hand-back after it is counted by the run's next claim.
import assert from "node:assert/strict";
import { test } from "node:test";
import { client, dropSchema, freshSchema, PG_URL, postgresOnly } from "./store-target.mjs";

const { migrate, migrationsIn, openPostgresStore, runnerFloorOf } = await import("../dist/store/index.js");
/** The floor this build's migrations leave: the version of the last one marked "-- runners: breaking". */
const lastBreaking = () => Math.max(...migrationsIn().filter((m) => m.breaking).map((m) => m.version));

test("Postgres migration 0041 adds run_attempts.died to a store at 0040: an attempt kept from before has none, a claim after it counts none for it, and the floor stays the last breaking migration's", postgresOnly("the upgrade from 0040"), async (t) => {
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
  assert.deepEqual((await runnerFloorOf(sql, schema)).runnerFloor, lastBreaking(), "additive: the floor stays the last breaking migration's");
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

// Who validates 0041's check, and with what. In production the server migrates at its open as the store's role, which owns
// the schema and every table in it; runners reach the store as a role of their own with row writes only and a statement
// timeout. VALIDATE CONSTRAINT needs the table's owner, so it runs on the server's own migrating connection, never a
// runner's; and a refusal (its lock not granted in time, its role not the owner) is one warning naming the check, never a
// refused open. Only the checks a migration names for it (VALIDATED_AT_OPEN) are validated: one left NOT VALID on purpose
// is never validated or warned on.
const { validateChecks, VALIDATED_AT_OPEN } = await import("../dist/store/postgres/migrate.js");
const pgModule = PG_URL ? (await import("pg")).default : undefined;

/** A test's cleanups, undone last first at its end: its stores and clients closed before its schema and roles go. */
function undoing(t) {
  const steps = [];
  t.after(async () => {
    for (const step of steps.reverse()) await step();
  });
  return steps;
}

/** A login role of this test's own (cluster-wide, so its name is unique), dropped at the test's end. */
async function roleFor(undo, admin, kind) {
  const name = `ar_${kind}_${process.pid}_${Math.floor(Math.random() * 1e9)}`;
  await admin.query(`CREATE ROLE ${name} LOGIN PASSWORD 'pw'`);
  const url = new URL(PG_URL);
  url.username = name;
  url.password = "pw";
  undo.push(async () => {
    await admin.query(`DROP OWNED BY ${name}`).catch(() => undefined);
    await admin.query(`DROP ROLE IF EXISTS ${name}`).catch(() => undefined);
  });
  return { name, url: url.toString() };
}

/** A client on `url` with `schema` as its search_path, ended at the test's end. */
async function clientAs(undo, url, schema) {
  const c = new pgModule.Client({ connectionString: url, application_name: `agentrun-test-role:${schema}`, options: `-c search_path=${schema}` });
  c.on("error", () => undefined);
  await c.connect();
  undo.push(() => c.end().catch(() => undefined));
  return c;
}

/** Every statement sent by a node-postgres client of this process from now to the test's end: its text, its first value,
 *  the backend that ran it (processID) and the role it ran as (user). */
function statementsSent(t) {
  const sent = [];
  const query = pgModule.Client.prototype.query;
  pgModule.Client.prototype.query = function (config, values, callback) {
    const text = typeof config === "string" ? config : config?.text;
    const first = (Array.isArray(values) ? values : config?.values)?.[0];
    if (typeof text === "string") sent.push({ text, first, pid: this.processID, user: this.user ?? this.connectionParameters?.user });
    return query.call(this, config, values, callback);
  };
  t.after(() => void (pgModule.Client.prototype.query = query));
  return sent;
}

const checkValidated = async (sql, name = "run_attempts_died_check") => (await sql.query("SELECT convalidated FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = current_schema() AND c.conname = $1", [name])).rows.map((row) => row.convalidated);

test("the server validates only the checks a migration names (VALIDATED_AT_OPEN, 0041's run_attempts_died_check): a constraint left NOT VALID on purpose is never validated or warned on", postgresOnly("validateChecks"), async (t) => {
  assert.deepEqual(VALIDATED_AT_OPEN, [
    { table: "run_attempts", name: "run_attempts_died_check" },
    { table: "run_attempts", name: "run_attempts_fault_check" },
    { table: "runners", name: "runners_relay_pair" },
  ]);
  const schema = await freshSchema();
  const sql = await client(schema);
  t.after(async () => {
    await sql.end();
    await dropSchema(schema);
  });
  await migrate(sql, schema, Date.now(), migrationsIn().filter((m) => m.version <= 41));
  await sql.query("ALTER TABLE runs ADD CONSTRAINT runs_kept_not_valid CHECK (epoch >= 0) NOT VALID");
  const warned = [];
  const store = await openPostgresStore({ url: PG_URL, schema, warn: (words) => void warned.push(words) });
  t.after(() => store.close());
  assert.deepEqual(await checkValidated(sql), [true], "0041's check, named, is validated at the open");
  assert.deepEqual(await checkValidated(sql, "runs_kept_not_valid"), [false], "a constraint no migration names stays as it was left");
  assert.deepEqual(warned.filter((words) => /NOT VALID|runs_kept_not_valid/.test(words)), [], "and nothing is said of it");
  assert.deepEqual(await validateChecks(sql, schema), [], "validateChecks on its own: nothing named is left, nothing else is touched");
  assert.deepEqual(await checkValidated(sql, "runs_kept_not_valid"), [false]);
});

test("0041's check is validated on the server's own migrating connection, as the schema's owner, and never on a runner's (row writes only, a statement timeout)", postgresOnly("who validates"), async (t) => {
  const schema = await freshSchema();
  const undo = undoing(t);
  const admin = await client();
  undo.push(() => admin.end());
  undo.push(() => dropSchema(schema));
  const owner = await roleFor(undo, admin, "own");
  const runtime = await roleFor(undo, admin, "rt");
  // As production has it: the store's role owns the schema and migrates it (the server at its open); the runners' role
  // has row writes only and a 30 s statement timeout.
  await admin.query(`CREATE SCHEMA ${schema} AUTHORIZATION ${owner.name}`);
  const asOwner = await clientAs(undo, owner.url, schema);
  await migrate(asOwner, schema, Date.now(), migrationsIn().filter((m) => m.version <= 40));
  await admin.query(`GRANT USAGE ON SCHEMA ${schema} TO ${runtime.name}`);
  await admin.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schema} TO ${runtime.name}`);
  await admin.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${schema} TO ${runtime.name}`);
  await admin.query(`ALTER ROLE ${runtime.name} SET statement_timeout = '30s'`);

  const sent = statementsSent(t);
  const server = await openPostgresStore({ url: owner.url, schema });
  undo.push(() => server.close());
  const migrated = sent.filter((one) => one.text.startsWith(`INSERT INTO ${schema}.schema_migrations (`) && one.first === 41);
  const validated = sent.filter((one) => /VALIDATE CONSTRAINT "run_attempts_died_check"/.test(one.text));
  assert.equal(migrated.length, 1, "the server's open applied 0041");
  assert.equal(validated.length, 1, "and validated its check once");
  assert.deepEqual([validated[0].pid, validated[0].user], [migrated[0].pid, owner.name], "on the very connection that migrated, as the store's role");
  assert.deepEqual((await asOwner.query("SELECT pg_get_userbyid(relowner) AS owner FROM pg_class WHERE oid = 'run_attempts'::regclass")).rows, [{ owner: owner.name }], "which owns run_attempts");
  assert.deepEqual(await checkValidated(asOwner), [true]);

  // A runner opens on the runners' role and validates nothing, even with the check left NOT VALID.
  await asOwner.query("ALTER TABLE run_attempts DROP CONSTRAINT run_attempts_died_check");
  await asOwner.query("ALTER TABLE run_attempts ADD CONSTRAINT run_attempts_died_check CHECK (died IS NULL OR died IN ('oom-kill', 'signal', 'crash', 'hung', 'gone')) NOT VALID");
  const before = sent.length;
  const runner = await openPostgresStore({ url: runtime.url, schema, role: "runner" });
  undo.push(() => runner.close());
  assert.deepEqual(sent.slice(before).filter((one) => /VALIDATE/.test(one.text)), [], "no runner's connection sends a VALIDATE");
  assert.ok(sent.slice(before).some((one) => one.user === runtime.name), "the runner's statements ran as the runners' role");
  assert.deepEqual(await checkValidated(asOwner), [false]);

  // Were it ever sent there, the runners' role is refused (42501): one warning naming the check, never a throw.
  const asRuntime = await clientAs(undo, runtime.url, schema);
  const words = await validateChecks(asRuntime, schema);
  assert.equal(words.length, 1, JSON.stringify(words));
  assert.match(words[0], /run_attempts\.run_attempts_died_check stays NOT VALID until the server's next open .*the server's role does not own run_attempts, and only its owner may validate it/);
  assert.deepEqual(await checkValidated(asOwner), [false]);
});

test("a server whose role does not own run_attempts (42501) opens: 0041's check stays NOT VALID, said in one warning that names it", postgresOnly("validate refused"), async (t) => {
  const schema = await freshSchema();
  const undo = undoing(t);
  const admin = await client();
  undo.push(() => admin.end());
  undo.push(() => dropSchema(schema));
  const owner = await roleFor(undo, admin, "own");
  const other = await roleFor(undo, admin, "oth");
  await admin.query(`CREATE SCHEMA ${schema} AUTHORIZATION ${owner.name}`);
  const asOwner = await clientAs(undo, owner.url, schema);
  // Every migration applied, 0041's check left NOT VALID by it: the server's open has nothing left to migrate (a later
  // one's ALTER of run_attempts would need its owner too), only checks to validate.
  await migrate(asOwner, schema, Date.now(), migrationsIn());
  // run_attempts handed to another role; the server's keeps its row writes on it.
  await admin.query(`ALTER TABLE ${schema}.run_attempts OWNER TO ${other.name}`);
  await admin.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${schema}.run_attempts TO ${owner.name}`);
  const warned = [];
  const store = await openPostgresStore({ url: owner.url, schema, warn: (words) => void warned.push(words) });
  undo.push(() => store.close());
  const about = warned.filter((words) => /run_attempts_died_check/.test(words));
  assert.equal(about.length, 1, JSON.stringify(warned));
  assert.match(about[0], /run_attempts\.run_attempts_died_check stays NOT VALID until the server's next open \(it binds every write still\): the server's role does not own run_attempts/);
  assert.match(about[0], /VALIDATE CONSTRAINT "run_attempts_died_check"/, "with the one statement its owner can run");
  assert.deepEqual(await checkValidated(asOwner), [false]);
});

test("a VALIDATE whose lock is not granted within lock_timeout is one warning naming the check: the server opens, and validates it at its next open", postgresOnly("validate's lock"), async (t) => {
  const schema = await freshSchema();
  const sql = await client(schema);
  const holder = await client(schema);
  t.after(async () => {
    await holder.end();
    await sql.end();
    await dropSchema(schema);
  });
  // Every migration applied, 0041's check left NOT VALID by it: the server's open has nothing left to migrate (a later
  // one's ALTER of run_attempts would wait on the lock below too), only checks to validate.
  await migrate(sql, schema, Date.now(), migrationsIn());
  // SHARE UPDATE EXCLUSIVE, VALIDATE's own lock, which no row write waits on, held by another session.
  await holder.query("BEGIN");
  await holder.query("LOCK TABLE run_attempts IN SHARE UPDATE EXCLUSIVE MODE");
  const warned = [];
  const first = await openPostgresStore({ url: PG_URL, schema, busyTimeoutMs: 300, warn: (words) => void warned.push(words) });
  const about = warned.filter((words) => /run_attempts_died_check/.test(words));
  assert.equal(about.length, 1, JSON.stringify(warned));
  assert.match(about[0], /run_attempts\.run_attempts_died_check stays NOT VALID until the server's next open \(it binds every write still\): its lock was not granted within lock_timeout/);
  assert.deepEqual(await checkValidated(sql), [false]);
  await first.close();
  await holder.query("ROLLBACK");
  const again = [];
  const second = await openPostgresStore({ url: PG_URL, schema, warn: (words) => void again.push(words) });
  t.after(() => second.close());
  assert.deepEqual(again.filter((words) => /run_attempts_died_check/.test(words)), []);
  assert.deepEqual(await checkValidated(sql), [true]);
});
