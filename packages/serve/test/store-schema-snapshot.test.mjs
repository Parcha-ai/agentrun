import assert from "node:assert/strict";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";
import { postgresOnly } from "./store-target.mjs";
import { catalogAt, loadSnapshot, withFreshSqlite } from "./store-schema-snapshot-support.mjs";
import { expectedPostgres } from "./store-schema-known-differences.mjs";
import { normalizeCatalog } from "./store-schema-normalizer.mjs";

test("the fresh SQLite catalog matches the store schema snapshot", async () => {
  assert.deepEqual(await withFreshSqlite(catalogAt), await loadSnapshot());
});

test("the fresh PostgreSQL catalog matches the store schema snapshot", postgresOnly("fresh PostgreSQL catalog"), async (t) => {
  const { file } = await storeOn(t);
  assert.deepEqual(await catalogAt(file), expectedPostgres(await loadSnapshot()));
});

test("catalog normalization preserves the null guard, literal text, and index bounds", () => {
  const catalog = (dialect, { check, range, predicate, defaultValue, nullable = true }) => normalizeCatalog({ example: {
    columns: { payload: { type: "text", nullable, default: defaultValue, collation: dialect === "sqlite" ? null : "C" } },
    primaryKey: [], foreignKeys: [], checks: [check, range],
    indexes: { bounded: { keys: ["score"], unique: false, predicate } },
  } }, dialect).example;
  const sqlite = {
    check: "payload IS NULL OR json_valid(payload)", range: "score BETWEEN 1 AND 10",
    predicate: "score < 10", defaultValue: "'value :: text'",
  };
  const postgres = {
    check: "((payload IS NULL) OR ((payload)::json IS NOT NULL))",
    range: "((score >= 1) AND (score <= 10))", predicate: "(score < (10)::bigint)", defaultValue: "'value :: text'::text",
  };
  const expected = catalog("sqlite", sqlite);
  assert.deepEqual(catalog("postgres", postgres), expected);
  assert.equal(expected.columns.payload.default, "'value :: text'");
  assert.ok(expected.checks.includes("( payload is null or json_valid ( payload ) )"));
  const withoutNullGuard = { ...postgres, check: "(payload)::json IS NOT NULL" };
  assert.notDeepEqual(catalog("postgres", withoutNullGuard).checks, expected.checks);
  assert.deepEqual(catalog("postgres", { ...withoutNullGuard, nullable: false }), catalog("sqlite", { ...sqlite, nullable: false }));
  assert.notDeepEqual(catalog("postgres", { ...postgres, range: "score >= 1 AND score < 10" }).checks, expected.checks);
  assert.notDeepEqual(catalog("postgres", { ...postgres, predicate: "score <= 10" }).indexes, expected.indexes);
});
