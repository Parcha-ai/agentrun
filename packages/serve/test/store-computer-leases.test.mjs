import assert from "node:assert/strict";
import { cp, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { migrate, migrationsIn, openPostgresStore, openSqliteStore, StoreAwaitsServer } from "../dist/store/index.js";
import { SCHEMA_VERSION } from "../dist/store/schema.js";
import { storeOn, T0 } from "./store-helpers.mjs";
import { catalogAt, loadSnapshot } from "./store-schema-snapshot-support.mjs";
import { client, dropSchema, freshSchema, onPostgres, PG_URL, postgresOnly, raw, sqliteOnly } from "./store-target.mjs";

const keeper = ["server", "run", "work", "machine-a", 1, "kept", T0, "{}"];
const insert = "INSERT INTO computer_leases (server_id, subject, owner_id, resource_id, revision, state, deadline_ms, record) VALUES (?, ?, ?, ?, ?, ?, ?, ?)";

test("a fresh store has computer leases and one selected keeper per run", async (t) => {
  const { file } = await storeOn(t);
  const table = (await catalogAt(file)).computer_leases;
  assert.ok(table, "computer_leases is missing");
  assert.deepEqual(table.primaryKey, ["server_id", "subject", "owner_id", "resource_id"]);
  assert.equal(table.indexes.computer_leases_keeper.unique, true);
  assert.deepEqual(table.foreignKeys, [], "purging a run cannot cascade into its cleanup");
  const db = await raw(file);
  try {
    assert.equal((await db.get("SELECT count(*) AS n FROM computer_leases")).n, 0);
    await db.run(insert, ...keeper);
    const duplicate = /UNIQUE|duplicate key/;
    await assert.rejects(db.run(insert, ...keeper), duplicate);
    for (const state of ["kept", "taking"]) {
      await assert.rejects(db.run(insert, "server", "run", "work", "machine-b", 2, state, T0, "{}"), duplicate);
    }
    await db.run(insert, "server", "run", "work", "machine-b", 2, "ending", T0, "{}");
    await db.run(insert, "other", "run", "work", "machine-b", 2, "kept", T0, "{}");
    await db.run(insert, "server", "agent", "work", "", 1, "held", null, "{}");
    for (const disk of ["a", "b"]) await db.run(insert, "server", "mount", "work", disk, 1, "owed", T0, "{}");
    const check = /CHECK|check constraint/;
    await assert.rejects(db.run(insert, "server", "other", "work", "c", 1, "owed", T0, "{}"), check);
    await assert.rejects(db.run(insert, "server", "agent", "work", "c", 1, "held", T0, "{}"), check);
    await assert.rejects(db.run(insert, "server", "mount", "work", "", 1, "owed", T0, "{}"), check);
    await assert.rejects(db.run(insert, "server", "mount", "work", "c", 0, "owed", T0, "{}"), check);
    await assert.rejects(db.run(insert, "server", "mount", "work", "c", 1, "owed", T0, "{"), /CHECK|invalid input syntax for type json/);
    assert.equal((await db.get("SELECT count(*) AS n FROM computer_leases")).n, 6);
  } finally {
    await db.close();
  }
});

const settings = [
  ["computer_kept:work", '{"epoch":2,"until":42}'],
  ["agent_computer:owner", '{"state":"detached"}'],
  ["agent_computer_hold:owner", '{"epoch":2}'],
  ["archil_revoke:work", '{"epoch":2,"disk":"a","until":42}'],
  ['archil_revoke_disk:["work","b"]', '{"run":"work","epoch":2,"disk":"b","until":42}'],
];

async function snapshot(file) {
  const db = await raw(file);
  try {
    return {
      meta: await db.get("SELECT * FROM store_meta"),
      ledger: onPostgres ? await db.all("SELECT * FROM schema_migrations ORDER BY version") : [],
      rows: await db.all("SELECT key, value, updated_at FROM settings ORDER BY key"),
    };
  } finally {
    await db.close();
  }
}

async function seed(file, rows) {
  const db = await raw(file);
  try {
    for (const { key, value, updated_at } of rows) {
      await db.run("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)", key, value, updated_at);
    }
  } finally {
    await db.close();
  }
}

async function expanded(file, before) {
  const table = (await catalogAt(file)).computer_leases;
  assert.ok(table, "server open must add the lease table");
  assert.deepEqual(table, (await loadSnapshot()).computer_leases);
  const db = await raw(file);
  try {
    assert.equal((await db.get("SELECT count(*) AS n FROM computer_leases")).n, 0);
  } finally {
    await db.close();
  }
  const after = await snapshot(file);
  assert.deepEqual(after.rows, before.rows);
  assert.deepEqual(after.ledger.slice(0, before.ledger.length), before.ledger);
  assert.equal(after.meta.schema_version, onPostgres ? migrationsIn().at(-1).version : SCHEMA_VERSION);
}

test("SQLite adds the lease table at server open without a version change or a runner write", sqliteOnly("SQLite server open"), async (t) => {
  const { store, file, dir } = await storeOn(t);
  await store.close();
  const db = await raw(file);
  try {
    await db.exec("DROP TABLE computer_leases");
  } finally {
    await db.close();
  }
  await seed(file, settings.map(([key, value]) => ({ key, value, updated_at: T0 })));
  const before = await snapshot(file);
  const backup = join(dir, "snapshot.sqlite");
  await cp(file, backup);
  for (const path of [file, backup]) {
    await (await openSqliteStore({ file: path, role: "runner" })).close();
    assert.equal((await catalogAt(path)).computer_leases, undefined);
    assert.deepEqual(await snapshot(path), before);
    for (let i = 0; i < 2; i += 1) {
      await (await openSqliteStore({ file: path })).close();
      await expanded(path, before);
    }
  }
});

// The PostgreSQL opener learns its version from the SQL files beside it. Give the unchanged compiled opener a
// private package with just the files shipped through 0044, leaving the running suite's migrations alone.
async function previousPostgres(t) {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const dir = await mkdtemp(join(tmpdir(), "previous-store-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const copy = join(dir, "serve");
  await cp(join(root, "dist"), join(copy, "dist"), {
    recursive: true,
    filter(path) {
      const version = /[/\\]migrations[/\\](\d{4})_/.exec(path);
      return !version || Number(version[1]) <= 44;
    },
  });
  await cp(join(root, "package.json"), join(copy, "package.json"));
  for (const name of ["node_modules", "launcher"]) await symlink(join(root, name), join(copy, name), "dir");
  await symlink(join(root, "../../node_modules"), join(dir, "node_modules"), "dir");
  return import(pathToFileURL(join(copy, "dist/store/index.js")));
}

test("PostgreSQL preserves the previous server and runner across expansion and restore", postgresOnly("lease upgrade"), async (t) => {
  const previous = await previousPostgres(t);
  assert.equal(previous.migrationsIn().at(-1).version, 44);
  const current = migrationsIn().at(-1).version;
  const options = (schema, role) => ({ url: PG_URL, schema, role, testClock: () => T0 });
  const prepare = async (rows) => {
    const schema = await freshSchema();
    t.after(() => dropSchema(schema));
    const sql = await client(schema);
    try {
      await migrate(sql, schema, T0, previous.migrationsIn());
    } finally {
      await sql.end();
    }
    const file = `pg:${schema}`;
    await (await previous.openPostgresStore(options(schema, "server"))).close();
    await seed(file, rows);
    assert.equal((await catalogAt(file)).computer_leases, undefined);
    return { schema, file };
  };
  const trial = await prepare(settings.map(([key, value]) => ({ key, value, updated_at: T0 })));
  const before = await snapshot(trial.file);
  assert.equal(before.meta.schema_version, 44);
  assert.equal(before.ledger.length, 44);

  async function rehearse({ file, schema }) {
    assert.deepEqual(await snapshot(file), before);
    await assert.rejects(openPostgresStore(options(schema, "runner")), StoreAwaitsServer);
    const open = async (opener, role, known) => {
      const store = await opener(options(schema, role));
      try {
        assert.deepEqual(await store.schemaState(), { version: current, runnerFloor: 43, known });
      } finally {
        await store.close();
      }
    };
    await open(openPostgresStore, "server", current);
    await expanded(file, before);
    const upgraded = await snapshot(file);
    assert.equal(upgraded.ledger[44].name, "computer_leases");
    assert.equal(upgraded.ledger[44].runners_breaking, false);
    for (let i = 0; i < 2; i += 1) {
      await open(previous.openPostgresStore, "server", 44);
      await open(previous.openPostgresStore, "runner", 44);
      await expanded(file, before);
    }
    await open(openPostgresStore, "server", current);
    await open(openPostgresStore, "runner", current);
    assert.deepEqual(await snapshot(file), upgraded);
  }
  await rehearse(trial);
  // Replay the frozen DDL at the original time and restore the fixture's only user rows into a separate schema.
  await rehearse(await prepare(before.rows));
});
