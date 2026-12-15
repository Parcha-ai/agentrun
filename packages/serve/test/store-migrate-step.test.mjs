// Migrations as a deploy step of their own (store/migrate-command.ts, migrate.ts): `agentrun-serve migrate --plan` writes
// nothing, `agentrun-serve migrate` applies what is pending, and a server with AGENTRUN_MIGRATE=off applies nothing and
// refuses a schema behind its build, naming the pending files and the command. A server and a runner that know
// migrations 1..k open and serve a schema a later release took to k+1 (its rollback), and both refuse one whose file k
// is not this build's text. "This build" is the earlier release in these tests: the later one is this build's migrations
// and one more, applied as its migrate would (migrate()).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AppliedMigrationChanged, migrate, migrateMode, migrationsIn, openPostgresStore, openStore, SchemaVersionUnknown, StoreAwaitsMigration } from "../dist/store/index.js";
import { fileOf, validateChecks } from "../dist/store/postgres/migrate.js";
import { answerMs, migrateMain, planLines, planMigrations } from "../dist/store/migrate-command.js";
import { readStoreSchema } from "../dist/store/store-schema.js";
import { client, dropSchema, freshSchema, PG_URL, postgresOnly } from "./store-target.mjs";

const ONLY = postgresOnly("the Postgres store's migrate step");
const SHIPPED = migrationsIn();
const KNOWN = SHIPPED.at(-1).version;
const at = 1_750_000_000_000;

const migration = (version, name, sql, check) => ({ version, name, sql, sha256: createHash("sha256").update(sql).digest("hex"), breaking: /^-- runners: breaking$/m.test(sql), ...(check ? { check } : {}) });
/** The later release's additive migration, one past this build's last. */
const later = (version = KNOWN + 1) => migration(version, "later_additive", `-- A later release's additive step.\nALTER TABLE runs ADD COLUMN IF NOT EXISTS later_note_${version} TEXT COLLATE "C";\n`);

/** A scratch schema dropped at the test's end, with a test client that is in no schema. */
async function schemaFor(t) {
  const schema = await freshSchema();
  const sql = await client();
  t.after(async () => {
    await sql.end();
    await dropSchema(schema);
  });
  return { schema, sql };
}

/** Everything a migration or a server's setup could change: the ledger (its rows and columns) and the schema's catalog. */
async function snapshot(sql, schema) {
  const there = (await sql.query("SELECT pg_catalog.to_regclass($1 || '.schema_migrations') IS NOT NULL AS ledger", [schema])).rows[0].ledger;
  return {
    schema: (await sql.query("SELECT nspname FROM pg_namespace WHERE nspname = $1", [schema])).rows,
    ledger: there ? (await sql.query(`SELECT * FROM ${schema}.schema_migrations ORDER BY version`)).rows : null,
    catalog: (await sql.query("SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = $1 ORDER BY 1, 2", [schema])).rows,
    constraints: (await sql.query("SELECT c.conname, c.convalidated FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = $1 ORDER BY 1", [schema])).rows,
  };
}

/** A client that records every statement it is sent. */
const tracked = (sql) => {
  const queries = [];
  return { queries, query: (text, params) => (queries.push(text), sql.query(text, params)) };
};

/** migrateMain's exit code and what it printed, with `schema` as AGENTRUN_STORE_SCHEMA. */
async function main(t, schema, argv, env = {}) {
  const out = [];
  const err = [];
  const { log, error } = console;
  console.log = (line) => out.push(String(line));
  console.error = (line) => err.push(String(line));
  try {
    const code = await migrateMain(argv, "/nonexistent-data-dir", "usage", { ...process.env, AGENTRUN_STORE_SCHEMA: schema, ...env }, PG_URL);
    return { code, out: out.join("\n"), err: err.join("\n") };
  } finally {
    console.log = log;
    console.error = error;
  }
}

test("AGENTRUN_MIGRATE is auto when unset or empty, auto or off as given, and any other value is refused naming it", () => {
  assert.equal(migrateMode({}), "auto");
  assert.equal(migrateMode({ AGENTRUN_MIGRATE: " " }), "auto");
  assert.equal(migrateMode({ AGENTRUN_MIGRATE: "auto" }), "auto");
  assert.equal(migrateMode({ AGENTRUN_MIGRATE: "off" }), "off");
  for (const value of ["OFF", "false", "0", "no", "manual"]) {
    assert.throws(() => migrateMode({ AGENTRUN_MIGRATE: value }), (error) => error instanceof TypeError && error.message.includes(JSON.stringify(value)) && error.message.includes("AGENTRUN_MIGRATE is auto"));
  }
});

test("migrate rejects an invalid schema before connecting to Postgres", async (t) => {
  const stderr = t.mock.method(console, "error", () => {});
  for (const argv of [[], ["--plan"], ["--json"], ["--plan", "--json"]]) {
    const code = await migrateMain(argv, "/nonexistent-data-dir", "usage", { AGENTRUN_STORE_SCHEMA: "bad-name" }, "postgres://127.0.0.1:1/example");
    assert.equal(code, 2);
    assert.match(stderr.mock.calls.at(-1).arguments[0], /AGENTRUN_STORE_SCHEMA/);
  }
});

