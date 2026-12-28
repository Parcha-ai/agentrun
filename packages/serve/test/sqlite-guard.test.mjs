// The guard (fixtures/sqlite-guard.mjs): a DatabaseSync that could write the store a server or runner owns throws, so a test's
// write there goes through raw() (store-target.mjs) off the thread the server commits from.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { startRunnerProcess } from "../dist/runner/main.js";
import { startRunner } from "../dist/runner/runner.js";
import { openSqliteStore } from "../dist/store/index.js";
import { GUARD_MESSAGE } from "./fixtures/sqlite-guard.mjs";
import { scratch, serve } from "./support.mjs";
import { raw } from "./store-target.mjs";

const refused = (error) => error.message.startsWith(GUARD_MESSAGE) && /raw\(\) \(store-target\.mjs\)/.test(error.message);

test("the guard is installed in this process: node:sqlite in a test is the guarded one (run the suite with pnpm test, or node --import=./test/fixtures/sqlite-guard-register.mjs --test)", () => {
  assert.equal(DatabaseSync.guarded, true);
});

test("a test's require of node:sqlite is the guarded one too, the same class its import is", () => {
  const required = createRequire(import.meta.url)("node:sqlite");
  assert.equal(required.DatabaseSync.guarded, true);
  assert.equal(required.DatabaseSync, DatabaseSync);
});

test("the package's test script and the Postgres runner load the guard in every test process", () => {
  const read = (file) => readFileSync(new URL(file, import.meta.url), "utf8");
  assert.match(JSON.parse(read("../package.json")).scripts.test, /^node --test (?:\S+ )*--import=\.\/test\/fixtures\/sqlite-guard-register\.mjs /);
  assert.match(read("../scripts/test-pg.mjs"), /const flags = \["--import=\.\/test\/fixtures\/sqlite-guard-register\.mjs", [^\n]+\nprocess\.exitCode = await runTests\(\{ root, files, flags, /);
});

test("the preload still guards SQLite in a test that needs no build", async (t) => {
  // Copy the fixtures alone so the child has no dist, even when the suite runs after a build.
  const cwd = await scratch(t);
  cpSync(new URL("./fixtures/", import.meta.url), join(cwd, "test", "fixtures"), { recursive: true });
  writeFileSync(join(cwd, "test", "probe.mjs"), `
    import assert from "node:assert/strict";
    import { DatabaseSync } from "node:sqlite";
    assert.equal(DatabaseSync.guarded, true);
  `);
  execFileSync(process.execPath, ["--import=./test/fixtures/sqlite-guard-register.mjs", "test/probe.mjs"], { cwd });
});

test("a DatabaseSync that is not readOnly on a live server's store throws, saying to use raw()", async (t) => {
  const { data } = await serve(t, { runner: false });
  const file = join(data, "store.sqlite");
  assert.throws(() => new DatabaseSync(file), refused);
  assert.throws(() => new DatabaseSync(file, { timeout: 10_000 }), refused);
  assert.throws(() => new DatabaseSync(file, { readOnly: false }), refused);
  assert.throws(() => new DatabaseSync(new URL(`file://${file}`)), refused);
});

function writeProbe(file) {
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE guard_probe (n INTEGER)");
  } finally {
    db.close();
  }
}

test("a fixture can write its own SQLite file when no store holds it", async (t) => {
  const file = join(await scratch(t), "store.sqlite");
  writeProbe(file);
  const db = new DatabaseSync(file);
  try {
    assert.equal(db.prepare("INSERT INTO guard_probe VALUES (1)").run().changes, 1);
  } finally {
    db.close();
  }
});

const createLoop = () => assert.fail("no run is queued");

test("startRunnerProcess guards its own store after the setup store closes", async (t) => {
  const dataDir = await scratch(t);
  const file = join(dataDir, "store.sqlite");
  await (await openSqliteStore({ dataDir })).close();
  const runner = await startRunnerProcess({ dataDir, createLoop, env: { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") } });
  try {
    assert.throws(() => writeProbe(file), refused);
  } finally {
    await runner.close();
  }
  writeProbe(file);
});

test("startRunner's store stays guarded after the server closes", async (t) => {
  const dataDir = await scratch(t);
  const file = join(dataDir, "store.sqlite");
  const server = await openSqliteStore({ dataDir });
  const store = await openSqliteStore({ dataDir, role: "runner" });
  const runner = startRunner({ store, name: "runner-a", createLoop });
  try {
    await server.close();
    assert.throws(() => writeProbe(file), refused);
  } finally {
    await runner.close();
    await store.close();
  }
  writeProbe(file);
});

test("openSqliteStore guards the named file until close and leaves other files writable", async (t) => {
  const dir = await scratch(t);
  const file = join(dir, "named.db");
  const store = await openSqliteStore({ file });
  try {
    writeProbe(join(dir, "other.sqlite"));
    assert.throws(() => writeProbe(file), refused);
  } finally {
    await store.close();
  }
  writeProbe(file);
});

test("a readOnly DatabaseSync on a live server's store opens", async (t) => {
  const { data } = await serve(t, { runner: false });
  const db = new DatabaseSync(join(data, "store.sqlite"), { readOnly: true });
  try {
    assert.ok(db.prepare("SELECT 1 AS one").get().one === 1);
  } finally {
    db.close();
  }
});

test("a server's store once it has closed opens for writing again, and a store no server owns always does", async (t) => {
  const server = await serve(t, { runner: false });
  const file = join(server.data, "store.sqlite");
  assert.throws(() => new DatabaseSync(file), refused);
  await server.stop();
  new DatabaseSync(file).close();
  new DatabaseSync(":memory:").close();
});

test("raw() writes a live server's store", async (t) => {
  const { data } = await serve(t, { runner: false });
  const db = await raw(join(data, "store.sqlite"), { timeout: 10_000 });
  try {
    await db.exec("CREATE TABLE guard_probe (n INTEGER)");
    assert.deepEqual(await db.run("INSERT INTO guard_probe VALUES (1)"), { changes: 1 });
    assert.deepEqual(await db.all("SELECT n FROM guard_probe"), [{ n: 1 }]);
  } finally {
    await db.close();
  }
});

test("the guarded class is the real one behind a trap: a test's patch of DatabaseSync.prototype reaches instances of the real class too", async () => {
  const { DatabaseSync: real } = await import("./fixtures/real-sqlite.mjs");
  assert.equal(DatabaseSync.prototype, real.prototype);
  const prepare = DatabaseSync.prototype.prepare;
  let seen = 0;
  DatabaseSync.prototype.prepare = function (sql) { seen += 1; return prepare.call(this, sql); };
  try {
    new real(":memory:").prepare("SELECT 1");
    assert.equal(seen, 1);
  } finally {
    DatabaseSync.prototype.prepare = prepare;
  }
});
