// CI checks shipped files with the startup policy. A breaking statement requires a marker in 0023 through 0044.
// From 0045 on, both are refused. The SQLite store builds its schema in code and has no migration files to lint.
import assert from "node:assert/strict";
import { test } from "node:test";
import { LAST_UNMARKED, marksBreaking, migrationsIn, RUNNERS_BREAKING } from "../dist/store/index.js";
import { concurrentIndex } from "../dist/store/postgres/concurrent-index.js";
import { breakingStatements, statements } from "../dist/store/postgres/migration-lint.js";
import { migrationFindings } from "../dist/store/postgres/migrate.js";
import { buildSchema } from "../dist/store/store-schema.js";
import { SCHEMA_VERSION } from "../dist/store/schema.js";

const name = (m) => `${String(m.version).padStart(4, "0")}_${m.name}.sql`;

test("every shipped migration passes startup policy including the breaking header past LAST_UNMARKED", () => {
  assert.deepEqual(migrationFindings(migrationsIn()), []);
});

function checkVersion(m) {
  // Only an isolated concurrent index is recorded by the runner after catalog verification.
  if (concurrentIndex(m)) return;
  const last = statements(m.sql).at(-1);
  assert.equal(last?.words.join(" ").toLowerCase(), `update store_meta set schema_version = ${m.version} where singleton = 1`, name(m));
}

test("every PostgreSQL upgrade records its own version in store_meta", () => {
  for (const m of migrationsIn().slice(1)) checkVersion(m);
});

test("only the complete concurrent index form can omit the final version update", () => {
  const version = migrationsIn().length + 1;
  const check = (sql) => checkVersion({ version, name: "candidate", sql });
  const index = "-- index: concurrent\nCREATE INDEX CONCURRENTLY IF NOT EXISTS runs_by_epoch ON runs (epoch);";
  check(index);
  for (const sql of [
    "SELECT 1", `UPDATE store_meta SET schema_version = ${version - 1} WHERE singleton = 1`,
    "-- index: concurrent\nSELECT 1", index.replace("CONCURRENTLY ", ""), index.replace("concurrent", "concurrent extra"),
    index.replace("INDEX", "UNIQUE INDEX"), index + " SELECT 1",
  ]) assert.throws(() => check(sql), assert.AssertionError, sql);
});

// From 0045 on, a migration works with the release before it, server and runner alike: a server of that release opens the
// schema it leaves (its rollback) and runs the same statements as its runners. So no file after the newest one that may
// carry the header (LAST_BREAKING) raises the runner floor: a change an earlier release cannot run beside is split across
// releases, the additive half first. A shipped file is never edited, so 0001-0044 keep theirs.
const LAST_BREAKING = 44;

/** The files of `migrations` after LAST_BREAKING that carry the header. */
const markedAfter = (migrations) => migrations.filter((m) => m.version > LAST_BREAKING && (m.breaking || marksBreaking(m.sql))).map(name);

test("no migration after 0044 carries the runners: breaking header: each one works with the release before it", () => {
  const shipped = migrationsIn();
  assert.ok(shipped.some((m) => m.version === LAST_BREAKING), "0044 ships");
  // The check finds such a file: one more, marked, after the shipped ones.
  assert.deepEqual(markedAfter([...shipped, { version: shipped.length + 1, name: "cleanup", sql: `-- A cleanup.\n${RUNNERS_BREAKING}\nDROP TABLE old_rows;\n` }]), [`${String(shipped.length + 1).padStart(4, "0")}_cleanup.sql`]);
  const marked = markedAfter(shipped);
  assert.deepEqual(marked, [], `${marked.join(", ")} carries "${RUNNERS_BREAKING}": from 0045 on every migration works with the release before it (no drop, rename, type change, NOT NULL without a default, or data rewrite), so an earlier server can open the schema it leaves. Make it additive, and leave the cleanup for a later design that says when the earlier release is gone.`);
});

