import assert from "node:assert/strict";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";
import { postgresOnly } from "./store-target.mjs";
import { catalogAt, loadSnapshot, withFreshSqlite } from "./store-schema-snapshot-support.mjs";
import { expectedPostgres } from "./store-schema-known-differences.mjs";

test("the fresh SQLite catalog matches the store schema snapshot", async () => {
  assert.deepEqual(await withFreshSqlite(catalogAt), await loadSnapshot());
});

test("the fresh PostgreSQL catalog matches the store schema snapshot", postgresOnly("fresh PostgreSQL catalog"), async (t) => {
  const { file } = await storeOn(t);
  assert.deepEqual(await catalogAt(file), expectedPostgres(await loadSnapshot()));
});