test("on the SQLite store, a server refuses AGENTRUN_MIGRATE=off and any unknown value, and migrate has no step to run (exit 2)", async () => {
  // url "": no Postgres named, so the SQLite store in the data directory. Each is refused before anything is opened.
  await assert.rejects(openStore({ dataDir: "/nonexistent-data-dir", url: "", env: { AGENTRUN_MIGRATE: "off" } }), /AGENTRUN_MIGRATE=off applies to a Postgres store \(AGENTRUN_STORE_URL\) alone: the SQLite store in .* has no separate migrate step/);
  await assert.rejects(openStore({ dataDir: "/nonexistent-data-dir", url: "", env: { AGENTRUN_MIGRATE: "manual" } }), /AGENTRUN_MIGRATE is auto/);
  const { log, error } = console;
  const err = [];
  console.error = (line) => err.push(line);
  console.log = () => undefined;
  try {
    assert.equal(await migrateMain(["--plan"], "/nonexistent-data-dir", "usage", {}, ""), 2);
    assert.equal(await migrateMain([], "/nonexistent-data-dir", "usage", {}, ""), 2);
    assert.equal(await migrateMain(["--bogus"], "/nonexistent-data-dir", "usage", {}, ""), 2);
  } finally {
    console.log = log;
    console.error = error;
  }
  assert.match(err[0], /the store is SQLite \(no AGENTRUN_STORE_URL\), which has no migrate step/);
});

test("store-schema on SQLite says the server refuses AGENTRUN_MIGRATE=off, as its start does, and fails the read on an unknown value", async (t) => {
  const dataDir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-migrate-off-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  assert.equal((await readStoreSchema(dataDir, {}, "")).server, "sets up");
  assert.equal((await readStoreSchema(dataDir, { AGENTRUN_MIGRATE: "off" }, "")).server, "refuses");
  await assert.rejects(readStoreSchema(dataDir, { AGENTRUN_MIGRATE: "manual" }, ""), /AGENTRUN_MIGRATE is auto/);
});

test("migrate's read of the ledger before it applies is bounded by the migration lock limit: a ledger held by another transaction fails the command, never holds it", ONLY, async (t) => {
  const { schema, sql } = await schemaFor(t);
  await migrate(sql, schema, at, SHIPPED.slice(0, -1));
  const holder = await client();
  t.after(() => holder.end());
  await holder.query(`BEGIN; LOCK TABLE ${schema}.schema_migrations IN ACCESS EXCLUSIVE MODE`);
  try {
    const started = Date.now();
    const held = await main(t, schema, [], { AGENTRUN_STORE_MIGRATION_LOCK_MS: "200", AGENTRUN_STORE_MIGRATION_ATTEMPTS: "1" });
    assert.equal(held.code, 1, held.out);
    assert.match(held.err, /lock timeout/);
    assert.ok(Date.now() - started < 10_000, "refused at its lock limit");
  } finally {
    await holder.query("ROLLBACK");
  }
  assert.equal((await sql.query(`SELECT max(version) AS v FROM ${schema}.schema_migrations`)).rows[0].v, KNOWN - 1, "nothing applied");
});