test("0023, the first migration past LAST_UNMARKED, is additive: a nullable column, and a NOT NULL one with a default and a CHECK", () => {
  const m = migrationsIn().find((each) => each.version === 23);
  assert.ok(m && m.version === LAST_UNMARKED + 1, "0023 is the first the lint reads");
  assert.deepEqual(breakingStatements(m.sql), [], name(m));
  assert.equal(m.breaking, false, "and it carries no header");
});

test("no migration up to LAST_UNMARKED carries the header: the rule starts after them, and each of them counts as breaking", () => {
  const shipped = migrationsIn();
  assert.ok(shipped.length >= LAST_UNMARKED, "the unmarked ones ship");
  assert.deepEqual(shipped.filter((m) => m.version <= LAST_UNMARKED && m.breaking).map(name), []);
  // The lint would have caught the earlier history's destructive steps: 0020 renames the table runners kept their relay
  // in, and 0011 drops the table of each run's MCP pins.
  assert.ok(breakingStatements(shipped[19].sql).some((b) => /RENAME TO runners/i.test(b.statement)), name(shipped[19]));
  assert.ok(breakingStatements(shipped[10].sql).some((b) => /DROP TABLE IF EXISTS mcp_pins/i.test(b.statement)), name(shipped[10]));
  // And passes their additive ones: a nullable column with a CHECK that reads IS NOT NULL (0015), a trigger rebuilt.
  assert.deepEqual(breakingStatements(shipped[14].sql), [], name(shipped[14]));
});

test("the lint finds a drop, a rename, a type change, a column made NOT NULL and a NOT NULL column with no default", () => {
  const found = (sql) => breakingStatements(sql).map((b) => b.why);
  for (const sql of [
    "DROP TABLE runner_relays;",
    "DROP INDEX IF EXISTS runs_listing;",
    "ALTER TABLE runs DROP COLUMN labels;",
    "ALTER TABLE runs DROP CONSTRAINT runs_state_check;",
    "ALTER TABLE runs ALTER COLUMN labels DROP DEFAULT;",
    "ALTER TABLE runs RENAME COLUMN labels TO tags;",
    "ALTER TABLE runs RENAME TO jobs;",
    "ALTER TABLE runs SET SCHEMA elsewhere;",
    "ALTER TABLE runs ALTER COLUMN cost TYPE NUMERIC;",
    "ALTER TABLE runs ALTER cost SET DATA TYPE NUMERIC USING cost::numeric;",
    "ALTER TABLE runs ALTER COLUMN labels SET NOT NULL;",
    "ALTER TABLE runs ADD COLUMN attempt BIGINT NOT NULL;",
    "ALTER TABLE runs ADD attempt BIGINT NOT NULL;",
    "ALTER TABLE runs ADD COLUMN note TEXT, ADD COLUMN attempt BIGINT NOT NULL CHECK (attempt >= 0);",
    // A primary key makes its columns NOT NULL; ON DELETE SET DEFAULT is no default of the column's own.
    "ALTER TABLE runs ADD PRIMARY KEY (note);",
    "ALTER TABLE runs ADD CONSTRAINT runs_note_key PRIMARY KEY (note);",
    "ALTER TABLE events ADD COLUMN sequence BIGINT PRIMARY KEY;",
    "ALTER TABLE runs ADD COLUMN owner_id BIGINT NOT NULL REFERENCES owners (id) ON DELETE SET DEFAULT;",
    // A dollar-quoted body whose tag holds a digit is still a body, and a statement after it still read.
    "DO $fn1$ BEGIN PERFORM 1; END $fn1$; ALTER TABLE runs DROP COLUMN labels;",
  ]) {
    assert.ok(found(sql).length > 0, `found in: ${sql}`);
  }
});

