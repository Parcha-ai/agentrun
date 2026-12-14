import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { openStore } from "../dist/store/open.js";
import { migrate, migrationFindings, migrationsIn, runnerFloorOf, validateChecks } from "../dist/store/postgres/migrate.js";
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
    floor: await runnerFloorOf(conn, schema),
    indexes: (await conn.query("SELECT indexdef FROM pg_indexes WHERE schemaname = $1 ORDER BY 1", [schema])).rows,
    constraints: (await conn.query("SELECT conname, convalidated, pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace = $1::regnamespace ORDER BY oid", [schema])).rows,
    ledger: (await conn.query(`SELECT * FROM ${schema}.schema_migrations ORDER BY version`)).rows,
    runs: (await conn.query(`SELECT * FROM ${schema}.runs ORDER BY id`)).rows,
    catalog: (await conn.query("SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = $1 ORDER BY 1, 2", [schema])).rows,
  };
}

const mark = "-- runners: breaking\n";
const check = "ALTER TABLE run_attempts ADD CONSTRAINT run_attempts_died_check CHECK (probe > 0)";
const fk = "ALTER TABLE run_attempts ADD CONSTRAINT run_attempts_fault_check FOREIGN KEY (parent) REFERENCES runs(id)";
// As 0041 adds its check: in a body that finds it first, so a store that lost its record of the file applies it again.
const guarded = (sql) => `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'run_attempts'::regclass AND conname = '${/CONSTRAINT (\w+)/.exec(sql)[1]}') THEN ${sql}; END IF; END $$`;
const batch = `-- backfill: batched
WITH batch AS (SELECT id FROM runs ORDER BY id LIMIT 2)
UPDATE runs AS target SET probe = 1 FROM batch WHERE target.id = batch.id`;
const journal = `-- backfill: batched
WITH batch AS (SELECT run_id, id FROM pi_entries ORDER BY run_id, id LIMIT 1)
UPDATE pi_entries AS target SET probe = 1 FROM batch WHERE target.run_id = batch.run_id AND target.id = batch.id`;

