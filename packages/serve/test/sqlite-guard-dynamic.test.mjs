// Keep this file free of static imports of node:sqlite and support.mjs. The store must open before the test
// first loads the guarded class, as it can when a test imports SQLite inside a helper.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openSqliteStore } from "../dist/store/sqlite/store.js";

test("a late import of SQLite still guards an already open store", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "guard-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "store.sqlite");
  const store = await openSqliteStore({ file });
  try {
    const { DatabaseSync } = await import("node:sqlite");
    assert.throws(() => new DatabaseSync(file).close(), /raw\(\) \(store-target\.mjs\)/);
  } finally {
    await store.close();
  }
});
