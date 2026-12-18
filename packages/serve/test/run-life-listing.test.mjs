// The listing can settle from the stored row even when the read state has another name. Exercise the
// backfill on a release store and the live triggers on that same store after upgrade.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openPostgresStore, openSqliteStore } from "../dist/store/index.js";
import { loadPostgresFixture, loadSqliteFixture } from "./store-fixtures/load-release-store.mjs";
import { dropSchema, freshSchema, onPostgres, PG_URL, raw } from "./store-target.mjs";

// Each row gives the four list_status values for a state and outcome in the order below.
// NULL leaves the decision to the listing builder. In particular, a stopped local agentic
// turn can continue, and an escalation lists as completed.
const origins = [
  ["agentic", "local"],
  ["agentic", "imported"],
  ["workflow", "local"],
  ["workflow", "imported"],
];

const listings = [
  ["queued", null, null, null, null, null],
  ["queued", "completed", null, null, null, null],
  ["queued", "escalated", null, null, null, null],
  ["queued", "stopped", null, null, null, null],
  ["queued", "cancelled", null, null, null, null],
  ["running", null, null, null, null, null],
  ["running", "completed", null, null, null, null],
  ["running", "escalated", null, null, null, null],
  ["running", "stopped", null, null, null, null],
  ["running", "cancelled", null, null, null, null],
  ["parked", null, null, null, null, null],
  ["parked", "completed", null, null, null, null],
  ["parked", "escalated", null, null, null, null],
  ["parked", "stopped", null, null, null, null],
  ["parked", "cancelled", null, null, null, null],
  ["ended", null, "completed", "completed", "completed", "completed"],
  ["ended", "completed", "completed", "completed", "completed", "completed"],
  ["ended", "escalated", "completed", "completed", "completed", "completed"],
  ["ended", "stopped", "completed", "completed", "completed", "completed"],
  ["ended", "cancelled", "completed", "completed", "completed", "completed"],
  ["stopped", null, "cancelled", "cancelled", "cancelled", "cancelled"],
  ["stopped", "completed", "cancelled", "cancelled", "cancelled", "cancelled"],
  ["stopped", "escalated", "cancelled", "cancelled", "cancelled", "cancelled"],
  ["stopped", "stopped", null, "cancelled", "cancelled", "cancelled"],
  ["stopped", "cancelled", "cancelled", "cancelled", "cancelled", "cancelled"],
  ["failed", null, "failed", "failed", "failed", "failed"],
  ["failed", "completed", "failed", "failed", "failed", "failed"],
  ["failed", "escalated", "failed", "failed", "failed", "failed"],
  ["failed", "stopped", "failed", "failed", "failed", "failed"],
  ["failed", "cancelled", "failed", "failed", "failed", "failed"],
];

const cases = listings.flatMap(([state, outcome, ...statuses]) =>
  origins.map(([kind, origin], i) => ({
    id: ["life", state, outcome ?? "null", kind, origin].join("-"),
    state, outcome, kind, origin, status: statuses[i],
  })),
);

async function seed(db) {
  // Both release fixtures already have the agent old and its agentic revision rev-old.
  await db.run(
    "INSERT INTO revisions (id, agent_id, kind, body, created_at) VALUES ('rev-flow', 'old', 'workflow', ?, ?)",
    JSON.stringify({ workflow: { name: "w", nodes: [] } }), 1,
  );
  const values = cases.map(({ id, state, outcome, kind, origin }) => [
    id, kind === "agentic" ? "rev-old" : "rev-flow", state, outcome,
    origin === "imported" ? JSON.stringify({ source: "claude-code", session: id }) : null,
  ]);
  const slots = values.map(() => "(?, 'old', ?, ?, ?, ?, 1)").join(", ");
  const result = await db.run(
    `INSERT INTO runs (id, agent_id, revision_id, state, outcome, imported_from, started_at) VALUES ${slots}`,
    ...values.flat(),
  );
  assert.equal(result.changes, 120);
}

async function checkListings(db, phase) {
  const stored = await db.all(
    `SELECT r.id, r.state, r.outcome, r.imported_from, v.kind, r.list_status, r.list_mark
     FROM runs r JOIN revisions v ON v.id = r.revision_id WHERE r.id LIKE 'life-%'`,
  );
  const byId = new Map(stored.map((row) => [row.id, row]));
  assert.equal(byId.size, 120, phase);
  for (const { id, state, outcome, kind, origin, status } of cases) {
    const row = byId.get(id);
    assert.ok(row, id);
    assert.deepEqual([row.state, row.outcome, row.kind, row.imported_from !== null], [state, outcome, kind, origin === "imported"], id);
    assert.equal(row.list_status, status, `${phase} ${id}`);
  }
  return byId;
}

async function checkUpgrade(place, open) {
  const before = await raw(place);
  try {
    const { schema_version } = await before.get("SELECT schema_version FROM store_meta");
    assert.equal(schema_version, onPostgres ? 16 : 11);
    await seed(before);
  } finally {
    await before.close();
  }
  const store = await open();
  try {
    const db = await raw(place);
    try {
      const backfill = await checkListings(db, "backfill");
      // Give every run a different state, then restore its original state. Each status must
      // change on the first write, even for the runs whose listing was initially NULL.
      await db.run("UPDATE runs SET state = CASE WHEN state = 'failed' THEN 'queued' ELSE 'failed' END WHERE id LIKE 'life-%'");
      const moved = await db.all("SELECT id, list_status FROM runs WHERE id LIKE 'life-%'");
      for (const row of moved) assert.notEqual(row.list_status, backfill.get(row.id).list_status, row.id);
      for (const state of new Set(cases.map((item) => item.state))) {
        const { changes } = await db.run("UPDATE runs SET state = ? WHERE id LIKE ?", state, `life-${state}-%`);
        assert.equal(changes, 20, state);
      }
      const live = await checkListings(db, "trigger");
      for (const [id, row] of live) assert.equal(row.list_mark, backfill.get(id).list_mark + 2, id);
    } finally {
      await db.close();
    }
  } finally {
    await store.close();
  }
}

test("run life listings agree for 120 rows on upgrade and after live writes", async (t) => {
  if (onPostgres) {
    const schema = await freshSchema();
    t.after(() => dropSchema(schema));
    const place = `pg:${schema}`;
    const db = await raw(place);
    try {
      await loadPostgresFixture(db.client, schema, "store-postgres-v0.1.0-beta.41.sql");
    } finally {
      await db.close();
    }
    await checkUpgrade(place, () => openPostgresStore({ url: PG_URL, schema }));
  } else {
    const dir = await mkdtemp(join(tmpdir(), "run-life-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, "store.sqlite");
    await loadSqliteFixture(file, "store-v0.1.0-beta.37-listing.sql");
    await checkUpgrade(file, () => openSqliteStore({ file }));
  }
});