test("a required column on a qualified table is breaking even when ADD omits COLUMN", () => {
  for (const table of ["agentrun.runs", 'IF EXISTS ONLY "my schema" . "runs"', "runs *"]) {
    const sql = `ALTER TABLE ${table} ADD attempt BIGINT NOT NULL`;
    const lint = (sql, version = 50) => migrationFindings([{ version, name: "attempt", sql }]);
    assert.match(lint(sql)[0] ?? "", /0050_attempt.sql statement 1 .*RUNNER_BREAKING/, table);
    assert.deepEqual(lint(sql + " DEFAULT 0"), []);
    // The marker admits it up to 0044 only: after, the file works with the previous release.
    assert.deepEqual(lint(`${RUNNERS_BREAKING}\n${sql}`, 44), []);
    assert.match(lint(`${RUNNERS_BREAKING}\n${sql}`).join(" "), /RUNNERS_MARKER.*statement 1 .*RUNNER_BREAKING/, table);
  }
});

test("the lint passes additive steps, and reads no comment or string as a statement", () => {
  for (const sql of [
    "CREATE TABLE extra (id TEXT PRIMARY KEY, n BIGINT NOT NULL);",
    "CREATE INDEX IF NOT EXISTS extra_n ON extra (n);",
    "ALTER TABLE computer_intervals ADD COLUMN IF NOT EXISTS booked_ms BIGINT NOT NULL DEFAULT 0 CHECK (booked_ms >= 0);",
    "ALTER TABLE runs ADD COLUMN note TEXT;",
    "ALTER TABLE runs ADD COLUMN made BIGINT NOT NULL GENERATED ALWAYS AS (0) STORED;",
    "ALTER TABLE events ADD COLUMN sequence BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY;",
    "ALTER TABLE runs ALTER COLUMN labels DROP NOT NULL;",
    "ALTER TABLE runs ADD CONSTRAINT runs_note_check CHECK (note <> '');",
    "-- this file does not drop or rename anything\nUPDATE store_meta SET schema_version = 24 WHERE singleton = 1;",
    "/* DROP TABLE runs; */ SELECT 1;",
    "DO $fn1$ BEGIN PERFORM 1; END $fn1$;",
    "UPDATE commands SET refused = 'drop it: renamed type' WHERE id = 1;",
    "DO $$ BEGIN PERFORM 1; END $$;",
    "ALTER TABLE runs ADD COLUMN IF NOT EXISTS labels TEXT CHECK (labels IS NULL OR labels IS NOT NULL);",
    "DROP TRIGGER IF EXISTS runs_changed ON runs;",
    "ALTER TABLE runs ADD COLUMN note TEXT CHECK (note IS NULL OR (note IS NOT NULL AND length(note) > 0));",
  ]) {
    assert.deepEqual(breakingStatements(sql), [], sql);
  }
});

test("the header is a line of the migration's leading comment, nowhere else", () => {
  assert.equal(marksBreaking(`-- The store's schema, version 30.\n${RUNNERS_BREAKING}\n\nDROP TABLE x;`), true);
  assert.equal(marksBreaking(`\n${RUNNERS_BREAKING}\nDROP TABLE x;`), true);
  assert.equal(marksBreaking(`-- The store's schema, version 30.\nDROP TABLE x;\n${RUNNERS_BREAKING}\n`), false, "after a statement it marks nothing");
  assert.equal(marksBreaking("-- runners: breaking soon\nDROP TABLE x;"), false, "the line itself, nothing more");
  assert.equal(marksBreaking("-- The store's schema.\nCREATE TABLE x (id TEXT);"), false);
});

test("store-schema --build says the versions this build knows, from its own files, with no store", () => {
  assert.deepEqual(buildSchema(), { postgres: migrationsIn().at(-1).version, sqlite: SCHEMA_VERSION });
});

