// Start from the released tables, so a fresh schema cannot silently supply
// the very constraints that these upgrades have to install.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test as nodeTest } from "node:test";
import { Connection, openSqliteStore, StoreAwaitsServer, StoreDeadline } from "../dist/store/index.js";
import { storeSchemaReport } from "../dist/store/store-schema.js";
import { raw, sqliteOnly } from "./store-target.mjs";

const test = (name, run) => nodeTest(name, sqliteOnly("SQLite learning upgrade"), run);
const clock = () => 1_750_000_000_000;
const version = "0.1.0-beta.999";
const open = (file, role = "server") => openSqliteStore({ file, role, version, now: clock });
const hash = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "learning-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "store.sqlite");
}

function inspect(file, read) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return read(db); }
  finally { db.close(); }
}

function edit(file, write) {
  const db = new DatabaseSync(file);
  try { return write(db); }
  finally { db.close(); }
}

const schemaVersion = (db) => db.prepare("SELECT schema_version FROM store_meta").get().schema_version;
const saves = "SELECT * FROM learning_saves ORDER BY agent_id, version";
const items = "SELECT * FROM learning_items ORDER BY agent_id, kind, name, version";
const schema = "SELECT type, name, sql FROM sqlite_schema ORDER BY type, name";
const triggers = "SELECT tbl_name, name, sql FROM sqlite_schema WHERE type = 'trigger' ORDER BY tbl_name, name";
const all = (db, sql) => db.prepare(sql).all();

function history(file) {
  return inspect(file, (db) => ({
    saves: all(db, saves),
    items: all(db, items),
    triggers: all(db, triggers),
    indexes: all(db, `SELECT name, sql FROM sqlite_schema WHERE type = 'index'
      AND tbl_name IN ('learning_items', 'learning_saves') ORDER BY name`),
    itemKey: all(db, "SELECT name FROM pragma_table_info('learning_items') WHERE pk > 0 ORDER BY pk").map((r) => r.name),
    saveKey: all(db, "SELECT name FROM pragma_table_info('learning_saves') WHERE pk > 0 ORDER BY pk").map((r) => r.name),
  }));
}

const agent = "test-learning";
const mergeKey = "merge-one";
const save = (db, n, id) => db.prepare(`INSERT INTO learning_saves
  (agent_id, version, id, at, kind, by_run, merge_key, change) VALUES (?, ?, ?, ?, 'init', NULL, NULL, '{}')`)
  .run(agent, n, id, clock());
const item = (db, n, name, writers) => db.prepare(`INSERT INTO learning_items
  (agent_id, kind, name, version, body, by_run, change, person, pos, digest, writers, at)
  VALUES (?, 'note', ?, ?, 'text', NULL, 'learned', 0, 0, NULL, ?, ?)`).run(agent, name, n, writers, clock());

function seed(db) {
  save(db, 1, "seed");
  const change = JSON.stringify({ by: { run: "one" }, files: ["corrections.md"], reason: "one note" });
  db.prepare(`INSERT INTO learning_saves (agent_id, version, id, at, kind, by_run, merge_key, change)
    VALUES (?, 2, 'first', ?, 'run', 'one', ?, ?)`).run(agent, clock(), mergeKey, change);
  db.prepare(`INSERT INTO learning_items
    (agent_id, kind, name, version, body, by_run, change, person, pos, digest, writers, at)
    VALUES (?, 'note', 'original', 2, 'first note', 'one', 'learned', 0, 0, NULL, NULL, ?)`).run(agent, clock());
  db.prepare(`INSERT INTO learning_items
    (agent_id, kind, name, version, body, by_run, change, person, pos, digest, writers, at)
    VALUES ('other', 'workflow', 'example', 1, ?, 'other-run', 'learned', 0, 1, 'digest', ?, ?)`)
    .run('{"workflow.json":"exact bytes"}', '{ "workflow.json" : "other-run" }', clock());
  db.prepare(`INSERT INTO learning_saves (agent_id, version, id, at, kind, by_run, merge_key, change)
    VALUES ('other', 1, 'other-id', ?, 'init', NULL, NULL, '{}')`).run(clock());
}

