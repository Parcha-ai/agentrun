import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { openStore } from "../dist/store/open.js";
import { migrate, migrationsIn, validateChecks } from "../dist/store/postgres/migrate.js";
import { client, dropSchema, freshSchema, PG_URL, postgresOnly } from "./store-target.mjs";

const pgOnly = postgresOnly("Postgres migration startup");
const shipped = migrationsIn();
const at = 1_750_000_000_000;
const migration = (version, name, sql, check) => ({
  version, name, sql, sha256: createHash("sha256").update(sql).digest("hex"), ...(check ? { check } : {}),
});
const statementEnv = "AGENTRUN_STORE_MIGRATION_STATEMENT_MS";
const lockEnv = "AGENTRUN_STORE_MIGRATION_LOCK_MS";
const validationEnv = "AGENTRUN_STORE_MIGRATION_VALIDATION_MS";
const attemptsEnv = "AGENTRUN_STORE_MIGRATION_ATTEMPTS";
const backoffEnv = "AGENTRUN_STORE_MIGRATION_BACKOFF_MS";

// Top-level cases run sequentially in this test process.
function setEnv(t, key, value) {
  const saved = process.env[key];
  process.env[key] = value;
  t.after(() => {
    if (saved === undefined) delete process.env[key];
    else process.env[key] = saved;
  });
}

async function setup(t, schema = undefined) {
  schema ??= await freshSchema();
  const clients = [];
  t.after(async () => {
    await Promise.all(clients.map((conn) => conn.end()));
    await dropSchema(schema);
  });
  const connect = async () => {
    const conn = await client(schema);
    clients.push(conn);
    return conn;
  };
  return { schema, conn: await connect(), connect };
}

async function restore(conn, schema) {
  const dump = await readFile(new URL("./store-fixtures/store-postgres-v0.1.0-beta.363.sql", import.meta.url), "utf8");
  await conn.query(dump.replaceAll("agentrun_release_fixture", schema));
  // Dump files reset the session search path. Most assertions below read under the restored schema.
  await conn.query(`SET search_path TO ${schema}`);
}

const release = shipped.slice(0, 40);
const track = (conn, intercept) => {
  const queries = [];
  return {
    queries,
    async query(sql, params) {
      queries.push(sql);
      return intercept ? intercept(sql, params) : conn.query(sql, params);
    },
  };
};

async function snapshot(conn, schema) {
  return {
    ledger: (await conn.query(`SELECT * FROM ${schema}.schema_migrations ORDER BY version`)).rows,
    runs: (await conn.query(`SELECT * FROM ${schema}.runs ORDER BY id`)).rows,
    catalog: (await conn.query("SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = $1 ORDER BY 1, 2", [schema])).rows,
  };
}

test("migration lock refusal leaves no queued writer and the next open applies the pending files once", { ...pgOnly, timeout: 25_000 }, async (t) => {
  const { schema, conn, connect } = await setup(t);
  await restore(conn, schema);
  const holder = await connect();
  const probe = await connect();
  await conn.query("SET lock_timeout = '13s'");
  await probe.query("SET statement_timeout = '750ms'");
  const before = await snapshot(probe, schema);
  const migrations = [...release,
    migration(41, "first", "CREATE TABLE migration_first (id integer)"),
    migration(42, "blocked", "ALTER TABLE runs ADD COLUMN migration_test integer"),
  ];
  await holder.query(`BEGIN; LOCK TABLE ${schema}.runs IN SHARE UPDATE EXCLUSIVE MODE`);
  const seen = track(conn, async (sql, params) => {
    if (sql === migrations.at(-1).sql) {
      assert.equal((await conn.query("SHOW lock_timeout")).rows[0].lock_timeout, "5s");
      assert.equal((await conn.query("SHOW statement_timeout")).rows[0].statement_timeout, "30s");
    }
    return conn.query(sql, params);
  });
  try {
    await assert.rejects(migrate(seen, schema, at, migrations), {
      name: "MigrationLimitError",
      message: /0042_blocked\.sql.*lock timeout.*5000 ms.*AGENTRUN_STORE_MIGRATION_LOCK_MS.*2 attempts.*AGENTRUN_STORE_MIGRATION_ATTEMPTS/,
    });
    assert.equal(seen.queries.filter((sql) => sql === "ROLLBACK").length, 2);
    assert.equal((await probe.query("SELECT count(*)::int AS n FROM " + schema + ".runs")).rows[0].n, 23);
    assert.deepEqual(await snapshot(probe, schema), before);
    assert.equal((await conn.query("SHOW lock_timeout")).rows[0].lock_timeout, "13s");
  } finally {
    await holder.query("ROLLBACK");
  }
  assert.equal(await migrate(conn, schema, at, migrations), 42);
  const after = await snapshot(probe, schema);
  assert.deepEqual(after.ledger.slice(-2).map((row) => row.version), [41, 42]);
  assert.deepEqual(after.runs.map(({ migration_test, ...row }) => row), before.runs);
});