// Postgres reads a function body between a pair of `$tag$` delimiters (`$$` with no tag). A lone `$` is a syntax error
// that only a Postgres migrate run shows, and every Postgres-backed server then fails to start on it (0027 once shipped
// to CI as `AS $` ... `$;`). Outside comments, every `$` but a `$1` parameter is part of a delimiter, in pairs.
test("every shipped Postgres migration quotes its function bodies in matched $tag$ pairs, with no lone $", () => {
  const bad = [];
  for (const m of migrationsIn()) {
    const code = m.sql.replace(/--[^\n]*/g, "").replace(/\$\d+/g, "");
    const tags = new Map();
    const rest = code.replace(/\$([A-Za-z_]\w*)?\$/g, (tag) => {
      tags.set(tag, (tags.get(tag) ?? 0) + 1);
      return "";
    });
    if (rest.includes("$")) bad.push(`${name(m)}: a lone $`);
    for (const [tag, count] of tags) if (count % 2 !== 0) bad.push(`${name(m)}: ${tag} opens ${count} times, unmatched`);
  }
  assert.deepEqual(bad, []);
});

// A store whose record of a migration is gone has it applied again on a schema it already changed (store-postgres.test.mjs
// from 0003, store-trigger-template.test.mjs, run-census.test.mjs), so each migration from RUNS_AGAIN_FROM runs twice
// unharmed (0020 renames a table, so those tests drop its result by hand; each one after is written to run again). Read
// from each file's statements outside its dollar-quoted bodies, by pattern: a statement Postgres can't guard (ADD
// CONSTRAINT, CREATE TYPE) belongs in a DO body, and a body's own guard is not proven, only that one is named where it
// reads a column the file drops. A data UPDATE is not judged: each one here is written to land the same rows again.
const RUNS_AGAIN_FROM = 21;
/** What in `sql` would fail, or change data again, on a schema it already brought to its version. */
function notRunnableTwice(sql) {
  const code = sql.replace(/--[^\n]*/g, "");
  const bodies = [];
  const outside = code.replace(/\$(\w*)\$[\s\S]*?\$\1\$/g, (body) => (bodies.push(body), " "));
  const statements = outside.split(";").map((one) => one.replace(/\s+/g, " ").trim()).filter(Boolean);
  const bad = [];
  for (const statement of statements) {
    if (/\bCREATE (UNIQUE )?INDEX\b(?! (?:CONCURRENTLY )?IF NOT EXISTS)/i.test(statement) || /\bCREATE TABLE\b(?! IF NOT EXISTS)/i.test(statement)) bad.push(`made with no IF NOT EXISTS: ${statement}`);
    if (/\bADD COLUMN\b(?! IF NOT EXISTS)/i.test(statement)) bad.push(`a column added with no IF NOT EXISTS: ${statement}`);
    if (/\bDROP (TABLE|INDEX|COLUMN|TRIGGER|FUNCTION|CONSTRAINT)\b(?! IF EXISTS)/i.test(statement)) bad.push(`dropped with no IF EXISTS: ${statement}`);
    if (/\bCREATE SEQUENCE\b(?! IF NOT EXISTS)/i.test(statement)) bad.push(`made with no IF NOT EXISTS: ${statement}`);
    if (/\bCREATE FUNCTION\b/i.test(statement)) bad.push(`a function made with no OR REPLACE: ${statement}`);
    if (/\bCREATE VIEW\b/i.test(statement)) bad.push(`a view made with no OR REPLACE: ${statement}`);
    if (/\bADD CONSTRAINT\b/i.test(statement) || /\bCREATE TYPE\b/i.test(statement)) bad.push(`made with no guard Postgres takes (a DO body that finds it first): ${statement}`);
    if (/\bINSERT INTO\b/i.test(statement) && !/\bON CONFLICT\b/i.test(statement)) bad.push(`an insert with no ON CONFLICT: ${statement}`);
    if (/\bRENAME\b/i.test(statement)) bad.push(`a rename: ${statement}`);
    const trigger = /\bCREATE TRIGGER (\w+)/i.exec(statement)?.[1];
    if (trigger && !statements.some((one) => new RegExp(`^DROP TRIGGER IF EXISTS ${trigger}\\b`, "i").test(one))) bad.push(`a trigger made with no DROP TRIGGER IF EXISTS before it: ${statement}`);
  }
  // A column it drops is read before by a statement only in a body that finds the column first (a DO block over
  // information_schema.columns): run again, the column is gone.
  for (const [, column] of outside.matchAll(/\bDROP COLUMN (?:IF EXISTS )?(\w+)/gi)) {
    const names = new RegExp(`\\b${column}\\b`, "i");
    for (const statement of statements) if (names.test(statement) && !/\bDROP COLUMN\b/i.test(statement)) bad.push(`reads ${column}, which it drops, unguarded: ${statement}`);
    for (const body of bodies) if (names.test(body) && !new RegExp(`column_name = '${column}'`).test(body)) bad.push(`a body reads ${column}, which it drops, without finding it first`);
  }
  return bad;
}