function previous(t, from = 19, beta = 363) {
  const file = scratch(t);
  edit(file, (db) => {
    db.exec(readFileSync(new URL(`./store-fixtures/store-v0.1.0-beta.${beta}.sql`, import.meta.url), "utf8"));
    db.exec("PRAGMA journal_mode = WAL");
    assert.equal(schemaVersion(db), 18);
    // The learning schemas of 18 and 19 are identical. The separate
    // effect-key test exercises a live version-18 workflow journal.
    if (from === 19) db.exec("UPDATE store_meta SET schema_version = 19");
    seed(db);
  });
  return file;
}

function assertChecks(file) {
  edit(file, (db) => {
    db.exec("BEGIN");
    try {
      for (const n of [0, -1]) {
        assert.throws(() => save(db, n, `invalid-${n}`), /CHECK constraint failed/);
        assert.throws(() => item(db, n, "invalid", null), /CHECK constraint failed/);
      }
      assert.throws(() => item(db, 1, "broken", "{"), /CHECK constraint failed/);
      save(db, 7, "new-id");
      item(db, 1, "absent", null);
      item(db, 1, "valid", '{"file":"writer"}');
      item(db, 1, "json null", "null");
      assert.throws(() => db.exec("UPDATE learning_items SET writers = 'broken'"), /CHECK constraint failed/);
      assert.throws(() => save(db, 8, "new-id"), /UNIQUE constraint failed/);
      assert.throws(() => item(db, 1, "valid", null), /UNIQUE constraint failed/);
    } finally { db.exec("ROLLBACK"); }
  });
}

test("fresh SQLite stores enforce both version bounds and nullable JSON", async (t) => {
  const file = scratch(t);
  await (await open(file)).close();
  assertChecks(file);
  assert.equal(inspect(file, schemaVersion), 20);
});

test("all bad learning rows are counted before either table is copied, with no values disclosed", async (t) => {
  const file = previous(t);
  edit(file, (db) => {
    item(db, 0, "private", "private bad text");
    item(db, -1, "another", null);
    save(db, 0, "private id");
  });
  const before = hash(file);
  const message = [
    "Cannot upgrade SQLite learning rows to version 20. Restore from backup or inspect the rows with these read-only queries.",
    "learning_items: 2 rows violate version >= 1. SELECT rowid FROM learning_items WHERE version < 1;",
    "learning_items: 1 row violates writers IS NULL OR json_valid(writers). SELECT rowid FROM learning_items WHERE writers IS NOT NULL AND NOT json_valid(writers);",
    "learning_saves: 1 row violates version >= 1. SELECT rowid FROM learning_saves WHERE version < 1;",
  ].join("\n");
  await assert.rejects(openAndClose(file), { message });
  assert.equal(inspect(file, schemaVersion), 19);
  assert.equal(hash(file), before);
  inspect(file, (db) => {
    for (const line of message.split("\n").slice(1)) {
      assert.equal(all(db, line.slice(line.indexOf("SELECT"))).length, Number(line.split(" ")[1]));
    }
  });
});

async function openAndClose(file) {
  await (await open(file)).close();
}

for (const [name, corrupt, expected] of [
  ["item version", (db) => item(db, 0, "bad", null), /learning_items: 1 row violates version >= 1/],
  ["writers", (db) => item(db, 1, "bad", ""), /learning_items: 1 row violates writers IS NULL OR json_valid/],
  ["save version", (db) => save(db, -1, "bad"), /learning_saves: 1 row violates version >= 1/],
]) {
  test(`invalid ${name} alone stops the upgrade without changing version 19 or any bytes`, async (t) => {
    const file = previous(t);
    edit(file, corrupt);
    const before = hash(file);
    await assert.rejects(openAndClose(file), expected);
    assert.equal(inspect(file, schemaVersion), 19);
    assert.equal(hash(file), before);
  });
}