test("server lock and attempt overrides reach the migrating session", { ...pgOnly, timeout: 16_000 }, async (t) => {
  const { schema, conn, connect } = await setup(t);
  await restore(conn, schema);
  const holder = await connect();
  await holder.query(`BEGIN; LOCK TABLE ${schema}.run_attempts IN SHARE UPDATE EXCLUSIVE MODE`);
  try {
    await assert.rejects(openStore({ dataDir: "unused", url: PG_URL, env: {
      AGENTRUN_STORE_SCHEMA: schema, [lockEnv]: "120", [attemptsEnv]: "1",
    } }), { name: "MigrationLimitError", message: /0041_run_attempts_died\.sql.*120 ms.*AGENTRUN_STORE_MIGRATION_LOCK_MS.*1 attempt/ });
    assert.equal((await conn.query(`SELECT max(version) AS version FROM ${schema}.schema_migrations`)).rows[0].version, 40);
  } finally {
    await holder.query("ROLLBACK");
  }
});

test("a transient lock refusal releases the migration lock before retry", pgOnly, async (t) => {
  const { schema, conn, connect } = await setup(t);
  await restore(conn, schema);
  const holder = await connect();
  const probe = await connect();
  setEnv(t, lockEnv, "150");
  setEnv(t, backoffEnv, "1");
  await conn.query("SET lock_timeout = '10ms'");
  await holder.query(`BEGIN; LOCK TABLE ${schema}.runs IN SHARE UPDATE EXCLUSIVE MODE`);
  const candidate = migration(41, "retry", "ALTER TABLE runs ADD COLUMN migration_test integer");
  const seen = track(conn, async (sql, params) => {
    if (sql === candidate.sql) assert.equal((await conn.query("SHOW lock_timeout")).rows[0].lock_timeout, "150ms");
    const result = await conn.query(sql, params);
    if (sql === "ROLLBACK") {
      assert.equal((await probe.query("SELECT pg_try_advisory_xact_lock(hashtext($1), hashtext('migrate')) AS available", [schema])).rows[0].available, true);
      await holder.query("ROLLBACK");
    }
    return result;
  });
  assert.equal(await migrate(seen, schema, at, [...release, candidate]), 41);
  assert.equal(seen.queries.filter((sql) => sql === "ROLLBACK").length, 1);
  assert.equal(seen.queries.filter((sql) => sql === candidate.sql).length, 2);
  assert.equal((await conn.query("SHOW lock_timeout")).rows[0].lock_timeout, "10ms");
});

test("a statement cancellation names the env override and does not retry", pgOnly, async (t) => {
  const { schema, conn } = await setup(t);
  await restore(conn, schema);
  setEnv(t, statementEnv, "90");
  const before = await snapshot(conn, schema);
  const seen = track(conn);
  const slow = migration(41, "slow_check", "CREATE TABLE migration_slow (id integer)", "DO $$ BEGIN PERFORM pg_sleep(0.5); END $$");
  await assert.rejects(migrate(seen, schema, at, [...release, slow]), {
    name: "MigrationLimitError",
    message: /0041_slow_check\.check\.sql.*statement timeout.*90 ms.*AGENTRUN_STORE_MIGRATION_STATEMENT_MS/,
  });
  assert.equal(seen.queries.filter((sql) => sql === "BEGIN").length, 1);
  assert.deepEqual(await snapshot(conn, schema), before);
  assert.equal((await conn.query("SHOW statement_timeout")).rows[0].statement_timeout, "0");
  delete slow.check;
  assert.equal(await migrate(conn, schema, at, [...release, slow]), 41);
});