const refusals = {
  RUNNER_BREAKING: ["ALTER TABLE agentrun.runs ADD attempt BIGINT NOT NULL"],
  CONSTRAINT_VALIDATION: [
    mark + check, mark + fk, check, fk,
    mark + check.replace("run_attempts ", "runs ") + " NOT VALID",
    mark + check.replace("run_attempts ", "other.run_attempts ") + " NOT VALID",
    mark + check.replace("run_attempts_died_check", "other") + " NOT VALID",
    mark + "ALTER TABLE runs ADD CHECK (epoch >= 0) NOT VALID",
    mark + "ALTER TABLE runs ADD x int, ADD COLUMN y int CHECK (y > 0)",
    mark + "ALTER TABLE runs ADD COLUMN parent integer REFERENCES others(id)",
    "ALTER TABLE run_attempts VALIDATE CONSTRAINT run_attempts_died_check",
    // A body that finds the constraint first is read too, and so is dynamic SQL in it.
    "CREATE OR REPLACE PROCEDURE verify_rows() LANGUAGE plpgsql AS $$ BEGIN ALTER TABLE run_attempts VALIDATE CONSTRAINT run_attempts_died_check; END $$",
    guarded(check), guarded(check.replace("run_attempts_died_check", "other") + " NOT VALID"),
    ...["$$ BEGIN EXECUTE $q$VALIDATE$q$; END $$", "'BEGIN VALIDATE; END'", "E'BEGIN\\nVALIDATE; END'", "'BEGIN EXECUTE ''VALIDATE''; END'"]
      .map((body) => `DO ${body.replace("VALIDATE", "ALTER TABLE run_attempts VALIDATE CONSTRAINT run_attempts_died_check")}`),
  ],
  EXISTING_UNIQUE: [
    "CREATE UNIQUE INDEX i ON jobs (id)", "CREATE UNIQUE INDEX CONCURRENTLY i ON jobs (id)",
    mark + "ALTER TABLE runs ADD CONSTRAINT u UNIQUE (epoch)",
    mark + "ALTER TABLE runs ADD COLUMN x integer UNIQUE",
    mark + "ALTER TABLE runs ADD UNIQUE USING INDEX runs_by_agent",
  ],
  TEXT_COLLATION: [
    "CREATE TABLE x (a TEXT, b TEXT COLLATE \"C\")",
    'CREATE TABLE IF NOT EXISTS "x;y" ("a""b" pg_catalog.text DEFAULT \'x\'::text)',
    'ALTER TABLE "runs" ADD COLUMN "a,b" text COLLATE "POSIX"',
    'ALTER TABLE runs ADD a TEXT DEFAULT \'COLLATE "C"\', ADD b TEXT COLLATE "C"',
    'ALTER TABLE runs ADD a text CHECK ((a COLLATE "C") <> \'\')',
    mark + "ALTER TABLE runs ALTER COLUMN summary SET DATA TYPE TEXT USING summary::text",
  ],
  UNBOUNDED_UPDATE: [
    "UPDATE runs SET epoch = 1 WHERE epoch >= 0",
    'WITH x AS (SELECT 1) UPDATE ONLY s."runs" SET epoch = 1',
    "WITH x AS (UPDATE pi_documents SET id = 1 RETURNING *) SELECT * FROM x",
    "UPDATE pi_entries SET head = null", "-- backfill: batched\nUPDATE runs SET epoch = (SELECT 1 LIMIT 1)",
    batch.slice(batch.indexOf("WITH")), batch.replace("LIMIT 2", "LIMIT 1001"), batch.replace("LIMIT 2", "LIMIT 0"),
    batch.replace("ORDER BY id", "ORDER BY epoch"), batch + " OR true", journal.replace("target.run_id = batch.run_id AND ", ""),
  ],
  UNSAFE_DEFAULT: [
    "ALTER TABLE jobs ADD state int NOT NULL DEFAULT (NULL)",
    "ALTER TABLE jobs ADD token uuid DEFAULT gen_random_uuid()",
    "ALTER TABLE jobs ADD total int GENERATED ALWAYS AS (a + b) STORED",
    "ALTER TABLE jobs ADD id serial", "ALTER TABLE jobs ADD id int GENERATED ALWAYS AS IDENTITY",
    "ALTER TABLE jobs ADD x int, ADD y float DEFAULT (1 + random())",
    "ALTER TABLE jobs ADD x timestamptz DEFAULT pg_catalog.clock_timestamp()",
    "DO $$ BEGIN ALTER TABLE jobs ADD n int DEFAULT nextval('seq'); END $$",
  ],
  BLOCKING_INDEX: [
    "ALTER TABLE jobs ADD CONSTRAINT overlap EXCLUDE USING gist (slot WITH &&)",
    "CREATE INDEX i ON run_attempts (epoch)", 'CREATE INDEX i ON "Other" (id)',
    "DO $$ BEGIN CREATE INDEX i ON jobs (id); END $$",
    "CREATE INDEX i ON runs (epoch)", 'CREATE UNIQUE INDEX IF NOT EXISTS i ON ONLY s."runs" (epoch) WHERE epoch > 0',
    "CREATE INDEX /* CONCURRENTLY */ i ON runs (epoch)",
    'CREATE INDEX i ON "runs" ((coalesce(summary, \'CONCURRENTLY\')))',
  ],
  TRANSACTION_CONTROL: ["BEGIN", "END", "ROLLBACK", "ABORT", "COMMIT", "START TRANSACTION", "PREPARE TRANSACTION 'x'"],
  CONCURRENT_INDEX: ["CREATE INDEX CONCURRENTLY i ON runs (epoch)"],
};

test("CI admits neighboring safe statements", () => {
  for (const sql of [
    check + " NOT VALID", fk + " NOT VALID", guarded(check + " NOT VALID"), batch, journal,
    fk + " NOT VALID DEFERRABLE INITIALLY DEFERRED",
    guarded(fk + " NOT VALID DEFERRABLE INITIALLY DEFERRED"),
    // Text, in no body: nothing runs it.
    "COMMENT ON TABLE run_attempts IS $$ALTER TABLE run_attempts VALIDATE CONSTRAINT run_attempts_died_check$$",
    'CREATE TABLE x (id TEXT COLLATE "C" UNIQUE, n int CHECK (n > 0), p int REFERENCES y(id))',
    'ALTER TABLE "runs" ADD "a,b" TEXT COLLATE "C", ADD "x;y" text COLLATE "C" DEFAULT \'x\'::text',
    "ALTER TABLE jobs ADD n int DEFAULT 0, ADD started timestamptz DEFAULT now()",
    "ALTER TABLE jobs ADD n int DEFAULT (42)", "ALTER TABLE jobs ADD started timestamptz DEFAULT CURRENT_TIMESTAMP",
    "UPDATE store_meta SET schema_version = 50 WHERE singleton = 1",
    "SELECT $$UPDATE runs SET id = 1;$$, 'CREATE INDEX i ON runs (id)'",
    '/* outer /* inner */ UPDATE runs */ ALTER TABLE runs ADD "drop" text COLLATE "C"',
  ]) assert.deepEqual(migrationFindings([migration(50, "safe", sql)]), [], sql);
  // Up to 0044 the marker still admits a breaking statement, here a type change that keeps the collation.
  const marked = mark + 'ALTER TABLE runs ALTER summary TYPE TEXT COLLATE "C"';
  assert.deepEqual(migrationFindings([migration(44, "safe", marked)]), []);
});