for (const from of [18, 19]) {
  test(`SQLite ${from} to 20 preserves every learning row, index, key and trigger`, async (t) => {
    const file = previous(t, from);
    const before = history(file);
    assert.deepEqual(before.itemKey, ["agent_id", "kind", "name", "version"]);
    assert.deepEqual(before.saveKey, ["agent_id", "version"]);
    assert.deepEqual(before.triggers.filter((r) => ["learning_items", "learning_saves"].includes(r.tbl_name)), []);
    assert.ok(before.triggers.some((r) => r.name === "learning_list_changed" && r.tbl_name === "learning_proposals"));
    await assert.rejects(open(file, "runner"), StoreAwaitsServer);
    await openAndClose(file);
    assert.equal(inspect(file, schemaVersion), 20);
    assert.deepEqual(history(file), before);
    assertChecks(file);
    await (await open(file, "runner")).close();
    await openAndClose(file);
    assert.deepEqual(history(file), before);
    const old = storeSchemaReport({ kind: "sqlite", dataDir: "/data" }, { version: 20, runnerFloor: 20 }, 19);
    assert.deepEqual([old.server, old.runner], ["refuses", "refused"]);
  });
}

test("a store at 19 skips the journal upgrade and publishes 20 exactly once", async (t) => {
  const file = previous(t);
  edit(file, (db) => db.exec(`
    CREATE TABLE version_changes (old_version INTEGER, new_version INTEGER);
    CREATE TRIGGER version_changed AFTER UPDATE OF schema_version ON store_meta
    BEGIN INSERT INTO version_changes VALUES (OLD.schema_version, NEW.schema_version); END;`));
  await openAndClose(file);
  await openAndClose(file);
  const changes = inspect(file, (db) => all(db, "SELECT * FROM version_changes ORDER BY rowid"));
  assert.deepEqual(changes.map((r) => [r.old_version, r.new_version]), [[19, 20]]);
});

test("the copy keeps sparse rowids, large integers and the exact bytes of writers", async (t) => {
  const file = previous(t);
  edit(file, (db) => {
    db.exec("UPDATE learning_items SET rowid = 42, at = 9007199254740993 WHERE kind = 'workflow'");
    db.exec("UPDATE learning_saves SET rowid = 91 WHERE id = 'other-id'");
  });
  await openAndClose(file);
  inspect(file, (db) => {
    const row = db.prepare("SELECT rowid, CAST(at AS TEXT) AS at, writers FROM learning_items WHERE kind = 'workflow'").get();
    assert.deepEqual([row.rowid, row.at, row.writers], [42, "9007199254740993", '{ "workflow.json" : "other-run" }']);
    assert.equal(db.prepare("SELECT rowid FROM learning_saves WHERE id = 'other-id'").get().rowid, 91);
  });
});

test("recovery preserves history, merge identity, the next version and purge replay", async (t) => {
  const file = previous(t);
  const store = await open(file);
  t.after(() => store.close());
  const learning = store.learning;
  const { saves } = await learning.saves(agent);
  assert.deepEqual(saves.map((s) => [s.id, s.version]), [["first", 2]]);
  assert.deepEqual((await learning.itemsAt(agent, "first")).items.map((i) => i.body), ["first note"]);
  const retry = { by: { run: "one" }, base: 1, mergeKey, files: [], items: [], reason: "not a new save" };
  assert.deepEqual(await learning.save(agent, retry), { already: saves[0] });
  const next = await learning.save(agent, { ...retry, base: 2, by: { run: "two" }, mergeKey: "next" });
  assert.equal(next.saved.version, 3);
  await learning.purgeRun(agent, "one");
  const purged = await learning.saveOf(agent, { mergeKey });
  assert.deepEqual([purged.id, purged.version, purged.by], ["first", 2, { host: "purged" }]);
  assert.deepEqual(await learning.save(agent, retry), { already: purged });
  assert.deepEqual((await learning.itemsAt(agent, "first")).items, []);
  const after = history(file);
  await learning.purgeRun(agent, "one");
  assert.deepEqual(history(file), after);
});

