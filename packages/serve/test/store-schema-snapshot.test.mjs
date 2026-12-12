import assert from "node:assert/strict";
import { test } from "node:test";
import { SQLITE } from "../dist/store/dialect.js";
import { postgresDialect } from "../dist/store/postgres/dialect.js";
import { storeOn } from "./store-helpers.mjs";
import { postgresOnly } from "./store-target.mjs";
import { catalogAt, loadSnapshot, withFreshSqlite } from "./store-schema-snapshot-support.mjs";
import { expectedPostgres, INTENDED_DIFFERENCES, KNOWN_DIFFERENCES } from "./store-schema-known-differences.mjs";
import { normalizeCatalog } from "./store-schema-normalizer.mjs";

test("the fresh SQLite catalog matches the store schema snapshot", async () => {
  assert.deepEqual(await withFreshSqlite(catalogAt), await loadSnapshot());
});

test("the fresh PostgreSQL catalog matches the store schema snapshot", postgresOnly("fresh PostgreSQL catalog"), async (t) => {
  const { file } = await storeOn(t);
  assert.deepEqual(await catalogAt(file), expectedPostgres(await loadSnapshot()));
});

// Moving a difference between lists leaves both catalogs unchanged. Check
// membership separately so a stale entry cannot survive on catalog parity alone.
function labeledPaths(entries) {
  return entries.map(({ label, path }) => [label, path]).sort();
}

test("known differences contain only the outstanding learning checks", () => {
  assert.deepEqual(labeledPaths(KNOWN_DIFFERENCES), [
    ["D6", "learning_items.checks"],
    ["D7", "learning_items.checks"],
    ["D8", "learning_saves.checks"],
  ]);
});

test("intended differences identify refusal collations, runner widths, journal index and firing tie key", () => {
  assert.deepEqual(labeledPaths(INTENDED_DIFFERENCES), [
    ["D1", "minted_tokens.columns.refused.collation"],
    ["D10", "trigger_firings.columns.ord"],
    ["D2", "runners.columns.refused.collation"],
    ["D3", "runners.columns.port.type"],
    ["D4", "runners.columns.slots.type"],
    ["D5", "runners.columns.knows.type"],
    ["D9", "pi_entries.indexes.pi_entries_by_commit"],
  ]);
  for (const entry of INTENDED_DIFFERENCES) {
    assert.ok(entry.reason.trim(), entry.path);
    if (entry.path.startsWith("runners.") && entry.path.endsWith(".type")) {
      assert.ok(entry.domain.trim(), entry.path);
      assert.ok(entry.enforcement.trim(), entry.path);
    }
  }
});

// Check the projection even in a SQLite-only run. The two fresh-catalog
// tests above separately compare each engine with its side of this contract.
for (const table of ["minted_tokens", "runners"]) {
  test(`${table}.refused uses binary collation on SQLite and default collation on PostgreSQL`, async () => {
    const sqlite = await loadSnapshot();
    const postgres = expectedPostgres(sqlite);
    const column = { type: "text", nullable: true, default: null };
    assert.deepEqual(sqlite[table].columns.refused, { ...column, collation: "binary" });
    assert.deepEqual(postgres[table].columns.refused, { ...column, collation: "default" });
  });
}

for (const field of ["port", "slots", "knows"]) {
  test(`the runner ${field} column is nullable int64 on SQLite and nullable int32 on PostgreSQL`, async () => {
    const sqlite = await loadSnapshot();
    const postgres = expectedPostgres(sqlite);
    const column = { nullable: true, default: null, collation: null };
    assert.deepEqual(sqlite.runners.columns[field], { ...column, type: "int64" });
    assert.deepEqual(postgres.runners.columns[field], { ...column, type: "int32" });
  });
}

test("only PostgreSQL has the full, non-unique journal index by run and commit", async () => {
  const sqlite = await loadSnapshot();
  const postgres = expectedPostgres(sqlite);
  assert.equal(Object.hasOwn(sqlite.pi_entries.indexes, "pi_entries_by_commit"), false);
  assert.deepEqual(postgres.pi_entries.indexes.pi_entries_by_commit, {
    keys: ["run_id", "commit_seq"],
    unique: false,
    predicate: null,
  });
});

test("firing ties use SQLite's implicit rowid and PostgreSQL's generated ord", async () => {
  const sqlite = await loadSnapshot();
  const postgres = expectedPostgres(sqlite);
  const columns = sqlite.trigger_firings.columns;
  assert.equal(Object.hasOwn(columns, "ord"), false);
  assert.equal(Object.hasOwn(columns, "rowid"), false);
  const { tieKey } = INTENDED_DIFFERENCES.find(({ label }) => label === "D10");
  assert.deepEqual(tieKey, { sqlite: "rowid", postgres: "ord" });
  assert.equal(SQLITE.firingOrder, tieKey.sqlite);
  assert.equal(postgresDialect("fixture").firingOrder, tieKey.postgres);
  assert.deepEqual(postgres.trigger_firings.columns.ord, {
    type: "int64",
    nullable: false,
    default: "generated always as identity",
    collation: null,
  });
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