// From 0045 on a migration works with the previous release, which keeps writing while it applies and after. A CHECK or
// foreign key on an existing table binds those writes too, so it raises no runner floor: it is added named and NOT VALID,
// registered in VALIDATED_AT_OPEN, and review confirms the previous release's writes satisfy it.
test("after 0044 a registered CHECK or foreign key added NOT VALID passes with no marker; the marker and inline validation are refused", () => {
  const lint = (version, sql) => migrationFindings([migration(version, "constraint", sql)]);
  for (const sql of [check + " NOT VALID", fk + " NOT VALID", guarded(check + " NOT VALID"), `${check} NOT VALID;\n${fk} NOT VALID`]) {
    assert.deepEqual(lint(45, sql), [], sql);
    const marked = lint(45, mark + sql);
    assert.deepEqual(marked, ["0045_constraint.sql leading comment [RUNNERS_MARKER] Remove -- runners: breaking. From 0045 on, every migration must work with the previous release (CONTRIBUTING.md)."], sql);
    assert.deepEqual(lint(44, mark + sql), [], `0044 and before keep the marker: ${sql}`);
  }
  for (const sql of [check, guarded(fk), check.replace("run_attempts_died_check", "other") + " NOT VALID", "ALTER TABLE run_attempts VALIDATE CONSTRAINT run_attempts_died_check",
    `${check} NOT VALID;\nALTER TABLE run_attempts VALIDATE CONSTRAINT run_attempts_died_check`]) {
    assert.ok(lint(45, sql).some((f) => /^0045_constraint\.sql statement \d \[CONSTRAINT_VALIDATION\] .*confirm in review that the previous release's writes satisfy it\.$/.test(f)), sql);
  }
  // A breaking statement after 0044 is refused with or without the marker, and its remedy no longer offers the marker.
  assert.deepEqual(lint(45, "ALTER TABLE runs DROP COLUMN labels"), ["0045_constraint.sql statement 1 [RUNNER_BREAKING] Make the change additive. The previous release keeps running on this schema, so split the change across releases (CONTRIBUTING.md)."]);
  assert.match(lint(45, mark + "ALTER TABLE runs DROP COLUMN labels").join(" "), /RUNNERS_MARKER.*RUNNER_BREAKING/);
  assert.match(lint(44, "ALTER TABLE runs DROP COLUMN labels").join(" "), /RUNNER_BREAKING\] Make the change additive or mark it with -- runners: breaking\.$/);
});

const nestedBlock = (ddl) => `DO $$ BEGIN DO $inner$ BEGIN ${ddl}; END $inner$; END $$`;

test("nested procedural DDL is checked in migrations and preflights", () => {
  for (const [rule, ddl] of [
    ["RUNNER_BREAKING", "ALTER TABLE jobs DROP COLUMN active"],
    ["BLOCKING_INDEX", "CREATE INDEX i ON jobs (id)"],
    ["UNSAFE_DEFAULT", "ALTER TABLE jobs ADD n float DEFAULT random()"],
    ["CONSTRAINT_VALIDATION", "ALTER TABLE jobs ADD CHECK (id > 0)"],
    ["EXISTING_UNIQUE", "ALTER TABLE jobs ADD UNIQUE (id)"],
  ]) {
    const sql = nestedBlock(ddl);
    for (const candidate of [migration(50, "nested", sql), migration(50, "nested", "SELECT 1", sql)]) {
      assert.match(migrationFindings([candidate]).join(" "), new RegExp(rule), ddl);
    }
  }
  assert.deepEqual(migrationFindings([migration(50, "nested", nestedBlock("ALTER TABLE jobs ADD n int DEFAULT (1)"))]), []);
  assert.deepEqual(migrationFindings([migration(50, "nested", nestedBlock("RAISE NOTICE 'ALTER TABLE jobs DROP COLUMN active'"))]), []);
});

test("a default ends only before a top-level column constraint, never inside NOT IN or NOT BETWEEN", () => {
  const lint = (expression) => migrationFindings([migration(50, "flag", `ALTER TABLE jobs ADD flag boolean DEFAULT ${expression}`)]);
  for (const expression of [
    "(0 NOT IN (random()))", "(true NOT IN (random() > 0.5))", "(1 NOT BETWEEN random() AND 2)", "true NOT IN (random() > 0.5)",
    "((true) NOT IN (false, random() > 0.5)) NOT NULL", "(true", "true)", "(true) NOT NULL DEFAULT random()",
  ]) assert.match(lint(expression).join(" "), /UNSAFE_DEFAULT/, expression);
  assert.deepEqual(migrationFindings([migration(50, "nullable", "ALTER TABLE jobs ADD n integer DEFAULT (NULL)")]), []);
  for (const expression of ["true NOT NULL", "((false)) NULL", "(true) CONSTRAINT jobs_flag NOT NULL", "((true)::boolean) NOT NULL"]) {
    assert.deepEqual(lint(expression), [], expression);
  }
});

test("routine bodies check non-table ALTER statements against the same breaking rules", () => {
  for (const ddl of ["ALTER VIEW pending_jobs RENAME TO queued_jobs", "ALTER INDEX i RENAME TO j",
    "ALTER TYPE state RENAME VALUE 'a' TO 'b'", "ALTER VIEW jobs SET SCHEMA archived"]) {
    const block = `DO $$ BEGIN ${ddl}; END $$`;
    assert.match(migrationFindings([migration(50, "rename", block)]).join(" "), /RUNNER_BREAKING/, ddl);
    assert.match(migrationFindings([migration(50, "rename", "SELECT 1", block)]).join(" "), /check.sql .*RUNNER_BREAKING/, ddl);
  }
  assert.deepEqual(migrationFindings([migration(50, "safe", "DO $$ BEGIN ALTER VIEW jobs SET (security_barrier = true); END $$")]), []);
});

test("a leading contract covers only the named retired object in a drop or rename", () => {
  const lint = (sql, check) => migrationFindings([migration(50, "cleanup", sql, check)]);
  const header = "-- contract: runs.old_id unused since v0.1.0-beta.12\n";
  const drop = "ALTER TABLE runs DROP COLUMN IF EXISTS old_id";
  for (const sql of [
    header + drop, header + "DO $$ BEGIN ALTER TABLE runs DROP COLUMN IF EXISTS old_id; END $$",
    header + "ALTER TABLE runs RENAME COLUMN old_id TO archived_id",
    "-- contract: old_jobs unused since 1.2.3\nDROP TABLE IF EXISTS old_jobs",
    "-- contract: old_jobs unused since 1.2.3\nALTER TABLE old_jobs RENAME TO archived_jobs",
    header + "DO $$ BEGIN IF true THEN ALTER TABLE runs RENAME COLUMN old_id TO archived_id; END IF; END $$",
  ]) assert.deepEqual(lint(sql), [], sql);
  for (const sql of [
    drop, header.replace("runs.", "other.") + drop, header.replace("v0.1.0-beta.12", "yesterday") + drop,
    "SELECT 1;\n" + header + drop, "/* " + header + " */ " + drop, "SELECT $$" + header + "$$; " + drop,
    header + drop + " CASCADE", header + drop + ", DROP COLUMN id", header + drop + "; DROP TABLE runs",
    header + "ALTER TABLE s.runs DROP COLUMN old_id", header + "ALTER TABLE runs ALTER old_id TYPE text",
    header + "ALTER TABLE runs ALTER COLUMN old_id DROP DEFAULT",
    "DO $$ BEGIN ALTER TABLE runs DROP COLUMN old_id; END $$",
    "DO $$ BEGIN EXECUTE 'DROP TABLE runs'; END $$",
  ]) assert.match(lint(sql).join(" "), /RUNNER_BREAKING/, sql);
  assert.match(lint(header + drop, header + drop).join(" "), /check.sql .*RUNNER_BREAKING/);
  assert.match(lint(header + mark + drop).join(" "), /RUNNERS_MARKER/);
  assert.match(lint(header + drop + "; CREATE INDEX i ON other (id)").join(" "), /BLOCKING_INDEX/);
});

test("migrate retires a reviewed column without raising the floor and refuses a different one first", pgOnly, async (t) => {
  const { schema, conn } = await setup(t);
  await migrate(conn, schema, at, shipped);
  const prior = await runnerFloorOf(conn, schema);
  await conn.query(`ALTER TABLE ${schema}.runs ADD COLUMN obsolete integer`);
  const drop = (name) => migration(shipped.length + 1, "cleanup",
    `-- contract: runs.obsolete unused since 1.2.3\nALTER TABLE runs DROP COLUMN IF EXISTS ${name}`);
  const before = await snapshot(conn, schema);
  await assert.rejects(migrate(conn, schema, at, [...shipped, drop("id")]), /RUNNER_BREAKING/);
  assert.deepEqual(await snapshot(conn, schema), before);
  const files = [...shipped, drop("obsolete")];
  assert.equal(await migrate(conn, schema, at, files), files.length);
  assert.equal((await runnerFloorOf(conn, schema)).runnerFloor, prior.runnerFloor);
  await assert.rejects(conn.query(`SELECT obsolete FROM ${schema}.runs`), { code: "42703" });
});

test("neither a previous statement's marker nor a published file exempts a preflight", () => {
  assert.match(migrationFindings([migration(50, "batch", "-- backfill: batched\nSELECT 1;" + batch.slice(batch.indexOf("WITH")))])[0], /statement 2 .*UNBOUNDED_UPDATE/);
  assert.match(migrationFindings([{ ...shipped[25], check: "UPDATE runs SET epoch = 0" }])[0], /0026_run_disk.check.sql statement 1 .*UNBOUNDED_UPDATE/);
});

test("published exceptions require the exact version and digest", () => {
  for (const version of [2, 19, 20, 23, 26, 33, 43, 45]) {
    const { sql, name } = shipped[version - 1];
    for (const changed of [migration(version, name, sql + " "), migration(50, name, sql)]) {
      assert.ok(migrationFindings([changed]).length, name);
    }
  }
});

for (const [rule, violations] of Object.entries(refusals)) {
  test(`CI refuses ${rule} at the statement that needs changing`, () => {
    for (const sql of violations) {
      const findings = migrationFindings([migration(50, "unsafe", sql)]);
      assert.ok(findings.some((f) => f.includes(rule) && f.includes("0050_unsafe.sql") && f.includes("statement 1")), sql);
    }
  });

  test(`pending ${rule} stops before preflight and ledger repair with the CI finding`, pgOnly, async (t) => {
    const { schema, conn } = await setup(t);
    await restore(conn, schema);
    await conn.query("ALTER TABLE schema_migrations DROP COLUMN runners_breaking");
    const before = await snapshot(conn, schema);
    const first = migration(41, "first", "CREATE TABLE migration_first (id integer)", "SELECT 1 WHERE false");
    for (const sql of violations) {
      const candidate = migration(42, "candidate", (sql.startsWith(mark) ? mark : "") + "SELECT 'private;value';\n" + sql);
      const seen = track(conn);
      const pending = [first, candidate];
      await assert.rejects(migrate(seen, schema, at, [...release, ...pending]), (error) => {
        assert.equal(error.name, "MigrationLintError", sql);
        const findings = migrationFindings(pending);
        assert.ok(findings.some((f) => f.includes(rule) && f.includes("0042_candidate.sql") && f.includes("statement 2") && error.message.includes(f)), sql);
        assert.doesNotMatch(error.message, /private|SELECT|ALTER TABLE|UPDATE runs/i);
        return true;
      });
      assert.ok(!seen.queries.some((q) => [first.check, first.sql, candidate.sql].includes(q) || /^(ALTER|CREATE|INSERT)/.test(q)));
    }
    assert.deepEqual(await snapshot(conn, schema), before);
  });
}

test("registered constraints bind at commit and validate separately, and only the selected keys change once", pgOnly, async (t) => {
  const { schema, conn, connect } = await setup(t);
  await restore(conn, schema);
  const observer = await connect();
  const columns = migration(41, "columns", `ALTER TABLE runs ADD probe integer;
    ALTER TABLE pi_entries ADD probe integer;
    ALTER TABLE run_attempts ADD probe integer, ADD parent TEXT COLLATE "C"`);
  const constraints = migration(42, "checks", mark + check + " NOT VALID; " + fk + " NOT VALID");
  const files = [...release, columns, constraints];
  await assert.rejects(migrate(conn, schema, at, [...files, migration(43, "early", "ALTER TABLE run_attempts VALIDATE CONSTRAINT run_attempts_died_check")]), /CONSTRAINT_VALIDATION/);
  files.push(migration(43, "batch", batch + ";\n" + journal));
  const seen = track(conn);
  for (let i = 0; i < 2; i++) assert.equal(await migrate(seen, schema, at, files), 43);
  for (const file of files.slice(-3)) assert.equal(seen.queries.filter((q) => q === file.sql).length, 1);
  for (const [table, order, size] of [["runs", "id", 2], ["pi_entries", "run_id, id", 1]]) {
    const { rows } = await observer.query(`SELECT probe FROM ${table} ORDER BY ${order}`);
    assert.ok(rows.length > size);
    assert.deepEqual(rows.map((r) => r.probe), rows.map((_, i) => i < size ? 1 : null));
  }
  const flags = async () => (await observer.query("SELECT convalidated FROM pg_constraint WHERE conrelid = 'run_attempts'::regclass AND conname IN ('run_attempts_died_check','run_attempts_fault_check')")).rows.map((r) => r.convalidated);
  assert.deepEqual(await flags(), [false, false]);
  await assert.rejects(observer.query("UPDATE run_attempts SET probe = -1"), { code: "23514" });
  await assert.rejects(observer.query("UPDATE run_attempts SET parent = 'absent'"), { code: "23503" });
  assert.deepEqual(await validateChecks(conn, schema), []);
  assert.deepEqual(await flags(), [true, true]);
});

test("after 0044 an unmarked NOT VALID CHECK and foreign key apply, bind every write at commit, leave the runner floor and validate after commit", pgOnly, async (t) => {
  const { schema, conn, connect } = await setup(t);
  await restore(conn, schema);
  const observer = await connect();
  const columns = migration(41, "columns", `ALTER TABLE run_attempts ADD probe integer, ADD parent TEXT COLLATE "C"`);
  const spacers = [42, 43, 44].map((version) => migration(version, `spacer_${version}`, "SELECT 1"));
  const files = [...release, columns, ...spacers];
  const constraints = `${guarded(check + " NOT VALID")};\n${guarded(fk + " NOT VALID DEFERRABLE INITIALLY IMMEDIATE")}`;
  const before = await snapshot(conn, schema);
  assert.deepEqual(before.floor, { version: 40, runnerFloor: 39 });
  // Refused before any pending file runs: the marker and inline validation.
  for (const [sql, rule] of [[mark + constraints, /0045_constraints\.sql leading comment \[RUNNERS_MARKER\]/],
    [`${constraints};\nALTER TABLE run_attempts VALIDATE CONSTRAINT run_attempts_fault_check`, /0045_constraints\.sql statement 3 \[CONSTRAINT_VALIDATION\]/]]) {
    await assert.rejects(migrate(conn, schema, at, [...files, migration(45, "constraints", sql)]), { name: "MigrationLintError", message: rule });
    assert.deepEqual(await snapshot(conn, schema), before);
  }
  assert.equal(await migrate(conn, schema, at, [...files, migration(45, "constraints", constraints)]), 45);
  const after = await snapshot(conn, schema);
  assert.equal(after.floor.runnerFloor, before.floor.runnerFloor, "no runner floor raised");
  assert.equal(after.ledger.at(-1).runners_breaking, false);
  const flags = async () => (await observer.query("SELECT conname, convalidated FROM pg_constraint WHERE conrelid = 'run_attempts'::regclass AND conname IN ('run_attempts_died_check','run_attempts_fault_check') ORDER BY conname")).rows.map((r) => r.convalidated);
  assert.deepEqual(await flags(), [false, false]);
  // Another connection's writes, as the previous release makes them, are held to both from the commit on.
  await assert.rejects(observer.query("UPDATE run_attempts SET probe = -1"), { code: "23514" });
  await assert.rejects(observer.query("UPDATE run_attempts SET parent = 'absent'"), { code: "23503" });
  assert.deepEqual(await validateChecks(conn, schema), []);
  assert.deepEqual(await flags(), [true, true]);
  // A store that lost its record of the file applies it again unharmed.
  await conn.query(`DELETE FROM ${schema}.schema_migrations WHERE version = 45`);
  assert.equal(await migrate(conn, schema, at, [...files, migration(45, "constraints", constraints)]), 45);
  assert.deepEqual(await flags(), [true, true]);
});

test("deeply nested literals in a body are read without exhausting the stack", () => {
  const tags = Array.from({ length: 10_000 }, (_, i) => `$t${i}$`);
  for (const sql of [`SELECT ${tags.join("")}${[...tags].reverse().join("")}`, `DO ${tags.join(" EXECUTE ")}`]) assert.deepEqual(migrationFindings([migration(45, "nested", sql)]), []);
});

test("a committed file is visible before the next check while the session lock excludes another migrator", pgOnly, async (t) => {
  const { schema, conn, connect } = await setup(t);
  const probe = await connect();
  const first = migration(1, "first", "CREATE TABLE first_file (n int)");
  const second = migration(2, "second", "CREATE TABLE second_file (n int)", "SELECT 'fix the second file' AS refusal");
  const lockFree = async () => (await probe.query("SELECT pg_try_advisory_xact_lock(hashtext($1), hashtext('migrate')) AS free", [schema])).rows[0].free;
  let checked = false;
  const seen = track(conn, async (sql, params) => {
    if (sql === second.check) {
      assert.equal(await lockFree(), false, "a competing migrator cannot enter between files");
      assert.equal((await probe.query(`SELECT version FROM ${schema}.schema_migrations`)).rows[0].version, 1);
      await probe.query(`INSERT INTO ${schema}.first_file VALUES (7)`);
      checked = true;
    }
    return conn.query(sql, params);
  });
  await assert.rejects(migrate(seen, schema, at, [first, second]), /fix the second file/);
  assert.ok(checked);
  assert.equal(await lockFree(), true, "failure releases the session lock");
  delete second.check;
  let applied;
  assert.equal(await migrate(conn, schema, at, [first, second], undefined, undefined, (files) => { applied = files; }), 2);
  assert.deepEqual(applied, [second]);
  assert.equal(await lockFree(), true, "success releases the session lock");
  assert.deepEqual((await probe.query(`SELECT n FROM ${schema}.first_file`)).rows, [{ n: 7 }]);
});

test("a lost unlock acknowledgement discards the migrating session", pgOnly, async (t) => {
  const { schema, conn } = await setup(t);
  const seen = track(conn, async (sql, params) => {
    const result = await conn.query(sql, params);
    if (sql.includes("pg_advisory_unlock")) throw new Error("lost reply");
    return result;
  });
  const first = migration(1, "first", "CREATE TABLE first_file (n int)");
  await assert.rejects(migrate(seen, schema, at, [first]), { name: "SetupTransactionUncertain" });
  assert.equal((await conn.query(`SELECT version FROM ${schema}.schema_migrations`)).rows[0].version, 1);
});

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
    const partial = await snapshot(probe, schema);
    assert.deepEqual(partial.ledger.slice(0, -1), before.ledger);
    assert.equal(partial.ledger.at(-1).version, 41);
    assert.deepEqual(partial.runs, before.runs);
    assert.equal(seen.queries.filter((sql) => sql === migrations[40].sql).length, 1);
    assert.equal(partial.catalog.some((row) => row.column_name === "migration_test"), false);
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

test("a transient lock refusal keeps the session lock across retry", pgOnly, async (t) => {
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
      assert.equal((await probe.query("SELECT pg_try_advisory_xact_lock(hashtext($1), hashtext('migrate')) AS available", [schema])).rows[0].available, false);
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
    if (sql.includes("pg_advisory_lock")) throw transient;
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

const concurrent = "-- transaction: none\nCREATE INDEX CONCURRENTLY IF NOT EXISTS migration_lookup ON runs (epoch, id);";

test("transaction opt-out admits one guarded concurrent index and nothing else", () => {
  const lint = (sql, check) => migrationFindings([migration(50, "lookup", sql, check)]);
  assert.deepEqual(lint(concurrent), []);
  assert.deepEqual(lint("-- Check old writers first.\r\n" + concurrent.replace("CREATE", "CREATE UNIQUE")), []);
  assert.equal(lint(concurrent + " SELECT 1").length, 1, "one refusal for the whole opt-out file");
  assert.match(lint(mark + concurrent).join(" "), /RUNNERS_MARKER/);
  assert.match(lint("SELECT 1", concurrent).join(" "), /CONCURRENT_INDEX/);
  for (const bad of [
    "SELECT 1;\n" + concurrent, concurrent + " SELECT 1", concurrent + "\n" + concurrent,
    "-- transaction: none\nSELECT 1", "-- transaction: other\nSELECT 1",
    concurrent.replace("IF NOT EXISTS ", ""), concurrent.replace("CONCURRENTLY ", ""),
    concurrent.replace("runs", "other.runs"), concurrent.replace("epoch", "abs(epoch)"),
    concurrent.replace("epoch", "epoch DESC"), concurrent.replace(";", " WHERE epoch > 0"),
    concurrent.replace("migration_lookup", "x".repeat(64)),
  ]) assert.match(lint(bad).join(" "), /CONCURRENT_INDEX/, bad);
});

test("a concurrent index keeps the migration lock and resumes after a lost build reply", pgOnly, async (t) => {
  const { schema, conn, connect } = await setup(t);
  await migrate(conn, schema, at, shipped);
  const probe = await connect();
  const version = shipped.length + 1;
  const file = migration(version, "lookup", concurrent);
  const files = [...shipped, file];
  const state = async () => (await probe.query(`SELECT (SELECT max(version) FROM ${schema}.schema_migrations) AS top,
    schema_version, to_regclass('${schema}.migration_lookup')::oid AS oid FROM ${schema}.store_meta`)).rows[0];
  await conn.query("SET search_path TO public; SET lock_timeout TO '9s'; SET statement_timeout TO '12s'");
  const settings = async () => (await conn.query("SELECT current_setting('search_path') AS path, current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement")).rows;
  const before = await settings();
  await assert.rejects(migrate(conn, schema, at, [...shipped, { ...file, check: "SELECT 'wait for writers' AS refusal" }]), /wait for writers/);
  await assert.rejects(migrate(conn, schema, at, [...shipped, { ...file, check: "DELETE FROM runs" }]), { code: "25006" });
  assert.equal((await state()).oid, null);
  const interrupted = track(conn, async (sql, params) => {
    if (sql !== concurrent) return conn.query(sql, params);
    assert.equal((await probe.query("SELECT pg_try_advisory_xact_lock(hashtext($1), hashtext('migrate')) AS free", [schema])).rows[0].free, false);
    await conn.query(sql, params);
    throw new Error("lost index build reply");
  });
  await assert.rejects(migrate(interrupted, schema, at, files), /lost index build reply/);
  assert.deepEqual(await settings(), before);
  const partial = await state();
  assert.ok(partial.oid);
  assert.equal(Number(partial.top), version - 1);
  assert.equal(Number(partial.schema_version), version - 1);
  await migrate(conn, schema, at, files);
  assert.deepEqual(await state(), { top: version, schema_version: version, oid: partial.oid });
  assert.deepEqual(await settings(), before);
  const seen = track(conn);
  await migrate(seen, schema, at, files);
  assert.ok(!seen.queries.includes(concurrent));
  await assert.rejects(migrate(conn, schema, at, [...shipped, migration(version, "lookup", concurrent + "\n")]), /an applied migration is never edited/);
});

test("a same-name index must be valid and match the entire definition before the ledger advances", pgOnly, async (t) => {
  const { schema, conn } = await setup(t);
  await migrate(conn, schema, at, shipped);
  const files = [...shipped, migration(shipped.length + 1, "lookup", concurrent)];
  for (const sql of [
    "CREATE INDEX migration_lookup ON runs (id, epoch)", "CREATE INDEX migration_lookup ON runs (epoch, id DESC)",
    "CREATE INDEX migration_lookup ON runs (epoch, id) WHERE epoch > 0", "CREATE UNIQUE INDEX migration_lookup ON runs (epoch, id)",
    "CREATE TABLE migration_lookup (n int)", "CREATE INDEX migration_lookup ON runs (epoch, id) INCLUDE (state)",
  ]) {
    await conn.query(sql);
    const before = await snapshot(conn, schema);
    await assert.rejects(migrate(conn, schema, at, files), /migration_lookup.*invalid or different/);
    assert.deepEqual(await snapshot(conn, schema), before);
    await conn.query(sql.startsWith("CREATE TABLE") ? "DROP TABLE migration_lookup" : "DROP INDEX migration_lookup");
  }

  await conn.query("CREATE TABLE duplicates (n int); INSERT INTO duplicates VALUES (1), (1)");
  const unique = concurrent.replace("CREATE", "CREATE UNIQUE").replace("runs (epoch, id)", "duplicates (n)");
  const candidate = [...shipped, migration(shipped.length + 1, "unique_lookup", unique)];
  await assert.rejects(migrate(conn, schema, at, candidate), { code: "23505" });
  assert.equal((await conn.query("SELECT indisvalid FROM pg_index WHERE indexrelid = 'migration_lookup'::regclass")).rows[0].indisvalid, false);
  await assert.rejects(migrate(conn, schema, at, candidate), /migration_lookup.*invalid or different/);
  assert.equal((await runnerFloorOf(conn, schema)).version, shipped.length);
  await conn.query("DROP INDEX CONCURRENTLY migration_lookup");
  await conn.query("TRUNCATE duplicates");
  assert.equal(await migrate(conn, schema, at, candidate), shipped.length + 1);
});

test("a standalone index restores the original session limits or discards the session", pgOnly, async (t) => {
  const { schema, conn } = await setup(t);
  await migrate(conn, schema, at, shipped);
  const files = [...shipped, migration(shipped.length + 1, "lookup", concurrent)];
  setEnv(t, lockEnv, "200");
  await conn.query("SET statement_timeout TO '7s'");
  const seen = track(conn, async (sql, params) => {
    if (sql === concurrent) {
      assert.equal((await conn.query("SHOW lock_timeout")).rows[0].lock_timeout, "200ms");
      assert.equal((await conn.query("SHOW statement_timeout")).rows[0].statement_timeout, "7s");
    }
    const result = await conn.query(sql, params);
    if (sql.includes("set_config('search_path'") && params[0] === schema) throw new Error("lost settings reply");
    return result;
  });
  await assert.rejects(migrate(seen, schema, at, files), { name: "SetupTransactionUncertain" });
  assert.equal((await runnerFloorOf(conn, schema)).version, shipped.length);
});