test("with AGENTRUN_MIGRATE=off, a server on a schema behind its build refuses to start, naming the pending files and agentrun-serve migrate, and schema_migrations is unchanged", ONLY, async (t) => {
  const { schema, sql } = await schemaFor(t);
  await migrate(sql, schema, at, SHIPPED.slice(0, -2));
  // An earlier server's ledger, before the runner floor's column: off adds no column either.
  await sql.query(`ALTER TABLE ${schema}.schema_migrations DROP COLUMN runners_breaking`);
  const before = await snapshot(sql, schema);
  const env = { AGENTRUN_MIGRATE: "off" };
  await assert.rejects(openPostgresStore({ url: PG_URL, schema, env }), (error) => {
    assert.ok(error instanceof StoreAwaitsMigration, String(error));
    assert.equal(error.found, KNOWN - 2);
    assert.deepEqual(error.pending, SHIPPED.slice(-2).map(fileOf));
    assert.equal(error.message, `the Postgres schema ${schema} is at migration ${KNOWN - 2}, and this build knows ${KNOWN}. AGENTRUN_MIGRATE=off, so this server applies no migration: pending are 2 files, ${SHIPPED.slice(-2).map(fileOf).join(", ")}. Apply them with this build's agentrun-serve migrate, given the server's AGENTRUN_STORE_URL and AGENTRUN_STORE_SCHEMA (agentrun-serve migrate --plan lists them and runs their checks first, writing nothing), then start the server again.`);
    return true;
  });
  assert.deepEqual(await snapshot(sql, schema), before, "nothing written: no ledger row, no column, no table");
  // Through openStore, as the server opens it, too.
  await assert.rejects(openStore({ dataDir: "/nonexistent-data-dir", url: PG_URL, env: { ...env, AGENTRUN_STORE_SCHEMA: schema } }), StoreAwaitsMigration);
  assert.deepEqual(await snapshot(sql, schema), before);
  // migrate applies them; the server with off then opens the schema, and writes no ledger row of its own.
  const applied = await main(t, schema, []);
  assert.equal(applied.code, 0, applied.err);
  assert.equal(applied.out, `the Postgres schema ${schema} is at migration ${KNOWN}: applied ${SHIPPED.slice(-2).map(fileOf).join(", ")}.`);
  const ledger = (await sql.query(`SELECT * FROM ${schema}.schema_migrations ORDER BY version`)).rows;
  const server = await openPostgresStore({ url: PG_URL, schema, env });
  await server.agents.create({ id: "agent-1", name: "Agent one" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  await server.close();
  assert.deepEqual((await sql.query(`SELECT * FROM ${schema}.schema_migrations ORDER BY version`)).rows, ledger);
});

test("with AGENTRUN_MIGRATE=off, a server on an empty database refuses, naming every file, and makes no schema", ONLY, async (t) => {
  const { schema, sql } = await schemaFor(t);
  await assert.rejects(openPostgresStore({ url: PG_URL, schema, env: { AGENTRUN_MIGRATE: "off" } }), (error) => error instanceof StoreAwaitsMigration && error.found === null
    && error.message.startsWith(`the Postgres schema ${schema} is not set up yet, and this build knows ${KNOWN}.`)
    && error.message.includes(`pending are ${KNOWN} files, ${SHIPPED.map(fileOf).join(", ")}.`));
  assert.deepEqual((await sql.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [schema])).rows, [], "no schema made");
});

test("a server and a runner that know migrations 1..k open and serve a schema a later release took to k+1, saying which version they do not know; the ledger is left as it was", ONLY, async (t) => {
  const { schema, sql } = await schemaFor(t);
  const setup = await openPostgresStore({ url: PG_URL, schema });
  await setup.agents.create({ id: "agent-1", name: "Agent one" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  await setup.close();
  await migrate(sql, schema, at, [...SHIPPED, later()]);
  const ledger = (await sql.query(`SELECT * FROM ${schema}.schema_migrations ORDER BY version`)).rows;
  for (const env of [{}, { AGENTRUN_MIGRATE: "off" }]) {
    const said = [];
    const server = await openPostgresStore({ url: PG_URL, schema, env, warn: (words) => said.push(words) });
    try {
      assert.ok(said.includes(`the Postgres schema ${schema} is at migration ${KNOWN + 1}, ahead of this build's ${KNOWN}: a later release applied ${fileOf(later())}, which this build does not know. This server runs on them: every migration from 0045 on works with the release before it.`), said.join(" | "));
      const runnerSaid = [];
      const runner = await openPostgresStore({ url: PG_URL, schema, role: "runner", warn: (words) => runnerSaid.push(words) });
      try {
        assert.ok(runnerSaid.some((words) => words.startsWith(`the Postgres schema ${schema} is at migration ${KNOWN + 1}, ahead of this build's ${KNOWN}: a later release applied ${fileOf(later())}, which this build does not know. Its runner floor is `)), runnerSaid.join(" | "));
        const id = `run-${env.AGENTRUN_MIGRATE ?? "auto"}`;
        await server.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" });
        assert.equal((await runner.runs.get(id))?.state, "queued", "the runner reads what the server wrote");
        assert.equal((await server.agents.get("agent-1"))?.name, "Agent one");
      } finally {
        await runner.close();
      }
    } finally {
      await server.close();
    }
    assert.deepEqual((await sql.query(`SELECT * FROM ${schema}.schema_migrations ORDER BY version`)).rows, ledger, "no migration applied, none recorded");
  }
  // migrate of this build has nothing to apply there either, and says so.
  const again = await main(t, schema, []);
  assert.equal(again.code, 0, again.err);
  assert.equal(again.out, `the Postgres schema ${schema} is at migration ${KNOWN + 1}; this build knows ${KNOWN}. Nothing to apply.`);
  assert.match(again.err, /a later release applied/);
});

test("a server and a runner refuse a schema whose file k is not this build's text, ahead of the build or at it: AppliedMigrationChanged, nothing written", ONLY, async (t) => {
  const { schema, sql } = await schemaFor(t);
  await migrate(sql, schema, at, [...SHIPPED, later()]);
  await sql.query(`UPDATE ${schema}.schema_migrations SET sha256 = $1 WHERE version = $2`, ["e".repeat(64), KNOWN]);
  const before = await snapshot(sql, schema);
  const changed = (error) => error instanceof AppliedMigrationChanged && error.message.includes(`applied ${fileOf(SHIPPED.at(-1))} (sha256 ${"e".repeat(12)}) where this build has ${fileOf(SHIPPED.at(-1))}`);
  await assert.rejects(openPostgresStore({ url: PG_URL, schema }), changed, "the server");
  await assert.rejects(openPostgresStore({ url: PG_URL, schema, env: { AGENTRUN_MIGRATE: "off" } }), changed, "the server with migrate off");
  await assert.rejects(openPostgresStore({ url: PG_URL, schema, role: "runner" }), changed, "the runner");
  const plan = await main(t, schema, ["--plan"]);
  assert.equal(plan.code, 1);
  assert.match(plan.err, /an applied migration is never edited/);
  const apply = await main(t, schema, []);
  assert.equal(apply.code, 1);
  assert.match(apply.err, /an applied migration is never edited/);
  assert.deepEqual(await snapshot(sql, schema), before);
  // At the build's own version: the later file gone, file k still changed.
  await sql.query(`DELETE FROM ${schema}.schema_migrations WHERE version > $1`, [KNOWN]);
  await assert.rejects(openPostgresStore({ url: PG_URL, schema }), changed);
  await assert.rejects(openPostgresStore({ url: PG_URL, schema, role: "runner" }), changed);
});

test("after 0044 neither a supplied breaking flag nor a header can raise the floor, even when they disagree", ONLY, async (t) => {
  const { schema, sql } = await schemaFor(t);
  await migrate(sql, schema, at, SHIPPED);
  for (const breaking of [false, true]) {
    const header = breaking ? "" : "-- runners: breaking\n";
    const candidate = { ...migration(KNOWN + 1, "conflict", header + "SELECT 1"), breaking };
    const files = [...SHIPPED, candidate];
    const plan = await planMigrations(sql, schema, files);
    assert.match(plan.refusals[0]?.refusal ?? "", /RUNNERS_MARKER/);
    await assert.rejects(migrate(sql, schema, at, files), /RUNNERS_MARKER/);
  }
  assert.equal((await sql.query(`SELECT max(version) AS v FROM ${schema}.schema_migrations`)).rows[0].v, KNOWN);
});

test("a server refuses a schema a later release took past its runner floor (a breaking migration), as a runner does", ONLY, async (t) => {
  const { schema, sql } = await schemaFor(t);
  await migrate(sql, schema, at, [...SHIPPED, later()]);
  // This build refuses new breaking migrations. Give it a ledger where another build already raised the floor.
  await sql.query(`UPDATE ${schema}.schema_migrations SET runners_breaking = true WHERE version = $1`, [KNOWN + 1]);
  for (const env of [{}, { AGENTRUN_MIGRATE: "off" }]) {
    const said = [];
    await assert.rejects(openPostgresStore({ url: PG_URL, schema, env, warn: (words) => said.push(words) }), (error) => error instanceof SchemaVersionUnknown && error.found === KNOWN + 1 && error.known === KNOWN);
    assert.ok(!said.some((words) => words.includes("runs on them")), said.join(" | "));
  }
});

// The digest a release tool can compute from the numbered files alone, in version order.
const digest = (files) => createHash("sha256").update(JSON.stringify(files.map(({ version, name, sql }) =>
  [version, name, createHash("sha256").update(sql).digest("hex")]))).digest("hex");
const planned = (files) => files.map((m) => ({ file: fileOf(m), sha256: m.sha256, sql: m.sql }));

test("the CLI's JSON plan on an empty store reaches a pipe whole, including every pending SQL file", ONLY, async (t) => {
  const { schema, sql } = await schemaFor(t);
  const before = await snapshot(sql, schema);
  const { status, stdout, stderr } = spawnSync(process.execPath, [fileURLToPath(new URL("../dist/cli.js", import.meta.url)), "migrate", "--plan", "--json"], {
    env: { PATH: process.env.PATH, AGENTRUN_STORE_URL: PG_URL, AGENTRUN_STORE_SCHEMA: schema },
    encoding: "utf8", timeout: 30_000, maxBuffer: 8 * 1024 * 1024,
  });
  assert.equal(status, 0, stderr);
  assert.deepEqual(JSON.parse(stdout), {
    formatVersion: 1, version: null, runnerFloor: null, build: KNOWN, supportsNewerSchema: true,
    ledgerSha256: "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945", buildSha256: digest(SHIPPED),
    pending: SHIPPED.map(fileOf), sql: planned(SHIPPED), unknown: [], beforeCompatible: [], validationPending: [],
    skipped: SHIPPED.filter((m) => m.check).map((m) => fileOf(m).replace(/\.sql$/, ".check.sql")), refusals: [], unchecked: [],
  });
  assert.deepEqual(await snapshot(sql, schema), before);
});

test("the JSON plan hashes even unknown ledger entries, checks the known prefix and refuses gaps", ONLY, async (t) => {
  const { schema, sql } = await schemaFor(t);
  const files = [...SHIPPED, later()];
  await migrate(sql, schema, at, files);
  const read = () => main(t, schema, ["--plan", "--json"]);
  const ahead = await read();
  assert.equal(ahead.code, 0, ahead.err);
  const plan = JSON.parse(ahead.out);
  assert.equal(plan.version, KNOWN + 1);
  assert.equal(plan.build, KNOWN);
  assert.equal(plan.runnerFloor, 43);
  assert.equal(plan.ledgerSha256, digest(files));
  assert.equal(plan.buildSha256, digest(SHIPPED));
  assert.deepEqual(plan.unknown, [KNOWN + 1]);
  assert.deepEqual(plan.pending, []);
  assert.deepEqual(plan.sql, []);
  assert.ok(!ahead.out.includes("later_additive"));
  await sql.query(`UPDATE ${schema}.schema_migrations SET sha256 = repeat('0',64) WHERE version = 1`);
  const changed = await read();
  assert.equal(changed.code, 1);
  assert.equal(changed.out, "");
  await sql.query(`UPDATE ${schema}.schema_migrations SET sha256 = $1 WHERE version = 1`, [SHIPPED[0].sha256]);
  await sql.query(`DELETE FROM ${schema}.schema_migrations WHERE version = $1`, [KNOWN]);
  const before = await snapshot(sql, schema);
  for (const args of [["--plan"], ["--plan", "--json"], ["--json"]]) {
    const broken = await main(t, schema, args);
    assert.equal(broken.code, 1, broken.out);
    assert.equal(broken.out, "");
  }
  assert.deepEqual(await snapshot(sql, schema), before);
});

test("0046 plans on 0019 before runner_relays becomes runners", ONLY, async (t) => {
  const { schema, sql } = await schemaFor(t);
  await migrate(sql, schema, at, SHIPPED.slice(0, 19));
  const before = await snapshot(sql, schema);
  const plan = await planMigrations(sql, schema, SHIPPED.slice(0, 46));
  assert.deepEqual(plan.unchecked, []);
  assert.equal(plan.sql.at(-1).file, "0046_runner_relay_pair.sql");
  assert.deepEqual(await snapshot(sql, schema), before);
});

test("0046 refuses incomplete runner relays before applying and validates existing pairs after commit", ONLY, async (t) => {
  const { schema, sql } = await schemaFor(t);
  await migrate(sql, schema, at, SHIPPED.slice(0, 45));
  const runners = `${schema}.runners`;
  await sql.query(`INSERT INTO ${runners} (runner, incarnation, host, port, seen_at) VALUES
    ('local', 'a', NULL, NULL, 1), ('relay', 'b', 'localhost', 1234, 1)`);
  for (const partial of ["host = NULL", "port = NULL"]) {
    await sql.query(`UPDATE ${runners} SET ${partial} WHERE runner = 'relay'`);
    const before = await snapshot(sql, schema);
    const plan = await main(t, schema, ["--plan", "--json"]);
    assert.equal(plan.code, 1, plan.err);
    assert.deepEqual(JSON.parse(plan.out).refusals, ["0046_runner_relay_pair.sql"]);
    const apply = await main(t, schema, []);
    assert.equal(apply.code, 1);
    assert.match(apply.err, /host and port/);
    assert.deepEqual(await snapshot(sql, schema), before);
    await sql.query(`UPDATE ${runners} SET host = 'localhost', port = 1234 WHERE runner = 'relay'`);
  }

  const through46 = SHIPPED.slice(0, 46);
  await migrate(sql, schema, at, through46);
  const validated = async () => (await sql.query(`SELECT convalidated FROM pg_constraint
    WHERE conrelid = '${runners}'::regclass AND conname = 'runners_relay_pair'`)).rows[0].convalidated;
  assert.equal(await validated(), false);
  for (const partial of ["host = NULL", "port = NULL"]) {
    await assert.rejects(sql.query(`UPDATE ${runners} SET ${partial} WHERE runner = 'relay'`),
      { code: "23514", constraint: "runners_relay_pair" });
  }
  await sql.query(`UPDATE ${runners} SET host = 'localhost', port = 1234 WHERE runner = 'local'`);
  await sql.query(`UPDATE ${runners} SET host = NULL, port = NULL WHERE runner = 'relay'`);
  assert.deepEqual(await validateChecks(sql, schema), []);
  assert.equal(await validated(), true);

  await sql.query(`DELETE FROM ${schema}.schema_migrations WHERE version = 46`);
  await migrate(sql, schema, at, through46);
  assert.equal(await validated(), true);
});

test("JSON plan names a refusing file without the preflight's row values, and omits SQL on refusal", ONLY, async (t) => {
  const { schema, sql } = await schemaFor(t);
  await migrate(sql, schema, at, SHIPPED.slice(0, 42));
  await sql.query(`INSERT INTO ${schema}.pi_documents (run_id,id,kind,family,key_value,scope_kind,owner_id,created_at,record)
    VALUES ('private-document',1,'"agentrun.effects"',1,$1,'session',1,1,'{}')`, ['"key\\u0001"']);
  const before = await snapshot(sql, schema);
  const human = await main(t, schema, ["--plan"]);
  assert.equal(human.code, 1);
  assert.match(human.out, /private-document/);
  for (const args of [["--plan", "--json"], ["--json"]]) {
    const found = await main(t, schema, args);
    assert.equal(found.code, 1);
    assert.doesNotMatch(found.out + found.err, /private-document/);
    if (args.includes("--plan")) {
      const plan = JSON.parse(found.out);
      assert.deepEqual(plan.refusals, ["0043_effect_key_separator.sql"]);
      assert.deepEqual(plan.sql, []);
    }
  }
  assert.deepEqual(await snapshot(sql, schema), before);
});

test("migrate --json reports incomplete validation after commit and retries with zero pending files even with off", ONLY, async (t) => {
  const { schema, sql } = await schemaFor(t);
  // Through 0047, whose column on run_attempts waits on the lock this test holds there (ACCESS EXCLUSIVE, as any ADD
  // COLUMN takes): the files applied under the lock are the ones after it.
  const before47 = SHIPPED.findIndex((m) => m.version > 47);
  const upTo = before47 === -1 ? SHIPPED.length : before47;
  await migrate(sql, schema, at, SHIPPED.slice(0, upTo));
  const pending = ["run_attempts_died_check", "run_attempts_fault_check"].map((name) => ({ table: "run_attempts", name }));
  const env = { AGENTRUN_MIGRATE: "off", AGENTRUN_STORE_MIGRATION_LOCK_MS: "150" };
  const apply = () => main(t, schema, ["--json"], env);
  const holder = await client();
  t.after(() => holder.end());
  await holder.query(`BEGIN; LOCK TABLE ${schema}.run_attempts IN SHARE UPDATE EXCLUSIVE MODE`);
  try {
    for (const applied of [SHIPPED.slice(upTo).map(fileOf), []]) {
      const result = await apply();
      assert.equal(result.code, 3, result.err);
      assert.deepEqual(JSON.parse(result.out), { formatVersion: 1, version: KNOWN, build: KNOWN, applied, validationPending: pending });
    }
    const old = await main(t, schema, [], env);
    assert.equal(old.code, 0);
    assert.match(old.err, /stays NOT VALID/);
  } finally {
    await holder.query("ROLLBACK");
  }
  const before = await snapshot(sql, schema);
  const retry = await main(t, schema, ["--plan", "--json"], env);
  assert.equal(retry.code, 0);
  const plan = JSON.parse(retry.out);
  assert.deepEqual(plan.pending, []);
  assert.equal(plan.ledgerSha256, plan.buildSha256);
  assert.deepEqual(plan.validationPending, pending);
  assert.match((await main(t, schema, ["--plan"])).out, /Awaiting validation: run_attempts.run_attempts_died_check/);
  assert.deepEqual(await snapshot(sql, schema), before, "planning never validates");
  const done = await apply();
  assert.equal(done.code, 0, done.err);
  assert.deepEqual(JSON.parse(done.out), { formatVersion: 1, version: KNOWN, build: KNOWN, applied: [], validationPending: [] });
  assert.deepEqual((await snapshot(sql, schema)).ledger, before.ledger);
  assert.deepEqual(JSON.parse((await main(t, schema, ["--plan", "--json"])).out).validationPending, []);
});

test("migrate --plan writes nothing: one READ ONLY transaction, no schema, ledger or column made, a writing check refused by Postgres", ONLY, async (t) => {
  const { schema, sql } = await schemaFor(t);
  const extra = [
    migration(KNOWN + 1, "refused_here", "CREATE TABLE plan_refused (id integer);", "SELECT 'run-1 holds a row this cannot take: end it first' AS refusal UNION ALL SELECT 'and a second reason' AS refusal"),
    migration(KNOWN + 2, "writes_in_check", "CREATE TABLE plan_written (id integer);", `INSERT INTO ${schema}.schema_migrations (version, name, sha256, applied_at) VALUES (999, 'x', 'x', 0) RETURNING 'never' AS refusal`),
    migration(KNOWN + 3, "reads_later_table", "CREATE TABLE plan_later (id integer);", "SELECT 'unseen' AS refusal FROM plan_refused"),
  ];
  const build = [...SHIPPED, ...extra];

  // No schema yet: every file pending, no check run (no rows to read), and nothing made.
  const empty = tracked(sql);
  const fresh = await planMigrations(empty, schema, build);
  const checks = build.filter((m) => m.check !== undefined).map((m) => fileOf(m).replace(/\.sql$/, ".check.sql"));
  assert.ok(checks.length >= 5, "the shipped checks and the three here");
  assert.deepEqual(fresh, {
    version: null, runnerFloor: null, build: KNOWN + 3, ledgerSha256: digest([]), buildSha256: digest(build),
    pending: build.map(fileOf), sql: planned(build), unknown: [], refusals: [], unchecked: [], skipped: checks,
    beforeCompatible: [], validationPending: [],
  });
  assert.ok(planLines(schema, fresh).includes(`Checks not run, the store not set up yet (no table has a row to refuse): ${checks.join(", ")}.`), "the plan says which checks it did not run");
  assert.equal(empty.queries[0], "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
  assert.equal(empty.queries.at(-1), "ROLLBACK");
  assert.ok(!empty.queries.some((text) => /CREATE|ALTER|INSERT|UPDATE|DELETE|pg_advisory/.test(text)), empty.queries.join("\n"));
  assert.deepEqual((await sql.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [schema])).rows, [], "no schema made");

  // A schema this build's server left, on a ledger before the floor's column: three pending, each check run.
  await migrate(sql, schema, at, SHIPPED);
  await validateChecks(sql, schema);
  await sql.query(`ALTER TABLE ${schema}.schema_migrations DROP COLUMN runners_breaking`);
  const before = await snapshot(sql, schema);
  const seen = tracked(sql);
  const plan = await planMigrations(seen, schema, build);
  assert.equal(plan.runnerFloor, KNOWN);
  assert.deepEqual(plan.pending, extra.map(fileOf));
  assert.deepEqual(plan.refusals, [
    { file: fileOf(extra[0]), refusal: "run-1 holds a row this cannot take: end it first" },
    { file: fileOf(extra[0]), refusal: "and a second reason" },
  ]);
  assert.equal(plan.unchecked.length, 2);
  assert.equal(plan.unchecked[0].file, `${String(KNOWN + 2).padStart(4, "0")}_writes_in_check.check.sql`);
  assert.match(plan.unchecked[0].why, /read-only transaction/, "Postgres refused the check's write");
  assert.match(plan.unchecked[1].why, /plan_refused/, "a check that reads what an earlier pending file makes is not run");
  assert.equal(seen.queries[0], "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
  assert.equal(seen.queries.at(-1), "ROLLBACK");
  assert.deepEqual(await snapshot(sql, schema), before, "nothing written: no row, no column, no table");
  assert.deepEqual(planLines(schema, plan), [
    `the Postgres schema ${schema} is at migration ${KNOWN}; this build knows ${KNOWN + 3}.`,
    "Pending (3):",
    ...extra.map((m) => `  ${fileOf(m)}`),
    `Not checked: ${String(KNOWN + 2).padStart(4, "0")}_writes_in_check.check.sql: ${plan.unchecked[0].why}. migrate runs it after the files before it, and refuses then, applying nothing.`,
    `Not checked: ${String(KNOWN + 3).padStart(4, "0")}_reads_later_table.check.sql: ${plan.unchecked[1].why}. migrate runs it after the files before it, and refuses then, applying nothing.`,
    `Refused: ${fileOf(extra[0])}: run-1 holds a row this cannot take: end it first`,
    `Refused: ${fileOf(extra[0])}: and a second reason`,
    "2 refusals: agentrun-serve migrate would apply nothing. 2 checks not run: this plan cannot say agentrun-serve migrate applies these.",
  ]);
  // The migration policy's refusal too, as migrate makes it, before anything is applied.
  const linted = await planMigrations(sql, schema, [...SHIPPED, migration(KNOWN + 1, "drops", "DROP TABLE runs CASCADE;")]);
  assert.deepEqual(linted.refusals.map(({ file }) => file), [`${String(KNOWN + 1).padStart(4, "0")}_drops.sql`]);
  assert.match(linted.refusals[0].refusal, /the migration policy refuses it: .*_drops\.sql statement 1 \[RUNNER_BREAKING\]/);
  assert.deepEqual(await snapshot(sql, schema), before);
});

test("agentrun-serve migrate --plan through its command: exit 0 with the pending files listed and the schema left as it was, then nothing pending once migrate applied them", ONLY, async (t) => {
  const { schema, sql } = await schemaFor(t);
  // Only migrations through 0044 require stopping the previous release. Check both sides of that boundary.
  for (const version of [43, 44]) {
    await migrate(sql, schema, at, SHIPPED.slice(0, version));
    await validateChecks(sql, schema);
    const before = await snapshot(sql, schema);
    const plan = await main(t, schema, ["--plan"]);
    assert.equal(plan.code, 0, plan.err);
    const pending = SHIPPED.slice(version).map(fileOf);
    assert.equal(plan.out, [
      `the Postgres schema ${schema} is at migration ${version}; this build knows ${KNOWN}.`,
      `Pending (${pending.length}):`,
      ...pending.map((file) => `  ${file}`),
      ...(version === 43 ? ["Written before migrations worked with the release before them: 0044_computer_owed.sql. Stop that release's servers and runners before agentrun-serve migrate applies them."] : []),
      ...SHIPPED.slice(version).map((m) => `SQL for ${fileOf(m)}:\n${m.sql}`),
      "No refusal: agentrun-serve migrate applies these.",
    ].join("\n"));
    const machine = JSON.parse((await main(t, schema, ["--plan", "--json"])).out);
    assert.deepEqual(machine.sql, planned(SHIPPED.slice(version)));
    assert.deepEqual(machine.beforeCompatible, version === 43 ? ["0044_computer_owed.sql"] : []);
    assert.deepEqual(await snapshot(sql, schema), before);
  }
  const applied = await main(t, schema, []);
  assert.equal(applied.code, 0, applied.err);
  const done = await main(t, schema, ["--plan"]);
  assert.equal(done.code, 0);
  assert.equal(done.out, `the Postgres schema ${schema} is at migration ${KNOWN}; this build knows ${KNOWN}.\nNothing to apply.`);
});

test("migrate --plan writes nothing even when a check commits: a COMMIT and a write in one check are refused together, and a check that is a COMMIT alone stops the plan before any other statement", ONLY, async (t) => {
  const { schema, sql } = await schemaFor(t);
  await migrate(sql, schema, at, SHIPPED);
  const before = await snapshot(sql, schema);
  const commitsThenWrites = migration(KNOWN + 1, "commits_then_writes", "CREATE TABLE plan_c1 (id integer);",
    `COMMIT; UPDATE ${schema}.schema_migrations SET name = 'tampered' WHERE version = 1; SELECT 'never' AS refusal`);
  const plan = await planMigrations(sql, schema, [...SHIPPED, commitsThenWrites]);
  assert.deepEqual(plan.unchecked.map(({ file }) => file), [`${String(KNOWN + 1).padStart(4, "0")}_commits_then_writes.check.sql`]);
  assert.match(plan.unchecked[0].why, /multiple commands/, "the extended protocol takes one statement");
  assert.deepEqual(await snapshot(sql, schema), before, "nothing written");

  const commitsAlone = migration(KNOWN + 1, "commits_alone", "CREATE TABLE plan_c2 (id integer);", "COMMIT");
  const writesAfter = migration(KNOWN + 2, "writes_after", "CREATE TABLE plan_c3 (id integer);", `UPDATE ${schema}.schema_migrations SET name = 'tampered' WHERE version = 1 RETURNING 'never' AS refusal`);
  await assert.rejects(planMigrations(sql, schema, [...SHIPPED, commitsAlone, writesAfter]), /savepoint|transaction block/i);
  assert.deepEqual(await snapshot(sql, schema), before, "the check after the COMMIT never ran");
});

test("agentrun-serve migrate --plan exits 1 when a check could not run: the plan passes only when every check ran", ONLY, async (t) => {
  const { schema, sql } = await schemaFor(t);
  // 0043's check on a store at 0042, the table it reads held by another transaction past the lock limit: it cannot run.
  const at43 = SHIPPED.findIndex((m) => m.version === 43);
  assert.ok(SHIPPED[at43].check?.includes("FROM pi_documents"), "0043's check reads pi_documents");
  await migrate(sql, schema, at, SHIPPED.slice(0, at43));
  const before = await snapshot(sql, schema);
  const holder = await client();
  t.after(() => holder.end());
  await holder.query(`BEGIN; LOCK TABLE ${schema}.pi_documents IN ACCESS EXCLUSIVE MODE`);
  try {
    const plan = await main(t, schema, ["--plan"], { AGENTRUN_STORE_MIGRATION_LOCK_MS: "200" });
    assert.equal(plan.code, 1, plan.out);
    assert.match(plan.out, /^Not checked: 0043_effect_key_separator\.check\.sql: .*lock timeout/m);
    const json = await main(t, schema, ["--plan", "--json"], { AGENTRUN_STORE_MIGRATION_LOCK_MS: "200" });
    assert.equal(json.code, 1);
    assert.deepEqual(JSON.parse(json.out).unchecked, ["0043_effect_key_separator.check.sql"]);
    assert.deepEqual(JSON.parse(json.out).sql, []);
    assert.match(plan.out, /1 check not run: this plan cannot say agentrun-serve migrate applies these\.$/);
  } finally {
    await holder.query("ROLLBACK");
  }
  assert.deepEqual(await snapshot(sql, schema), before);
});

test("two migrate commands at once on a schema behind: the one that applies says so, the one that waited says nothing was left to apply, and the ledger has each version once", ONLY, async (t) => {
  const { schema, sql } = await schemaFor(t);
  await migrate(sql, schema, at, SHIPPED.slice(0, -2));
  const other = await client();
  t.after(() => other.end());
  const told = [[], []];
  await Promise.all([sql, other].map((c, i) => migrate(c, schema, at, SHIPPED, undefined, undefined, (files) => (told[i] = files.map(fileOf)))));
  assert.deepEqual(told.map((files) => files.length).sort(), [0, 2], JSON.stringify(told));
  assert.deepEqual(told.find((files) => files.length > 0), SHIPPED.slice(-2).map(fileOf));
  const versions = (await sql.query(`SELECT count(*)::int AS n, count(DISTINCT version)::int AS d FROM ${schema}.schema_migrations`)).rows[0];
  assert.deepEqual(versions, { n: KNOWN, d: KNOWN });
});

test("the command's answer wait is never past a Node timer's longest, which fires at once", () => {
  assert.equal(answerMs({ lock: 2_147_483_647, statement: 30_000, validation: 30_000 }), 2_147_483_647);
  assert.equal(answerMs({ lock: 5_000, statement: 30_000, validation: 30_000 }), 40_000);
});
