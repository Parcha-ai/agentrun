import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Connection, openSqliteStore, openStore } from "../dist/store/index.js";
import { prepareUpgradeSnapshot } from "../dist/store/sqlite/upgrade-snapshot.js";
import { RUN_ATTEMPTS_DIED, RUN_ATTEMPTS_FAULT, RUN_ATTEMPTS_VERSION, SCHEMA_VERSION, COMPUTER_OWED } from "../dist/store/schema.js";
import { sqliteOnly } from "./store-target.mjs";

const fixture = new URL("./store-fixtures/store-v0.1.0-beta.230.sql", import.meta.url);
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const sqlite = sqliteOnly("the SQLite upgrade");

function dataDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "upgrade-copy-'-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function oldStore(t, dump = fixture) {
  const dir = dataDir(t);
  const file = join(dir, "store.sqlite");
  const db = new DatabaseSync(file);
  try { db.exec(readFileSync(dump, "utf8")); }
  finally { db.close(); }
  return { dir, file, backup: join(dir, "backups", `pre-${version}.db`) };
}

function catalog(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY type, name").all(); }
  finally { db.close(); }
}

const markerFile = (file) => `${file}.upgrade.json`;
const marker = (file) => JSON.parse(readFileSync(markerFile(file), "utf8"));
const identity = (file) => {
  const { ino, mtimeNs } = statSync(file, { bigint: true });
  return { ino, mtimeNs };
};

