import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openSqliteStore } from "../dist/store/index.js";
import { sqliteOnly } from "./store-target.mjs";

const fixture = new URL("./store-fixtures/store-v0.1.0-beta.230.sql", import.meta.url);
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

function oldStore(t) {
  const dir = mkdtempSync(join(tmpdir(), "upgrade-copy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "store.sqlite");
  const db = new DatabaseSync(file);
  try { db.exec(readFileSync(fixture, "utf8")); }
  finally { db.close(); }
  return { dir, file, backup: join(dir, "backups", `pre-${version}.db`) };
}

test("a server opening a released SQLite store leaves a pre-upgrade copy", sqliteOnly("the SQLite upgrade"), async (t) => {
  const { dir, backup } = oldStore(t);
  await (await openSqliteStore({ dataDir: dir })).close();
  assert.ok(existsSync(backup), "the server publishes the beta.230 store before upgrading it");
});