test("the entire pending set is linted before preflights, SQL or ledger repair", pgOnly, async (t) => {
  const { schema, conn } = await setup(t);
  await restore(conn, schema);
  await conn.query(`ALTER TABLE ${schema}.schema_migrations DROP COLUMN runners_breaking`);
  const before = await snapshot(conn, schema);
  const first = migration(41, "first", "CREATE TABLE migration_first (id integer)", "SELECT 1 WHERE false");
  const breaking = migration(42, "drop_it", "DROP TABLE migration_first");
  const seen = track(conn);
  await assert.rejects(migrate(seen, schema, at, [...release, first, breaking]), {
    name: "MigrationLintError", message: /0042_drop_it\.sql.*-- runners: breaking/,
  });
  assert.ok(!seen.queries.some((sql) => /ALTER TABLE|CREATE TABLE|INSERT INTO|SELECT 1 WHERE false/.test(sql)));
  assert.deepEqual(await snapshot(conn, schema), before);
  const marked = migration(42, "drop_it", "-- runners: breaking\n" + breaking.sql);
  assert.equal(await migrate(conn, schema, at, [...release, first, marked]), 42);
  assert.equal((await conn.query("SELECT runners_breaking FROM schema_migrations WHERE version = 42")).rows[0].runners_breaking, true);

  await conn.query("UPDATE schema_migrations SET sha256 = $1 WHERE version = 42", [breaking.sha256]);
  assert.equal(await migrate(conn, schema, at, [...release, first, breaking]), 42, "applied files with a verified checksum are exempt");
  await assert.rejects(migrate(conn, schema, at, [...release, first, marked]), /an applied migration is never edited/);
});

test("fresh startup refuses lint without creating the schema", pgOnly, async (t) => {
  const { schema, conn } = await setup(t);
  const bad = migration(41, "remove_runs", "DROP TABLE runs CASCADE");
  const seen = track(conn);
  await assert.rejects(migrate(seen, schema, at, [...release, bad]), { name: "MigrationLintError" });
  assert.ok(!seen.queries.some((sql) => /CREATE SCHEMA|CREATE TABLE|ALTER TABLE|INSERT INTO/.test(sql)));
  assert.equal((await conn.query("SELECT to_regnamespace($1) AS schema", [schema])).rows[0].schema, null);
});

test("retry waits for acknowledged rollback and never replays an uncertain commit", pgOnly, async (t) => {
  const { schema, conn } = await setup(t);
  const transient = Object.assign(new Error("forced deadlock"), { code: "40P01" });
  const candidate = migration(1, "initial", "CREATE TABLE migration_initial (id integer)");
  const broken = track(conn, async (sql, params) => {
    if (sql.includes("pg_advisory_xact_lock")) throw transient;
    if (sql === "ROLLBACK") throw new Error("rollback refused");
    return conn.query(sql, params);
  });
  await assert.rejects(migrate(broken, schema, at, [candidate]), /rollback/i);
  assert.equal(broken.queries.filter((sql) => sql === "BEGIN").length, 1);
  await conn.query("ROLLBACK");
  const ambiguous = track(conn, async (sql, params) => {
    const result = await conn.query(sql, params);
    if (sql === "COMMIT") throw transient;
    return result;
  });
  await assert.rejects(migrate(ambiguous, schema, at, [candidate]));
  assert.equal(ambiguous.queries.filter((sql) => sql === "BEGIN").length, 1);
  assert.equal((await conn.query(`SELECT count(*)::int AS n FROM ${schema}.schema_migrations`)).rows[0].n, 1);
});

test("validation has its own statement budget and retries on a later open", pgOnly, async (t) => {
  const { schema, conn } = await setup(t);
  await restore(conn, schema);
  await migrate(conn, schema, at, shipped.slice(0, 42));
  setEnv(t, validationEnv, "90");
  const timed = track(conn, async (sql, params) => {
    if (sql.includes("VALIDATE CONSTRAINT") && sql.includes("run_attempts_died_check")) await conn.query("SELECT pg_sleep(0.5)");
    return conn.query(sql, params);
  });
  const warnings = await validateChecks(timed, schema);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /run_attempts_died_check.*statement timeout.*90 ms.*AGENTRUN_STORE_MIGRATION_VALIDATION_MS/);
  assert.equal((await conn.query("SHOW statement_timeout")).rows[0].statement_timeout, "0");
  const flags = await conn.query("SELECT conname, convalidated FROM pg_constraint WHERE conrelid = 'run_attempts'::regclass AND conname IN ('run_attempts_died_check', 'run_attempts_fault_check') ORDER BY conname");
  assert.deepEqual(flags.rows.map((row) => row.convalidated), [false, true]);
  assert.deepEqual(await validateChecks(conn, schema), []);
});

test("server rejects nonpositive migration limits before taking ownership", pgOnly, async (t) => {
  const { schema } = await setup(t);
  for (const setting of [lockEnv, statementEnv, validationEnv, attemptsEnv, backoffEnv]) {
    for (const value of ["0", "-1"]) {
      await assert.rejects(openStore({ dataDir: "unused", url: PG_URL, env: { AGENTRUN_STORE_SCHEMA: schema, [setting]: value } }).then((store) => store.close()), {
        name: "TypeError", message: new RegExp(setting + ".*positive"),
      });
    }
  }
});