async function killAt(t, dir, at) {
  const script = fileURLToPath(new URL("./store-fixtures/interrupt-upgrade.mjs", import.meta.url));
  const child = fork(script, [dir, at], { execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  const exited = once(child, "exit");
  assert.equal(await Promise.race([once(child, "message").then(([message]) => message), exited.then((exit) => `exit ${exit.join(" ")}`)]), at);
  assert.equal(child.kill("SIGKILL"), true);
  assert.deepEqual(await exited, [null, "SIGKILL"]);
}

test("a server opening a released SQLite store leaves a pre-upgrade copy", sqlite, async (t) => {
  const { dir, backup } = oldStore(t);
  await (await openSqliteStore({ dataDir: dir })).close();
  assert.ok(existsSync(backup), "the server publishes the beta.230 store before upgrading it");
});

test("a refused SQLite upgrade leaves the release intact while a writer holds the lock", sqlite, async (t) => {
  const { dir, file } = oldStore(t);
  const holder = new DatabaseSync(file);
  t.after(() => holder.close());
  const read = () => ({
    catalog: catalog(file),
    version: holder.prepare("SELECT schema_version FROM store_meta").get(),
    runs: holder.prepare("SELECT * FROM runs ORDER BY id").all(),
  });
  const before = read();
  holder.exec("BEGIN IMMEDIATE");
  try {
    await assert.rejects(openSqliteStore({ dataDir: dir, busyTimeoutMs: 50 }), /lock|busy/i);
    assert.deepEqual(read(), before);
  } finally {
    holder.exec("ROLLBACK");
  }
  const opened = await openSqliteStore({ dataDir: dir });
  try {
    assert.ok((await opened.schemaState()).version > before.version.schema_version);
  } finally {
    await opened.close();
  }
});

test("the copy survives a kill after fetch_group, restores the golden answers, and is reused on retry", { ...sqlite, timeout: 90_000 }, async (t) => {
  const { dir, file, backup } = oldStore(t);
  const before = catalog(file);
  await killAt(t, dir, "fetch_group");
  assert.match(catalog(file).find(({ name }) => name === "runs").sql, /\bfetch_group\b/);
  assert.ok(existsSync(backup), "the pre-upgrade copy was published before the fetch_group commit");
  assert.deepEqual(catalog(backup), before, "the copy holds the old catalog");
  assert.equal(marker(file).pending?.version, version);
  const saved = identity(backup);

  const output = dataDir(t);
  const recorder = fileURLToPath(new URL("./store-fixtures/generate-release-answers.mjs", import.meta.url));
  await promisify(execFile)(process.execPath, [recorder, output, "0.1.0-beta.230", backup], { timeout: 75_000 });
  const golden = readFileSync(new URL("./store-fixtures/answers-v0.1.0-beta.230.json", import.meta.url));
  assert.ok(readFileSync(join(output, "answers-v0.1.0-beta.230.json")).equals(golden), "restoring the copy gives the released API answers byte for byte");

  await (await openSqliteStore({ dataDir: dir })).close();
  assert.deepEqual(identity(backup), saved, "retry reuses the published copy");
  assert.deepEqual(marker(file), { complete: version, inode: String(identity(file).ino) });
});

test("the marker is pending at backfill and another release preserves its copy until retention runs", { ...sqlite, timeout: 20_000 }, async (t) => {
  const { dir, file, backup } = oldStore(t);
  await killAt(t, dir, "ledger");
  assert.equal(marker(file).pending?.version, version, "the marker cannot complete before backfills");
  const saved = identity(backup);
  const backups = join(dir, "backups");
  const copies = () => readdirSync(backups).filter((name) => name.endsWith(".db")).sort();
  const db = await Connection.open(file, { owner: true });
  try {
    const second = await prepareUpgradeSnapshot(db, file, true, { version: "9.0.0" });
    assert.deepEqual(identity(backup), saved);
    second();
    const temp = join(backups, "pre-8.0.0.db.tmp");
    writeFileSync(temp, "unfinished");
    const third = await prepareUpgradeSnapshot(db, file, true, { version: "9.1.0" });
    assert.equal(copies().length, 3, "the third copy exists before pruning");
    third();
    assert.deepEqual(copies(), ["pre-9.0.0.db", "pre-9.1.0.db"]);
    assert.equal(readFileSync(temp, "utf8"), "unfinished");
  } finally { await db.close(); }
});

test("failure to publish the copy or read the marker refuses before changing the catalog", sqlite, async (t) => {
  const { dir, file, backup } = oldStore(t);
  const before = catalog(file);
  mkdirSync(backup, { recursive: true });
  await assert.rejects(openSqliteStore({ dataDir: dir }), (error) => error.message.includes(backup));
  assert.deepEqual(catalog(file), before);
  writeFileSync(markerFile(file), "invalid");
  await assert.rejects(openSqliteStore({ dataDir: dir }), (error) => error.message.includes(markerFile(file)));
  assert.deepEqual(catalog(file), before);
});

test("startup reports the source size only while taking a new copy", sqlite, async (t) => {
  const lines = [];
  const open = async (dataDir) => (await openStore({ dataDir, url: "", warn: (line) => lines.push(line) })).close();
  const empty = dataDir(t);
  await open(empty);
  assert.equal(existsSync(join(empty, "backups")), false);
  assert.deepEqual(lines, []);
  const { dir, file, backup } = oldStore(t);
  const size = (statSync(file).size / 2 ** 20).toFixed(1);
  await open(dir);
  assert.deepEqual(lines, [
    `Backing up the store before upgrading… ${size} MiB`,
    "Upgrading SQLite to schema 20. Copying 0 learning_items rows and 0 learning_saves rows.",
  ]);
  const saved = identity(backup);
  lines.length = 0;
  await open(dir);
  assert.deepEqual(lines, []);
  assert.deepEqual(identity(backup), saved);
});

test("an in-place restore takes a new copy even when the completed marker names this release", sqlite, async (t) => {
  const { dir, file, backup } = oldStore(t, new URL("./store-fixtures/store-v0.1.0-beta.363.sql", import.meta.url));
  const open = async () => (await openSqliteStore({ dataDir: dir })).close();
  await open();
  assert.equal(marker(file).complete, version);
  const previousFile = identity(file);
  const previousCopy = identity(backup);
  const restored = oldStore(t);
  const before = catalog(restored.file);
  renameSync(restored.file, file);
  assert.notEqual(identity(file).ino, previousFile.ino);
  await open();
  assert.notEqual(identity(backup).ino, previousCopy.ino, "the restored store gets its own pre-upgrade copy");
  assert.deepEqual(catalog(backup), before);
  const saved = identity(backup);
  await open();
  assert.deepEqual(identity(backup), saved, "a restart with the same store file reuses its copy");
  writeFileSync(markerFile(file), JSON.stringify({ complete: version }));
  await open();
  assert.notEqual(identity(backup).ino, saved.ino, "a completion marker without an inode takes a copy");
});

test("an in-place restore cannot reuse a pending backup of the previous store", { ...sqlite, timeout: 20_000 }, async (t) => {
  const { dir, file, backup } = oldStore(t);
  await killAt(t, dir, "fetch_group");
  const previousFile = identity(file);
  const previousCopy = identity(backup);
  const restored = oldStore(t);
  const before = catalog(restored.file);
  // The offline restore leaves the interrupted database's WAL and shared-memory file behind.
  rmSync(`${file}-wal`, { force: true });
  rmSync(`${file}-shm`, { force: true });
  renameSync(restored.file, file);
  assert.notEqual(identity(file).ino, previousFile.ino);
  await assert.rejects(async () => (await openSqliteStore({ dataDir: dir })).close(),
    (error) => error.message.includes(file) && error.message.includes(backup),
    "a replaced store with a pending backup is refused");
  assert.deepEqual(catalog(file), before, "the replacement's catalog was not changed");
  assert.deepEqual(identity(backup), previousCopy, "the previously published copy is kept");
});

test("a runner writes neither a marker nor a copy", sqlite, async (t) => {
  const { dir, file } = oldStore(t, new URL("./store-fixtures/store-v0.1.0-beta.363.sql", import.meta.url));
  // The columns and tables this build's runner waits for its server to add (schema.ts RUN_ATTEMPTS_DIED,
  // RUN_ATTEMPTS_FAULT, RUN_ATTEMPTS_VERSION, COMPUTER_OWED, SQLITE_RUNNER_NEEDS), added as that server's open adds them, and the version it brings the file to (the snapshot
  // holds no workflow document keyed by NUL, so effectKeyUpgrade rewrites nothing but the version), so the runner opens it.
  const db = new DatabaseSync(file);
  try {
    db.exec(RUN_ATTEMPTS_DIED);
    db.exec(RUN_ATTEMPTS_FAULT);
    db.exec(RUN_ATTEMPTS_VERSION);
    db.exec(COMPUTER_OWED);
    db.prepare("UPDATE store_meta SET schema_version = ? WHERE singleton = 1").run(SCHEMA_VERSION);
  } finally { db.close(); }
  await (await openSqliteStore({ dataDir: dir, role: "runner" })).close();
  assert.equal(existsSync(markerFile(file)), false);
  assert.equal(existsSync(join(dir, "backups")), false);
});
