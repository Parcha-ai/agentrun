import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { planMigrations } from "../dist/store/migrate-command.js";
import { openStore } from "../dist/store/open.js";
import { migrate, migrationFindings, migrationsIn, runnerFloorOf, validateChecks } from "../dist/store/postgres/migrate.js";
import { migrationLimits } from "../dist/store/postgres/migration-limits.js";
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
      queries.push(sql.text ?? sql);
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
  // Refused before any pending file runs: the marker, and validation in the same transaction.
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
  // Well above what the ledger reads before the check take on a busy machine, so the check is the one canceled.
  setEnv(t, statementEnv, "2000");
  const before = await snapshot(conn, schema);
  const seen = track(conn);
  const slow = migration(41, "slow_check", "CREATE TABLE migration_slow (id integer)", "DO $$ BEGIN PERFORM pg_sleep(30); END $$");
  await assert.rejects(migrate(seen, schema, at, [...release, slow]), {
    name: "MigrationLimitError",
    message: /0041_slow_check\.check\.sql.*statement timeout.*2000 ms.*AGENTRUN_STORE_MIGRATION_STATEMENT_MS/,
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
  await assert.rejects(migrate(broken, schema, at, [candidate]), error => {
    assert.equal(error.name, "SetupTransactionUncertain");
    assert.equal(error.cause.errors[0], transient);
    assert.match(error.cause.errors[1].message, /rollback refused/);
    return true;
  });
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

const indexSql = "-- index: concurrent\nCREATE INDEX CONCURRENTLY IF NOT EXISTS jobs_by_slot ON jobs (slot, id);";
const jobs = migration(shipped.length + 1, "jobs", "CREATE TABLE jobs (id integer, slot integer)");
const bySlot = migration(jobs.version + 1, "by_slot", indexSql);
const indexed = [...shipped, jobs, bySlot];
const byEpoch = migration(47, "runs_by_epoch", "-- index: concurrent\nCREATE INDEX CONCURRENTLY IF NOT EXISTS runs_by_epoch ON runs (epoch)");

async function waitForBuild(t, observer, builder, table) {
  await t.waitFor(async () => {
    const { rowCount } = await observer.query(
      "SELECT 1 FROM pg_locks WHERE pid = $1 AND relation = $2::regclass AND mode = 'ShareUpdateExclusiveLock' AND NOT granted",
      [builder.processID, table]);
    assert.equal(rowCount, 1);
  }, { timeout: 5000 });
}

test("only an isolated, marked concurrent build on plain columns can leave the transaction", () => {
  assert.deepEqual(migrationFindings([bySlot]), []);
  for (const sql of [
    indexSql.replace("IF NOT EXISTS ", ""), indexSql + " SELECT 1", indexSql + indexSql, indexSql.replace("CONCURRENTLY", "/* CONCURRENTLY */"),
    indexSql.replace("INDEX", "UNIQUE INDEX"), indexSql.replace("jobs (", "other.jobs ("),
    indexSql.replace("slot, id", "lower(slot)"), indexSql.replace("slot, id", "slot DESC"),
    indexSql.replace("jobs_by_slot", "a".repeat(64)), indexSql.replace(";", " WHERE slot > 0"),
    "-- index: concurrent\nSELECT 1", nestedBlock(indexSql), mark + indexSql,
  ]) assert.ok(migrationFindings([{ ...bySlot, sql }]).length, sql);
  assert.match(migrationFindings([{ ...bySlot, check: indexSql }]).join(" "), /check.sql.*CONCURRENT_INDEX/);
});

test("an interrupted concurrent build permits writes, excludes migrators and repairs only its invalid index", pgOnly, async (t) => {
  const { schema, conn, connect } = await setup(t);
  const holder = await connect(), writer = await connect();
  const priorBuild = shipped.slice(0, 49);
  const next = migration(50, "by_sequence", "-- index: concurrent\nCREATE INDEX CONCURRENTLY IF NOT EXISTS outcomes_by_sequence ON tool_outcomes (sequence, record_id);");
  const files = [...priorBuild, next];
  await migrate(conn, schema, at, priorBuild);
  assert.deepEqual(await validateChecks(conn, schema), []);
  const plan = await planMigrations(conn, schema, files);
  const recorded = async () => (await writer.query(`SELECT schema_version,
      (SELECT max(version) FROM schema_migrations) AS ledger,
      (SELECT rollback_evidence FROM schema_migrations WHERE version = $1) AS evidence
    FROM store_meta WHERE singleton = 1`, [next.version])).rows[0];
  const before = { schema_version: 49, ledger: 49, evidence: null };
  assert.deepEqual(await recorded(), before);
  await conn.query("SET search_path TO public");
  await conn.query("SET statement_timeout = '20s'");
  const hasTransactionTimeout = (await conn.query("SELECT current_setting('transaction_timeout', true) AS value")).rows[0].value !== null;
  if (hasTransactionTimeout) await conn.query("SET transaction_timeout = '22s'");
  await holder.query("BEGIN");
  await holder.query("INSERT INTO tool_outcomes VALUES ('run', 'turn', 'call', 1, 'first', '{}', 0)");
  const state = async () => (await writer.query("SELECT indexrelid, indisvalid FROM pg_index WHERE indexrelid = to_regclass('outcomes_by_sequence')")).rows[0];
  const attempt = assert.rejects(migrate(conn, schema, at, files), error => {
    assert.match(error.message, /by_sequence.*cancel.*inspect the plan/i);
    assert.equal(error.cause.code, "57014");
    return true;
  });
  try {
    await t.waitFor(async () => assert.equal((await state())?.indisvalid, false), { timeout: 5000 });
    assert.deepEqual(await recorded(), before);
    await writer.query("SET lock_timeout = '500ms'");
    await writer.query("INSERT INTO tool_outcomes VALUES ('run', 'turn', 'call', 2, 'second', '{}', 0)");
    assert.equal((await writer.query("SELECT pg_try_advisory_xact_lock(hashtext($1), hashtext('migrate')) AS free", [schema])).rows[0].free, false);
    const contender = migrationLimits({ [attemptsEnv]: "1", [lockEnv]: "100" });
    await assert.rejects(migrate(writer, schema, at, files, undefined, contender), /migration lock.*lock timeout.*100 ms/);
    await writer.query("SELECT pg_cancel_backend($1)", [conn.processID]);
    await attempt;
  } finally {
    await holder.query("ROLLBACK");
  }
  const interrupted = await state();
  assert.equal(interrupted.indisvalid, false);
  assert.deepEqual(await recorded(), before);
  assert.equal((await planMigrations(conn, schema, priorBuild)).rollback, undefined);
  await holder.query("BEGIN; LOCK TABLE tool_outcomes IN SHARE UPDATE EXCLUSIVE MODE");
  try {
    const short = migrationLimits({ [lockEnv]: "150" });
    await assert.rejects(migrate(conn, schema, at, files, undefined, short), /by_sequence.*lock timeout.*150 ms/);
    assert.deepEqual(await state(), interrupted, "repair still bounds DROP INDEX CONCURRENTLY");
  } finally {
    await holder.query("ROLLBACK");
  }
  const different = migration(next.version, "other", next.sql.replace("sequence, record_id", "record_id, sequence"));
  await assert.rejects(migrate(writer, schema, at, [...priorBuild, different]), /different definition/);
  assert.deepEqual(await state(), interrupted, "a different invalid index is untouched");
  assert.equal((await runnerFloorOf(writer, schema)).version, priorBuild.length);
  assert.equal((await conn.query("SHOW statement_timeout")).rows[0].statement_timeout, "20s");
  if (hasTransactionTimeout) assert.equal((await conn.query("SHOW transaction_timeout")).rows[0].transaction_timeout, "22s");
  assert.equal((await conn.query("SHOW lock_timeout")).rows[0].lock_timeout, "0");
  assert.equal((await writer.query("SELECT pg_try_advisory_xact_lock(hashtext($1), hashtext('migrate')) AS free", [schema])).rows[0].free, true);
  const told = [];
  const run = () => migrate(conn, schema, at, files, undefined, undefined, (batch) => told.push(batch));
  await run();
  const built = await state();
  assert.equal(built.indisvalid, true);
  const after = await recorded();
  assert.equal(after.schema_version, next.version);
  assert.equal(after.ledger, next.version);
  assert.equal(JSON.parse(after.evidence).ledgerSha256, plan.buildSha256);
  assert.deepEqual((await planMigrations(conn, schema, priorBuild)).rollback, {
    formatVersion: 1, compatible: true, prefixSha256: plan.ledgerSha256, verifiedLedgerSha256: plan.buildSha256,
  });
  await run();
  assert.deepEqual(told, [[next], []]);
  assert.deepEqual(await recorded(), after);
  assert.deepEqual(await state(), built);
  assert.equal((await conn.query("SHOW search_path")).rows[0].search_path, "public");
});

test("a valid build without its ledger entry is verified on retry, with the original plan and checksum", pgOnly, async (t) => {
  const { schema, conn } = await setup(t);
  const interrupted = track(conn, async (sql, params) => {
    if ((sql.text ?? sql).startsWith("INSERT INTO") && params?.[0] === bySlot.version) throw new Error("lost ledger write");
    return conn.query(sql, params);
  });
  await assert.rejects(migrate(interrupted, schema, at, indexed), /lost ledger write/);
  const before = await snapshot(conn, schema);
  const plan = await planMigrations(conn, schema, indexed);
  assert.equal(plan.version, jobs.version);
  assert.equal((await planMigrations(conn, schema, indexed.slice(0, -1))).rollback, undefined);
  assert.deepEqual(plan.sql, [{ file: String(bySlot.version).padStart(4, "0") + "_by_slot.sql", sql: indexSql, sha256: bySlot.sha256 }]);
  for (const change of ["jobs (id, slot)", "runs (id)"]) {
    const other = migration(bySlot.version, "other", indexSql.replace("jobs (slot, id)", change));
    const files = [...shipped, jobs, other];
    assert.match((await planMigrations(conn, schema, files)).refusals[0].refusal, /different definition/);
    await assert.rejects(migrate(conn, schema, at, files), /different definition/);
  }
  assert.deepEqual(await snapshot(conn, schema), before);
  const seen = track(conn);
  await migrate(seen, schema, at, indexed);
  assert.ok(!seen.queries.some((q) => /^(CREATE|DROP) INDEX/.test(q)));
  const after = await planMigrations(conn, schema, indexed);
  assert.equal(after.ledgerSha256, plan.buildSha256);
  assert.deepEqual(after.pending, []);
  assert.equal(after.runnerFloor, plan.runnerFloor);
  const previous = await planMigrations(conn, schema, indexed.slice(0, -1));
  assert.deepEqual(previous.rollback, {
    formatVersion: 1, compatible: true, prefixSha256: plan.ledgerSha256, verifiedLedgerSha256: plan.buildSha256,
  });
});

test("lint and preflight precede a concurrent build, and a failed ordinary suffix rolls back as a batch", pgOnly, async (t) => {
  const { schema, conn } = await setup(t);
  const first = migration(bySlot.version + 1, "first", "CREATE TABLE suffix (n integer)");
  const last = migration(first.version + 1, "last", "SELECT 1", "SELECT 'stop here' AS refusal");
  await assert.rejects(migrate(conn, schema, at, [...indexed, { ...first, sql: "CREATE INDEX i ON jobs(id)" }]), /BLOCKING_INDEX/);
  assert.equal((await runnerFloorOf(conn, schema)).version, null);
  await migrate(conn, schema, at, shipped);
  await assert.rejects(migrate(conn, schema, at, [...shipped, jobs, { ...bySlot, check: last.check }]), /stop here/);
  assert.equal((await runnerFloorOf(conn, schema)).version, shipped.length);
  assert.equal((await conn.query("SELECT to_regclass('jobs') AS name")).rows[0].name, null);
  await assert.rejects(migrate(conn, schema, at, [...indexed, first, last]), /stop here/);
  assert.equal((await runnerFloorOf(conn, schema)).version, bySlot.version);
  assert.equal((await conn.query("SELECT to_regclass('suffix') AS name")).rows[0].name, null);
  const later = migration(last.version, "later", indexSql.replace("jobs_by_slot ON jobs (slot, id)", "suffix_by_n ON suffix (n)"));
  const told = [];
  await migrate(conn, schema, at, [...indexed, first, later], undefined, undefined, (files) => told.push(files));
  assert.deepEqual(told, [[first, later]]);
});

test("committed checks are validated before a concurrent index can fail and leave pending SQL", pgOnly, async (t) => {
  const { schema, conn, connect } = await setup(t);
  const observer = await connect();
  await migrate(conn, schema, at, shipped.slice(0, 45));
  await validateChecks(conn, schema);
  const files = [...shipped.slice(0, 46), byEpoch];
  await observer.query("BEGIN; LOCK TABLE runs IN SHARE UPDATE EXCLUSIVE MODE");
  const seen = track(conn, async (sql, params) => {
    if ((sql.text ?? sql).includes('VALIDATE CONSTRAINT "runners_relay_pair"')) {
      // Another session can write runners after the prefix commits, but cannot take over migration.
      await observer.query("LOCK TABLE runners IN ROW EXCLUSIVE MODE NOWAIT");
      assert.equal((await observer.query("SELECT pg_try_advisory_xact_lock(hashtext($1), hashtext('migrate')) AS free", [schema])).rows[0].free, false);
    }
    return conn.query(sql, params);
  });
  const attempt = assert.rejects(migrate(seen, schema, at, files), /runs_by_epoch.*cancel/);
  try {
    await waitForBuild(t, observer, conn, "runs");
    await observer.query("SELECT pg_cancel_backend($1)", [conn.processID]);
    await attempt;
  } finally {
    await observer.query("ROLLBACK");
  }
  const plan = await planMigrations(observer, schema, files);
  assert.equal(plan.version, 46);
  assert.deepEqual(plan.pending, ["0047_runs_by_epoch.sql"]);
  assert.deepEqual(plan.validationPending, []);
  const applied = [];
  await migrate(conn, schema, at, files, undefined, undefined, (batch) => applied.push(...batch));
  assert.deepEqual(applied, [byEpoch]);
  assert.equal((await planMigrations(observer, schema, files)).ledgerSha256, plan.buildSha256);
});

test("only CREATE waits past the session, client and migration timeouts and restores them before recording", pgOnly, async (t) => {
  const { schema, conn } = await setup(t);
  await migrate(conn, schema, at, indexed.slice(0, -1));
  await validateChecks(conn, schema);
  const { default: pg } = await import("pg");
  const builder = new pg.Client({ connectionString: PG_URL, query_timeout: 700 });
  builder.on("error", () => {});
  await builder.connect();
  const settings = async () => (await builder.query("SELECT name, setting FROM pg_settings WHERE name IN ('lock_timeout','statement_timeout','transaction_timeout') ORDER BY name")).rows;
  try {
    await builder.query("SET lock_timeout = '350ms'; SET statement_timeout = '500ms'");
    if ((await settings()).some(row => row.name === "transaction_timeout")) await builder.query("SET transaction_timeout = '600ms'");
    const original = await settings();
    await conn.query("BEGIN; LOCK TABLE jobs IN SHARE UPDATE EXCLUSIVE MODE");
    const seen = track(builder, async (sql, params) => {
      if ((sql.text ?? sql).startsWith("INSERT INTO")) assert.deepEqual(await settings(), original);
      return builder.query(sql, params);
    });
    const short = migrationLimits({ [lockEnv]: "350", [statementEnv]: "500" });
    const result = migrate(seen, schema, at, indexed, undefined, short).catch(error => error);
    try {
      await waitForBuild(t, conn, builder, "jobs");
      await conn.query("SELECT pg_sleep(0.85)");
    } finally {
      await conn.query("ROLLBACK");
    }
    assert.equal(await result, bySlot.version);
    assert.deepEqual(await settings(), original);
    assert.equal((await planMigrations(conn, schema, indexed)).pending.length, 0);
  } finally {
    await builder.end();
  }
});

test("failed index and cleanup retain every cause and require discarding the connection", pgOnly, async (t) => {
  const { schema, conn } = await setup(t);
  const failed = new Error("build failed"), restore = new Error("restore failed"), unlock = new Error("unlock failed");
  let building = false;
  const seen = track(conn, async (sql, params) => {
    const text = sql.text ?? sql;
    if (text.startsWith("CREATE INDEX CONCURRENTLY")) {
      building = true;
      throw failed;
    }
    if (building && text.includes("set_config")) throw restore;
    if (text.includes("pg_advisory_unlock")) throw unlock;
    return conn.query(sql, params);
  });
  await assert.rejects(migrate(seen, schema, at, indexed), error => {
    assert.equal(error.name, "SetupTransactionUncertain");
    assert.match(error.message, /build failed.*restore.*lock release/);
    const [uncertain, release] = error.cause.errors;
    assert.equal(release, unlock);
    assert.equal(uncertain.name, "SetupTransactionUncertain");
    assert.equal(uncertain.cause.errors[0].cause, failed);
    assert.equal(uncertain.cause.errors[1], restore);
    return true;
  });
});

test("an interrupted prefix retries validation before the index even when only the index remains", pgOnly, async (t) => {
  const { schema, conn, connect } = await setup(t);
  await migrate(conn, schema, at, shipped.slice(0, 45));
  await validateChecks(conn, schema);
  const files = [...shipped.slice(0, 46), byEpoch];
  const first = await connect();
  const interrupted = track(first, async (sql, params) => {
    const result = await first.query(sql, params);
    if (sql === "COMMIT") await first.end();
    return result;
  });
  await assert.rejects(migrate(interrupted, schema, at, files), { name: "SetupTransactionUncertain" });
  const plan = await planMigrations(conn, schema, files);
  assert.deepEqual(plan.pending, ["0047_runs_by_epoch.sql"]);
  assert.deepEqual(plan.validationPending, [{ table: "runners", name: "runners_relay_pair" }]);
  const retry = track(conn);
  await migrate(retry, schema, at, files);
  const validation = retry.queries.findIndex(q => q.includes('VALIDATE CONSTRAINT "runners_relay_pair"'));
  assert.ok(validation >= 0 && validation < retry.queries.findIndex(q => q.startsWith("CREATE INDEX CONCURRENTLY")));
  const after = await planMigrations(conn, schema, files);
  assert.deepEqual(after.validationPending, []);
  assert.equal(after.ledgerSha256, plan.buildSha256);
});

test("a validation failure stops the next index even on a retry with no preceding files", pgOnly, async (t) => {
  const { schema, conn, connect } = await setup(t);
  const holder = await connect();
  await migrate(conn, schema, at, shipped.slice(0, 45));
  await validateChecks(conn, schema);
  const files = [...shipped.slice(0, 46), byEpoch];
  const seen = track(conn, async (sql, params) => {
    if ((sql.text ?? sql).includes('VALIDATE CONSTRAINT "runners_relay_pair"')) {
      await holder.query("LOCK TABLE runners IN SHARE UPDATE EXCLUSIVE MODE NOWAIT");
    }
    return conn.query(sql, params);
  });
  await holder.query("BEGIN");
  try {
    const short = migrationLimits({ [lockEnv]: "150" });
    for (let i = 0; i < 2; i++) {
      await assert.rejects(migrate(seen, schema, at, files, undefined, short), /runs_by_epoch.*runners_relay_pair.*lock_timeout/);
      const plan = await planMigrations(conn, schema, files);
      assert.equal(plan.version, 46);
      assert.deepEqual(plan.pending, ["0047_runs_by_epoch.sql"]);
      assert.deepEqual(plan.validationPending, [{ table: "runners", name: "runners_relay_pair" }]);
      assert.ok(!seen.queries.some(q => /^CREATE INDEX CONCURRENTLY/.test(q)));
    }
  } finally {
    await holder.query("ROLLBACK");
  }
  await migrate(conn, schema, at, files);
  const after = await planMigrations(conn, schema, files);
  assert.deepEqual(after.validationPending, []);
  assert.equal(after.ledgerSha256, after.buildSha256);
});