// Interpose only on this open's SQLite transaction. The real worker takes
// the write lock, performs each statement, and commits or rolls back.
function watchUpgrade(t, file, { interrupt = false, deadlineMs = 1_800_000, onCopy } = {}) {
  const trace = [];
  const transaction = Connection.prototype.transaction;
  t.mock.method(Connection.prototype, "transaction", function (work, options) {
    return transaction.call(this, async (tx) => {
      const get = tx.get.bind(tx);
      const exec = tx.exec.bind(tx);
      const observed = {
        ...tx,
        async get(sql, ...args) {
          if (/SELECT count\(\*\) AS bad FROM learning_/i.test(sql)) {
            const { foreign_keys } = await get("PRAGMA foreign_keys");
            assert.equal(foreign_keys, 0);
            assert.equal(options.full, true);
            assert.equal(options.deadlineMs, deadlineMs, "use the startup budget for the whole rebuild");
            // A competing writer with no busy wait cannot enter between
            // this preflight and either copy.
            const other = await raw(file, { timeout: 0 });
            try {
              await assert.rejects(other.exec("BEGIN IMMEDIATE"), /locked/);
            } finally {
              await other.close();
            }
            trace.push("preflight");
          }
          if (sql === "PRAGMA foreign_key_check") {
            // Routine maintenance at server open also creates missing indexes.
            // They must already be in place before this transaction commits.
            const indexes = await tx.all(`SELECT name, "unique" AS is_unique FROM pragma_index_list('learning_items')
              WHERE origin = 'c' UNION ALL SELECT name, "unique" FROM pragma_index_list('learning_saves')
              WHERE origin = 'c' ORDER BY name`);
            assert.deepEqual(indexes.map((r) => [r.name, r.is_unique]), [
              ["learning_items_run", 0], ["learning_items_version", 0],
              ["learning_saves_id", 1], ["learning_saves_merge", 1], ["learning_saves_run", 0],
            ]);
            trace.push("foreign keys");
          }
          return get(sql, ...args);
        },
        async exec(sql) {
          await exec(sql);
          if (sql.startsWith("INSERT INTO new_learning_")) {
            trace.push("copy");
            await onCopy?.();
            if (interrupt && trace.filter((event) => event === "copy").length === 2) throw new Error("interrupted second copy");
          }
          if (sql.startsWith("UPDATE store_meta SET schema_version = 20")) trace.push("version");
        },
      };
      return work(observed);
    }, options);
  });
  const exec = Connection.prototype.exec;
  t.mock.method(Connection.prototype, "exec", async function (sql) {
    const result = await exec.call(this, sql);
    if (sql === "PRAGMA foreign_keys = ON") {
      assert.equal((await this.get("PRAGMA foreign_keys")).foreign_keys, 1);
      trace.push("restored");
    }
    return result;
  });
  return trace;
}

test("one write lock covers preflight, both copies, the foreign key check and the version", async (t) => {
  const file = previous(t);
  const trace = watchUpgrade(t, file);
  await openAndClose(file);
  assert.deepEqual(trace, ["preflight", "preflight", "preflight", "copy", "copy", "foreign keys", "version", "restored"]);
});

