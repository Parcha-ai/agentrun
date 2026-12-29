// Only the store knows SQL, pragmas or a file (design 2.1): SQL and PRAGMA live in packages/serve/src/store/ and nowhere
// else in the packages' and apps' source. Today's files that still hold SQL are listed by name; the cutover deletes or moves
// each one, and the list only shrinks: a listed file with no SQL left fails until it is taken off the list. The same for
// a .sqlite file name: only the store picks its file in the data directory it is given.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { driversIn, sqlIn, sqlStringsIn } from "./store-guard.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const STORE = "packages/serve/src/store/";
/** The files outside the store that held SQL when the store landed. Each goes at the cutover. */
const TODAY = [
  "packages/serve/src/server-lock.ts",
];
/** The files outside the store that read another program's SQLite database and write nothing: the import package's
 *  OpenCode reader reads OpenCode's history (its opencode.db), and its Cursor reader Cursor's chats (each chat's store.db), as they are. That is no state of agentrun's, which the Store
 *  interface would stand for. Each opens its database read-only, and each SQL string it holds is a SELECT. */
const READ_ONLY = [
  "packages/import/src/readers/opencode.ts",
  "packages/import/src/readers/cursor.ts",
];
/** The files outside the store that copy another program's SQLite databases and change none: the Codex adapter's state
 *  seed takes the databases Codex's own binary made in a folder of the seed's, checks each and vacuums it into a new file
 *  (state-seed.ts), after it counts the rows of each table, to refuse a copy that holds any the binary does not write
 *  itself. That is no state of agentrun's either. Each opens its databases read-only, and its SQL is the check, the
 *  count and the copy alone (COPY_SQL); the .sqlite names it holds are the other program's. */
const COPIES = [
  "packages/run-adapters-codex/src/state-seed.ts",
];
/** The files outside the store that read another program's SQLite database from its bytes, in memory, and write
 *  nothing: the timeline's reader of an agy pane's conversation stores, as the run's journal holds the copy the runner
 *  took (agy-conversation.ts). That is no state of agentrun's either, and no file: each opens a connection of no file
 *  (":memory:"), read-only, takes the image with deserialize, and each SQL string it holds is a SELECT. */
const IMAGES = [
  "packages/serve/src/store-reads/agy-conversation.ts",
];
/** The files outside the store that write another program's SQLite database afresh: Grok Build's own store in its private
 *  HOME, made anew before each start, a row for each session it goes on with (grok-folder.ts). That is no state of
 *  agentrun's either, and none of it is read back or kept. It touches its database on the lines of PLACED_LINES
 *  alone: Grok's two tables, their version and that row, in Grok's one file. */
const PLACED = [
  "packages/run-adapters-acp/src/host/grok-folder.ts",
];
/** Every line of a file of PLACED that touches its database, in order, comments left out: the driver's import, the one
 *  file it opens, its tables by name, and each statement it runs. A changed or added one is a change to what is written:
 *  read it, then list it here. */
