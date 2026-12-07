import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { migrate, migrationsIn, openPostgresStore } from "../dist/store/index.js";
import { runTimeline } from "../dist/store-reads/journal.js";
import { viewOverStore } from "../dist/store-view.js";
import { fixtureTime } from "./store-fixtures/seed-release-store.mjs";
import { expectedPostgres } from "./store-schema-known-differences.mjs";
import { catalogAt, loadSnapshot } from "./store-schema-snapshot-support.mjs";
import { client, dropSchema, freshSchema, PG_URL, postgresOnly, raw } from "./store-target.mjs";

const deps = { origin: "https://runs.example.test", serverSecrets: () => [], now: () => fixtureTime };
const answer = "The fixture was read.";
const waits = {
  "run-held-person": "browser",
  "run-parked-approval": "approval",
  "run-parked-budget": "budget",
  "run-parked-question": "question",
};

for (const [version, beforeVersion] of [["0.1.0-beta.230", 38], ["0.1.0-beta.363", 40]]) {
  test(`Postgres ${version} upgrades to the current schema and its runs can still be read`, postgresOnly("released Postgres store"), async (t) => {
    const fixture = new URL(`./store-fixtures/store-postgres-v${version}.sql`, import.meta.url);
    const dump = await readFile(fixture, "utf8");
    const schema = await freshSchema();
    t.after(() => dropSchema(schema));
    const place = `pg:${schema}`;
    const before = await raw(place);
    let rows;
    let settings;
    try {
      await before.exec(dump.replaceAll("agentrun_release_fixture", schema));
      assert.equal((await before.get(`SELECT max(version) AS version FROM ${schema}.schema_migrations`)).version, beforeVersion);
      rows = await before.all(`SELECT id, state, outcome, purged_at FROM ${schema}.runs ORDER BY id`);
      settings = await before.all(`SELECT key, value FROM ${schema}.settings ORDER BY key`);
    } finally {
      await before.close();
    }
    assert.equal(rows.length, 23, "all seeded runs are in the dump");

    const warnings = [];
    const store = await openPostgresStore({ url: PG_URL, schema, role: "server", testClock: () => fixtureTime, warn: (message) => warnings.push(message) });
    try {
      assert.deepEqual(warnings, beforeVersion === 38 ? [
        `the Postgres schema ${schema} is at migration 38 and is applying runner-breaking migrations 0039_agent_panes.sql: a runner from an earlier release can't use the store after this. To go back, restore a backup taken before this upgrade.`,
      ] : []);
      assert.equal((await store.schemaState()).version, migrationsIn().at(-1).version);
      assert.equal(await store.runs.fetchScope("run-queued"), null);
      const claims = await store.runs.claimsOf("fixture-runner");
      assert.deepEqual(claims.map(({ runId }) => runId).sort(), ["run-claimed", "run-held-person"]);
      for (const { id, state, outcome, purged_at: purgedAt } of rows) {
        const row = await store.runs.get(id);
        assert.equal(row?.state, state, id);
        assert.equal(row.outcome, outcome, id);
        if (purgedAt !== null) {
          assert.equal(row.purgedAt, fixtureTime, id);
          continue;
        }
        const view = await viewOverStore(store, id, deps);
        assert.ok(view, id);
        if (id in waits) assert.equal(view.pending?.kind, waits[id], id);
        if (id === "run-completed-workflow") assert.deepEqual(view.result?.output, { answer }, id);
        if (id === "run-imported") {
          assert.equal(view.result?.final_answer, answer, id);
          const timeline = await runTimeline(store, id, BACKGROUND_CONTEXT);
          assert.equal(timeline.find((entry) => entry.kind === "final_answer")?.text, answer, id);
        }
        if (id === "run-native") {
          assert.equal(view.native?.runtime, "claude-code", id);
          assert.equal(view.native?.project, "/fixture/project", id);
          assert.deepEqual(view.native?.selector, { kind: "project" }, id);
        }
      }
      for (const { key, value } of settings) assert.deepEqual(await store.settings.get(key), JSON.parse(value), key);
    } finally {
      await store.close();
    }
    assert.deepEqual(await catalogAt(place), expectedPostgres(await loadSnapshot()));
  });
}

test("fresh and additive-only Postgres store opens stay quiet", postgresOnly("Postgres migration notice"), async (t) => {
  const fresh = await freshSchema();
  const additive = await freshSchema();
  t.after(() => Promise.all([dropSchema(fresh), dropSchema(additive)]));
  const migrations = migrationsIn();
  const before = await client(additive);
  try {
    assert.equal(await migrate(before, additive, fixtureTime, migrations.slice(0, 39)), 39);
  } finally {
    await before.end();
  }
  for (const schema of [fresh, additive]) {
    const warnings = [];
    const store = await openPostgresStore({ url: PG_URL, schema, warn: (message) => warnings.push(message) });
    try {
      assert.deepEqual(warnings, []);
      assert.equal((await store.schemaState()).version, migrations.at(-1).version);
    } finally {
      await store.close();
    }
  }
});