test("the startup deadline during the second copy rolls back to 19 and the next open retries", async (t) => {
  const file = previous(t);
  const bytes = hash(file);
  const before = history(file);
  const deadlineMs = 25;
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const resume = Promise.withResolvers();
  let copied = 0;
  const trace = watchUpgrade(t, file, {
    deadlineMs,
    onCopy() {
      if (++copied === 2) {
        now += deadlineMs;
        t.mock.timers.tick(deadlineMs);
        return resume.promise;
      }
    },
  });
  const warn = (line) => { if (line.startsWith("Upgrading SQLite")) trace.push(line); };
  try {
    await assert.rejects(openSqliteStore({ file, version, now: clock, warn, upgradeDeadlineMs: deadlineMs }), StoreDeadline);
  } finally {
    resume.resolve();
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
  assert.deepEqual(trace, ["preflight", "preflight", "preflight",
    "Upgrading SQLite to schema 20. Copying 2 learning_items rows and 3 learning_saves rows.",
    "copy", "copy", "restored"]);
  assert.equal(inspect(file, schemaVersion), 19);
  assert.equal(hash(file), bytes);
  assert.deepEqual(history(file), before);
  await openAndClose(file);
  assert.equal(inspect(file, schemaVersion), 20);
  assert.deepEqual(history(file), before);
  assertChecks(file);
});

test("the rebuild installs the merge constraint even if the previous index was missing", async (t) => {
  const file = previous(t);
  edit(file, (db) => db.exec("DROP INDEX learning_saves_merge"));
  const trace = watchUpgrade(t, file);
  await openAndClose(file);
  assert.deepEqual(trace.slice(-3), ["foreign keys", "version", "restored"]);
  edit(file, (db) => {
    assert.throws(() => db.prepare("UPDATE learning_saves SET merge_key = ? WHERE id = 'seed'").run(mergeKey), /UNIQUE constraint failed/);
  });
});

test("a refusal runs all three checks and restores foreign keys without starting a copy", async (t) => {
  const file = previous(t);
  edit(file, (db) => save(db, 0, "invalid"));
  const trace = watchUpgrade(t, file);
  await assert.rejects(openAndClose(file), /learning_saves: 1 row/);
  assert.deepEqual(trace, ["preflight", "preflight", "preflight", "restored"]);
});

test("an interrupted second copy rolls back both tables and the first swap, then retries cleanly", async (t) => {
  const file = previous(t);
  const bytes = hash(file);
  const before = history(file);
  const catalog = inspect(file, (db) => all(db, schema));
  const trace = watchUpgrade(t, file, { interrupt: true });
  await assert.rejects(openAndClose(file), /interrupted second copy/);
  assert.deepEqual(trace, ["preflight", "preflight", "preflight", "copy", "copy", "restored"]);
  assert.equal(inspect(file, schemaVersion), 19);
  assert.deepEqual(inspect(file, (db) => all(db, schema)), catalog);
  assert.deepEqual(history(file), before);
  assert.equal(hash(file), bytes);
  t.mock.restoreAll();
  await openAndClose(file);
  assert.equal(inspect(file, schemaVersion), 20);
  assert.deepEqual(history(file), before);
  assertChecks(file);
});

test("a foreign key violation stops the commit and restores enforcement", async (t) => {
  const file = previous(t);
  edit(file, (db) => db.exec(`
    PRAGMA foreign_keys = OFF;
    CREATE TABLE child (agent_id TEXT, version INTEGER, FOREIGN KEY (agent_id, version) REFERENCES learning_saves);
    INSERT INTO child VALUES ('missing', 1)`));
  const before = hash(file);
  const trace = watchUpgrade(t, file);
  await assert.rejects(openAndClose(file), /foreign key check failed/);
  assert.deepEqual(trace.slice(-2), ["foreign keys", "restored"]);
  assert.equal(inspect(file, schemaVersion), 19);
  assert.equal(hash(file), before);
});

test("triggers attached to either table survive without firing for copied rows", async (t) => {
  const file = previous(t);
  edit(file, (db) => db.exec(`
    CREATE TABLE changes_seen (name TEXT);
    CREATE TRIGGER item_saved AFTER INSERT ON learning_items BEGIN INSERT INTO changes_seen VALUES ('item'); END;
    CREATE TRIGGER save_added AFTER INSERT ON learning_saves BEGIN INSERT INTO changes_seen VALUES ('save'); END;`));
  const before = history(file);
  await openAndClose(file);
  assert.deepEqual(history(file), before);
  edit(file, (db) => {
    assert.deepEqual(all(db, "SELECT * FROM changes_seen"), []);
    save(db, 3, "three");
    item(db, 3, "another", null);
    assert.deepEqual(all(db, "SELECT * FROM changes_seen ORDER BY rowid").map((r) => r.name), ["save", "item"]);
  });
});

for (const beta of [230, 363]) {
  test(`the pre-upgrade snapshot of beta.${beta} restores the old catalog and replays to 20`, async (t) => {
    const file = previous(t, 18, beta);
    const before = history(file);
    const catalog = inspect(file, (db) => all(db, schema));
    await openAndClose(file);
    const backup = join(dirname(file), "backups", `pre-${version}.db`);
    const restored = scratch(t);
    copyFileSync(backup, restored);
    assert.equal(hash(restored), hash(backup));
    assert.equal(inspect(restored, schemaVersion), 18);
    assert.deepEqual(inspect(restored, (db) => all(db, schema)), catalog);
    assert.deepEqual(history(restored), before);
    await openAndClose(restored);
    assert.equal(inspect(restored, schemaVersion), 20);
    assert.deepEqual(history(restored), before);
    assert.deepEqual(inspect(restored, (db) => all(db, schema)), inspect(file, (db) => all(db, schema)));
    assertChecks(restored);
  });
}