const PLACED_LINES = [
  'const NODE_SQLITE = "node:sqlite";',
  'const { DatabaseSync } = (await import(NODE_SQLITE)) as typeof import("node:sqlite");',
  'const file = join(host, "data.sqlite");',
  'for (const end of ["", "-wal", "-shm"]) rmSync(file + end, { force: true });',
  'const db = new DatabaseSync(file);',
  'for (const table of ["ItemTable", "cursorDiskKV"]) db.exec(`CREATE TABLE ${table} (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)`);',
  'db.exec("PRAGMA user_version = 1");',
  'const put = db.prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)");',
  'for (const id of ids) put.run(`agentHostDaemon:execConfig:${id}`, JSON.stringify({ workspacePaths: [work], projectDir, owningClientInstanceId: "grok-tui", mainAgent: agent }));',
  'db.close();',
];
/** The lines of `source` that name a database, its driver, its file or a statement's parts, trimmed. */
const databaseLines = (source) => source.split("\n").map((line) => line.trim()).filter((line) => !/^(?:\/\/|\/?\*)/.test(line) && /\b(?:db|file|table|put)\b|sqlite|DatabaseSync|\.(?:exec|prepare|run)\(|\b(?:ATTACH|VACUUM|PRAGMA)\b/i.test(line));
/** The files outside the store that hold SQL a program in a computer runs, on a database it makes there: the mount
 *  conformance cases have a Python program write and check one in the folder, as a tool of a person's does. agentrun
 *  opens none of it: such a file takes no SQLite driver. */
const IN_COMPUTER = [
  "packages/computer/src/conformance/cases/mount.ts",
];
/** Why `source` (a file of IMAGES) is no reader of an image in memory alone; undefined when it is one. */
function imageReaderProblem(source, file) {
  const drivers = driversIn(source, file);
  if (drivers.length !== 1 || drivers[0] !== "node:sqlite") return `takes ${JSON.stringify(drivers)}, not node:sqlite alone`;
  const opens = source.match(/new DatabaseSync\(/g) ?? [];
  if (opens.length === 0) return "opens no database now: take it off IMAGES";
  if (opens.length !== (source.match(/new DatabaseSync\(":memory:",\s*\{\s*readOnly:\s*true\s*\}\)/g) ?? []).length) return "opens a database that is no read-only connection of no file";
  if (!/\.deserialize\(/.test(source)) return "takes no image with deserialize";
  const sql = sqlStringsIn(source, file);
  if (sql.length === 0) return "holds no SQL now: take it off IMAGES";
  const write = sql.find((text) => !/^\s*SELECT\b/i.test(text) || WRITES.test(text));
  return write === undefined ? undefined : `runs ${write}`;
}
/** The statements a copier may run: SQLite's check of a file, the copy into a new one, and three reads of what the copy
 *  holds (its tables, a table's row count by its quoted name, its AUTOINCREMENT counters). */
const COPY_SQL = /^(?:PRAGMA integrity_check|VACUUM INTO \?|SELECT type, name FROM sqlite_schema ORDER BY name|SELECT count\(\*\) AS n FROM "\$\{…\}"|SELECT seq FROM sqlite_sequence)$/;
/** A SQL string that changes a database or its connection. */
const WRITES = /\b(?:INSERT|REPLACE|UPDATE|DELETE|CREATE|ALTER|DROP|ATTACH|DETACH|PRAGMA|VACUUM|REINDEX|BEGIN|COMMIT|SAVEPOINT)\b/i;
/** The one statement a read-only reader may run that is no SELECT: how long its connection waits on a lock (bun:sqlite's
 *  opener takes no timeout). It writes nothing to the database. */
const BUSY_TIMEOUT = /^PRAGMA busy_timeout = \d+$/;
/** A SQLite file named in source: only the store picks its file (a data directory is all anyone else passes). */
const SQLITE_FILE = /\.sqlite\b/;
/** The files outside the store that named a .sqlite file when the store took its data directory. Each goes at the
 *  cutover; the list only shrinks. */
const TODAY_FILE = [
  "packages/serve/src/import.ts",
  "packages/serve/src/server.ts",
  "packages/serve/src/stats.ts",
];

/** Every .ts/.mts/.js/.mjs file under `dir`, relative to the repository, skipping node_modules and dist. */
function sources(dir) {
  const out = [];
  const walk = (at) => {
    for (const name of readdirSync(at)) {
      if (name === "node_modules" || name === "dist") continue;
      const path = join(at, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(?:ts|mts|tsx|js|mjs)$/.test(name) && !/\.d\.ts$/.test(name)) out.push(relative(ROOT, path));
    }
  };
  if (existsSync(dir)) walk(dir);
  return out;
}

const roots = [...readdirSync(join(ROOT, "packages")).map((name) => join(ROOT, "packages", name, "src")), ...(existsSync(join(ROOT, "apps")) ? readdirSync(join(ROOT, "apps")).map((name) => join(ROOT, "apps", name, "src")) : [])];
const withSql = roots.flatMap(sources).filter((file) => sqlIn(readFileSync(join(ROOT, file), "utf8"), file));

// Each form of SQL the guard must see in a source file's strings, whatever its case, spacing or quoting.
const SQL_FORMS = {
  "lowercase": `const q = "select id from runs";`,
  "a template-literal table name": "const q = `UPDATE ${T.runs} SET state = ?`;",
  "a quoted table name": `const q = 'UPDATE "runs" SET state = ?';`,
  "a statement over two lines": "const q = `UPDATE runs\n  SET state = ?`;",
  "two spaces": `const q = "INSERT  INTO runs (id) VALUES (?)";`,
  "REPLACE INTO": `const q = "REPLACE INTO runs (id) VALUES (?)";`,
  "ALTER TABLE": `const q = "ALTER TABLE runs ADD COLUMN x TEXT";`,
  "DROP TABLE": `const q = "DROP TABLE runs";`,
  "a quote before FROM": `const q = "SELECT json_extract(body, '$.a') FROM runs";`,
  "a PRAGMA that sets": `const q = "PRAGMA journal_mode = WAL";`,
  "a PRAGMA that calls": `const q = "PRAGMA table_info(settings)";`,
  "a PRAGMA on a schema": `const q = "pragma main.user_version = 3";`,
  "a PRAGMA that reads": `const q = "PRAGMA foreign_keys";`,
  "a PRAGMA before another statement": `const q = "PRAGMA foreign_keys;\nSELECT 1";`,
  "a PRAGMA before a line comment": `const q = "PRAGMA foreign_keys -- read the current setting";`,
  "a PRAGMA before a block comment": `const q = "PRAGMA foreign_keys /* read it */";`,
};
for (const [form, source] of Object.entries(SQL_FORMS)) {
  test(`the guard sees SQL written with ${form}`, () => {
    assert.equal(sqlIn(source), true, source);
  });
}

test("the guard reads strings, not comments: prose that says select or update in a comment is no SQL", () => {
  assert.equal(sqlIn("// select a model from the list, then update the run's settings\nconst x = 1;"), false);
});

test("a string's prose that says pragma is no PRAGMA: a pragma is a name with a value, a call or the statement's end", () => {
  assert.equal(sqlIn(`const m = "exec pragma must be valid JSON with supported fields";`), false);
  assert.equal(sqlIn(`const m = "exec pragma field \`yield_time_ms\` must be a non-negative safe integer";`), false);
});

// Each way a file can take a SQLite driver, which only the store may.
const DRIVER_FORMS = {
  "node:sqlite": [`import { DatabaseSync } from "node:sqlite";`, "node:sqlite"],
  "better-sqlite3": [`import Database from "better-sqlite3";`, "better-sqlite3"],
  "chord's sqlite": [`import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite";`, "@earendil-works/chord/sqlite"],
  "pi's SqliteStorage": [`import { SqliteStorage } from "@earendil-works/pi-durable";`, "@earendil-works/pi-durable SqliteStorage"],
  "a dynamic import": [`const { DatabaseSync } = await import("node:sqlite");`, "node:sqlite"],
  "a require": [`const Database = require("better-sqlite3");`, "better-sqlite3"],
  "chord's node opener (a subpath)": [`import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";`, "@earendil-works/chord/sqlite/node"],
  "pi-durable's node SQLite storage (a subpath)": [`import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";`, "@earendil-works/pi-durable/storage/sqlite/node"],
  "pi-durable's SQLite module, any name": [`import { NodeSqliteDatabase, applySqliteMigrations } from "@earendil-works/pi-durable/storage/sqlite";`, "@earendil-works/pi-durable/storage/sqlite"],
  "a namespace import of pi-durable": [`import * as durable from "@earendil-works/pi-durable";\nconst storage = new durable.SqliteStorage(db);`, "@earendil-works/pi-durable SqliteStorage"],
  "a dynamic import of pi-durable": [`const durable = await import("@earendil-works/pi-durable");\nconst storage = new durable.SqliteStorage(db);`, "@earendil-works/pi-durable SqliteStorage"],
  "a dynamic import of pi-durable, destructured": [`const { SqliteStorage } = await import("@earendil-works/pi-durable");`, "@earendil-works/pi-durable SqliteStorage"],
  "createRequire, called at once": [`const sqlite = createRequire(import.meta.url)("node:sqlite");`, "node:sqlite"],
  "createRequire, through a named require": [`const load = createRequire(import.meta.url);\nconst sqlite = load("node:sqlite");`, "node:sqlite"],
  "a renamed createRequire": [`import { createRequire as makeRequire } from "node:module";\nconst sqlite = makeRequire(import.meta.url)("node:sqlite");`, "node:sqlite"],
  "a renamed createRequire, through a named require": [`import { createRequire as makeRequire } from "node:module";\nconst load = makeRequire(import.meta.url);\nconst sqlite = load("node:sqlite");`, "node:sqlite"],
  "createRequire off a namespace import of node:module": [`import * as mod from "node:module";\nconst sqlite = mod.createRequire(import.meta.url)("node:sqlite");`, "node:sqlite"],
  "a bracket read of SqliteStorage off a namespace import": [`import * as durable from "@earendil-works/pi-durable";\nconst storage = new durable["SqliteStorage"](db);`, "@earendil-works/pi-durable SqliteStorage"],
  "a bracket read of SqliteStorage off an import()": [`const durable = await import("@earendil-works/pi-durable");\nconst storage = new durable[\`SqliteStorage\`](db);`, "@earendil-works/pi-durable SqliteStorage"],
  "an import() of a const naming it": [`const NODE_SQLITE = "node:sqlite";\nconst { DatabaseSync } = await import(NODE_SQLITE);`, "node:sqlite"],
  "a require of a const naming it": [`const name = \`better-sqlite3\`;\nconst Database = require(name);`, "better-sqlite3"],
  "bun:sqlite, through a const": [`const BUN_SQLITE = "bun:sqlite";\nconst { Database } = await import(BUN_SQLITE);`, "bun:sqlite"],
};
for (const [form, [source, driver]] of Object.entries(DRIVER_FORMS)) {
  test(`the guard sees a SQLite driver taken by ${form}`, () => {
    assert.deepEqual(driversIn(source), [driver], source);
  });
}

// A type is no driver: a file that only names a driver's types opens nothing.
const TYPE_ONLY = {
  "import type": `import type { SqliteDatabase } from "@earendil-works/chord/sqlite";`,
  "an inline type import": `import { type SqliteDatabase } from "@earendil-works/chord/sqlite";`,
  "export type": `export type { SqliteStorage } from "@earendil-works/pi-durable";`,
};
for (const [form, source] of Object.entries(TYPE_ONLY)) {
  test(`the guard takes no driver from ${form}`, () => {
    assert.deepEqual(driversIn(source), [], source);
  });
}

test("the store holds the SQL: its SQLite adapter and its schema", () => {
  const inStore = withSql.filter((file) => file.startsWith(STORE));
  for (const file of [`${STORE}schema.ts`, `${STORE}sqlite/store.ts`]) assert.ok(inStore.includes(file), `${file} holds the store's SQL (found: ${JSON.stringify(inStore)})`);
});

test("no SQL or PRAGMA outside the store, but for today's files on the list", () => {
  const outside = withSql.filter((file) => !file.startsWith(STORE));
  assert.deepEqual(outside.filter((file) => !TODAY.includes(file) && !READ_ONLY.includes(file) && !COPIES.includes(file) && !IMAGES.includes(file) && !PLACED.includes(file) && !IN_COMPUTER.includes(file)), [], "SQL outside packages/serve/src/store/: move it behind the Store interface");
});

test("a copier outside the store opens its databases read-only, takes node:sqlite alone, and runs only the check, the count and the copy", () => {
  for (const file of COPIES) {
    const source = readFileSync(join(ROOT, file), "utf8");
    const sql = sqlStringsIn(source, file);
    assert.ok(sql.length > 0, `${file} holds no SQL now: take it off COPIES`);
    for (const text of sql) assert.match(text, COPY_SQL, `${file}: ${text}`);
    assert.deepEqual(driversIn(source, file), ["node:sqlite"], file);
    assert.ok((source.match(/new DatabaseSync\(/g) ?? []).length > 0, `${file} opens no database now: take it off COPIES`);
    assert.equal((source.match(/new DatabaseSync\(/g) ?? []).length, (source.match(/new DatabaseSync\([^)]*\{\s*readOnly:\s*true\s*\}\)/g) ?? []).length, `${file}: node:sqlite opened read-only`);
  }
  // Anything else it might run is a change to a database: refused.
  for (const text of ["PRAGMA journal_mode = WAL", "VACUUM", "VACUUM INTO ?; DELETE FROM threads", "PRAGMA integrity_check; DROP TABLE threads", 'SELECT count(*) AS n FROM "${…}"; DELETE FROM threads', "SELECT seq FROM sqlite_sequence; UPDATE sqlite_sequence SET seq = 0", 'SELECT count(*) AS n FROM ${…}']) assert.equal(COPY_SQL.test(text), false, text);
});

test("a file that writes another program's database afresh takes node:sqlite alone, and touches its database on its listed lines alone", () => {
  for (const file of PLACED) {
    const source = readFileSync(join(ROOT, file), "utf8");
    assert.deepEqual(driversIn(source, file), ["node:sqlite"], file);
    assert.deepEqual(databaseLines(source), PLACED_LINES, file);
    // Another statement, another table, another file: each is a line that is not listed.
    for (const [from, to] of [
      ['db.exec("PRAGMA user_version = 1");', `db.exec("PRAGMA user_version = 1");\n    db.exec("ATTACH DATABASE 'store.db' AS s");`],
      ['"cursorDiskKV"]', '"cursorDiskKV", "runs"]'],
      ["new DatabaseSync(file)", 'new DatabaseSync(join(host, "store.db"))'],
    ]) {
      const changed = source.replace(from, () => to);
      assert.notEqual(changed, source, from);
      assert.notDeepEqual(databaseLines(changed), PLACED_LINES, to);
    }
  }
});

test("a reader of an image in memory opens no file, read-only, takes node:sqlite alone, and only SELECTs", () => {
  for (const file of IMAGES) assert.equal(imageReaderProblem(readFileSync(join(ROOT, file), "utf8"), file), undefined, file);
  const reader = (open, sql = "SELECT idx FROM steps") => `import { DatabaseSync } from "node:sqlite";\nconst db = ${open};\ndb.deserialize(bytes);\ndb.prepare("${sql}").all();`;
  assert.equal(imageReaderProblem(reader(`new DatabaseSync(":memory:", { readOnly: true })`), "ok.ts"), undefined);
  // A file opened, a writable connection, or a write: refused.
  assert.match(imageReaderProblem(reader(`new DatabaseSync(path, { readOnly: true })`), "file.ts"), /no read-only connection of no file/);
  assert.match(imageReaderProblem(reader(`new DatabaseSync(":memory:")`), "writable.ts"), /no read-only connection of no file/);
  assert.match(imageReaderProblem(reader(`new DatabaseSync(":memory:", { readOnly: true })`, "DELETE FROM steps"), "write.ts"), /runs DELETE/);
  assert.match(imageReaderProblem(`import { DatabaseSync } from "node:sqlite";\nconst db = new DatabaseSync(":memory:", { readOnly: true });\ndb.prepare("SELECT 1").all();`, "nobytes.ts"), /no image/);
});

test("a read-only reader outside the store opens its database read-only and only SELECTs", () => {
  for (const file of READ_ONLY) {
    const source = readFileSync(join(ROOT, file), "utf8");
    const sql = sqlStringsIn(source, file);
    assert.ok(sql.length > 0, `${file} holds no SQL now: take it off READ_ONLY`);
    for (const text of sql) {
      if (BUSY_TIMEOUT.test(text)) continue;
      assert.match(text, /^\s*SELECT\b/i, `${file}: ${text}`);
      assert.doesNotMatch(text, WRITES, `${file}: ${text}`);
    }
    // Both openers it may take (node:sqlite's, bun:sqlite's), each read-only.
    assert.doesNotMatch(source, /readOnly:\s*false|readonly:\s*false/, file);
    assert.equal((source.match(/new DatabaseSync\(/g) ?? []).length, (source.match(/new DatabaseSync\([^)]*\{\s*readOnly:\s*true\b[^)}]*\}\)/g) ?? []).length, `${file}: node:sqlite opened read-only`);
    // bun:sqlite takes a URI (file:…?immutable=1) only with SQLite's open flags: those named, read-only and URI alone.
    const flags = source.match(/new Database\([^)]*,\s*SQLITE_OPEN_READONLY \| SQLITE_OPEN_URI\)/g) ?? [];
    if (flags.length) assert.ok(/const SQLITE_OPEN_READONLY = 0x01;/.test(source) && /const SQLITE_OPEN_URI = 0x40;/.test(source), `${file}: SQLite's read-only and URI flags, as SQLite numbers them`);
    assert.equal((source.match(/new Database\(/g) ?? []).length, (source.match(/new Database\([^)]*\{\s*readonly:\s*true\s*\}\)/g) ?? []).length + flags.length, `${file}: bun:sqlite opened read-only`);
  }
});

test("a read-only reader waits on a lock, and its open says so: node:sqlite's timeout, bun:sqlite's busy_timeout", () => {
  for (const file of READ_ONLY) {
    const source = readFileSync(join(ROOT, file), "utf8");
    assert.match(source, /new DatabaseSync\([^)]*\{\s*readOnly:\s*true,\s*timeout:/, `${file}: node:sqlite waits`);
    assert.ok(sqlStringsIn(source, file).some((text) => BUSY_TIMEOUT.test(text)), `${file}: bun:sqlite waits`);
  }
  // The pragma it may run is that one alone: any other is a write to its connection.
  for (const text of ["PRAGMA journal_mode = WAL", "PRAGMA busy_timeout = 5000; DELETE FROM session", "PRAGMA writable_schema = 1"]) assert.equal(BUSY_TIMEOUT.test(text), false, text);
});

test("the guard sees a write in a read-only reader's SQL", () => {
  assert.deepEqual(sqlStringsIn(`db.all("UPDATE session SET title = ? WHERE id = ?");`).filter((text) => !/^\s*SELECT\b/i.test(text) || WRITES.test(text)).length, 1);
});

test("a file whose SQL runs in a computer takes no SQLite driver, and still holds SQL", () => {
  for (const file of IN_COMPUTER) {
    const source = readFileSync(join(ROOT, file), "utf8");
    assert.ok(sqlIn(source, file), `${file} holds no SQL now: take it off IN_COMPUTER`);
    assert.deepEqual(driversIn(source, file), [], `${file} takes a SQLite driver, so agentrun opens a database there`);
  }
});

test("the list only shrinks: a listed file with no SQL left is taken off it", () => {
  assert.deepEqual(TODAY.filter((file) => !withSql.includes(file)), [], "these hold no SQL now: take them off TODAY");
});

const withDriver = roots.flatMap(sources).filter((file) => driversIn(readFileSync(join(ROOT, file), "utf8"), file).length > 0);
/** The files outside the store that took a SQLite driver when the guard began reading imports. Each goes at the cutover;
 *  the list only shrinks. */
const TODAY_DRIVER = [
  "packages/serve/src/server-lock.ts",
];

test("no SQLite driver taken outside the store, but for today's files on the list and the read-only readers", () => {
  const outside = withDriver.filter((file) => !file.startsWith(STORE));
  assert.deepEqual(outside.filter((file) => !TODAY_DRIVER.includes(file) && !READ_ONLY.includes(file) && !COPIES.includes(file) && !IMAGES.includes(file) && !PLACED.includes(file)), [], "a SQLite driver taken outside packages/serve/src/store/: go through the Store interface");
});

test("a read-only reader takes the drivers it opens read-only, each seen however it names the module", () => {
  // OpenCode's and Cursor's readers name node:sqlite and bun:sqlite through consts (a Bun build bundles node:sqlite as missing).
  assert.deepEqual(driversIn(readFileSync(join(ROOT, "packages/import/src/readers/opencode.ts"), "utf8"), "opencode.ts"), ["bun:sqlite", "node:sqlite"]);
  assert.deepEqual(driversIn(readFileSync(join(ROOT, "packages/import/src/readers/cursor.ts"), "utf8"), "cursor.ts"), ["bun:sqlite", "node:sqlite"]);
  assert.deepEqual(READ_ONLY.filter((file) => !withDriver.includes(file)), [], "a read-only reader that takes no driver now holds no database: take it off READ_ONLY");
});

test("the driver list only shrinks: a listed file that takes no driver is taken off it", () => {
  assert.deepEqual(TODAY_DRIVER.filter((file) => !withDriver.includes(file)), [], "these take no driver now: take them off TODAY_DRIVER");
});

const withFile = roots.flatMap(sources).filter((file) => SQLITE_FILE.test(readFileSync(join(ROOT, file), "utf8")));

test("the store names its own file: its SQLite adapter picks it in the data directory", () => {
  assert.ok(withFile.includes(`${STORE}sqlite/store.ts`), `${STORE}sqlite/store.ts names the store's file (found: ${JSON.stringify(withFile.filter((file) => file.startsWith(STORE)))})`);
});

test("no .sqlite file named outside the store, but for today's files on the list", () => {
  const outside = withFile.filter((file) => !file.startsWith(STORE));
  assert.deepEqual(outside.filter((file) => !TODAY_FILE.includes(file) && !COPIES.includes(file) && !PLACED.includes(file)), [], "a .sqlite file named outside packages/serve/src/store/: pass the data directory to openSqliteStore instead");
});

test("the file list only shrinks: a listed file that names no .sqlite file is taken off it", () => {
  assert.deepEqual(TODAY_FILE.filter((file) => !withFile.includes(file)), [], "these name no .sqlite file now: take them off TODAY_FILE");
});