test("every shipped Postgres migration from 0021 on runs again unharmed on a schema it already changed: each thing it makes or drops only where missing or there, and a column it drops read only while it is there", () => {
  const bad = migrationsIn().filter((m) => m.version >= RUNS_AGAIN_FROM).flatMap((m) => notRunnableTwice(m.sql).map((why) => `${name(m)}: ${why}`));
  assert.deepEqual(bad, []);
});

test("the run-again check finds a read of a dropped column outside its guard, each make or drop with no guard, a constraint or type made outside a DO body, and an insert with no ON CONFLICT", () => {
  const reads = "DELETE FROM learning_ledger l WHERE l.epoch <> 0;\nALTER TABLE learning_ledger DROP COLUMN IF EXISTS epoch;";
  assert.equal(notRunnableTwice(reads).length, 1, reads);
  const unchecked = "DO $$ BEGIN EXECUTE $q$DELETE FROM learning_ledger WHERE epoch <> 0$q$; END $$;\nALTER TABLE learning_ledger DROP COLUMN IF EXISTS epoch;";
  assert.equal(notRunnableTwice(unchecked).length, 1, unchecked);
  const guarded = "DO $$ BEGIN IF EXISTS (SELECT 1 FROM information_schema.columns WHERE column_name = 'epoch') THEN EXECUTE $q$DELETE FROM learning_ledger WHERE epoch <> 0$q$; END IF; END $$;\nALTER TABLE learning_ledger DROP COLUMN IF EXISTS epoch;";
  assert.deepEqual(notRunnableTwice(guarded), [], guarded);
  for (const sql of ["ALTER TABLE t DROP COLUMN c;", "CREATE INDEX i ON t (c);", "CREATE INDEX CONCURRENTLY i ON t (c);", "CREATE UNIQUE INDEX i ON t (c);", "CREATE TABLE t (c TEXT);", "ALTER TABLE t ADD COLUMN c TEXT;", "DROP TRIGGER x ON t;", "CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;", "CREATE TRIGGER x BEFORE UPDATE ON t FOR EACH ROW EXECUTE FUNCTION f();", "ALTER TABLE t RENAME TO u;",
    "ALTER TABLE t ADD CONSTRAINT t_c CHECK (c <> '');", "CREATE TYPE k AS ENUM ('a');", "CREATE SEQUENCE s;", "CREATE VIEW v AS SELECT 1;", "INSERT INTO t (c) VALUES ('a');"]) {
    assert.ok(notRunnableTwice(sql).length > 0, sql);
  }
  for (const sql of ["CREATE INDEX CONCURRENTLY IF NOT EXISTS i ON t (c);", "INSERT INTO t (c) VALUES ('a') ON CONFLICT DO NOTHING;", "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 't_c') THEN ALTER TABLE t ADD CONSTRAINT t_c CHECK (c <> ''); END IF; END $$;",
    "CREATE SEQUENCE IF NOT EXISTS s;", "CREATE OR REPLACE VIEW v AS SELECT 1;", "DROP TRIGGER IF EXISTS x ON t;\nCREATE TRIGGER x BEFORE INSERT OR UPDATE ON t FOR EACH ROW EXECUTE FUNCTION f();"]) {
    assert.deepEqual(notRunnableTwice(sql), [], sql);
  }
});
