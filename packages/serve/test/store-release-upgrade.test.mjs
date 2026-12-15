import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openSqliteStore } from "../dist/store/index.js";
import { runTimeline } from "../dist/store-reads/journal.js";
import { viewOverStore } from "../dist/store-view.js";
import { catalogAt, loadSnapshot, withFreshSqlite } from "./store-schema-snapshot-support.mjs";
import { raw, sqliteOnly } from "./store-target.mjs";

const clock = Date.UTC(2026, 0, 5, 12);
const fixture = (version) => new URL(`./store-fixtures/store-v${version}.sql`, import.meta.url);
const deps = { origin: "https://runs.example.test", serverSecrets: () => [], now: () => clock };
const answer = "The fixture was read.";
const states = {
  backoff: "running", cancelled: "stopped", claimed: "running", "cli-interrupted": "stopped",
  completed: "ended", "completed-workflow": "ended", "end-retry": "running", escalated: "ended",
  failed: "failed", "held-person": "running", imported: "ended", learning: "queued", native: "queued",
  "native-busy": "parked", "parked-approval": "parked", "parked-budget": "parked", "parked-pause": "parked",
  "parked-question": "parked", "person-stopped": "stopped", purged: "ended", queued: "queued",
  reopened: "running", workflow: "queued",
};
const outcomes = { cancelled: "cancelled", "cli-interrupted": "stopped", completed: "completed",
  "completed-workflow": "completed", escalated: "escalated", "person-stopped": "stopped", purged: "completed" };
const waits = { "held-person": "browser", "parked-approval": "approval", "parked-budget": "budget", "parked-question": "question" };

for (const version of ["0.1.0-beta.230", "0.1.0-beta.363"]) {
  test(`SQLite ${version} upgrades to the current schema and its runs can still be read`, sqliteOnly("released SQLite store"), async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "store-release-upgrade-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, "store.sqlite");
    const before = await raw(file);
    let settings;
    try {
      await before.exec(await readFile(fixture(version), "utf8"));
      const ids = await before.all("SELECT id FROM runs ORDER BY id");
      assert.deepEqual(ids.map(({ id }) => id), Object.keys(states).map((name) => `run-${name}`));
      settings = await before.all("SELECT key, value FROM settings ORDER BY key");
    } finally {
      await before.close();
    }

    const store = await openSqliteStore({ file, role: "server", now: () => clock });
    try {
      assert.equal(await store.runs.fetchScope("run-queued"), null);
      const claims = await store.runs.claimsOf("fixture-runner");
      assert.deepEqual(claims.map(({ runId }) => runId).sort(), ["run-claimed", "run-held-person"]);
      for (const [name, state] of Object.entries(states)) {
        const id = `run-${name}`;
        const row = await store.runs.get(id);
        assert.equal(row?.state, state, id);
        assert.equal(row.outcome, outcomes[name] ?? null, id);
        if (name === "purged") {
          assert.equal(row.purgedAt, clock, id);
        } else {
          const view = await viewOverStore(store, id, deps);
          assert.ok(view, id);
          if (name in waits) assert.equal(view.pending?.kind, waits[name], id);
          if (name === "completed-workflow") assert.deepEqual(view.result?.output, { answer }, id);
          if (name === "imported") {
            assert.equal(view.result?.final_answer, answer, id);
            const timeline = await runTimeline(store, id, BACKGROUND_CONTEXT);
            assert.equal(timeline.find((entry) => entry.kind === "final_answer")?.text, answer, id);
          }
          if (name === "native") {
            assert.equal(view.native?.runtime, "claude-code", id);
            assert.equal(view.native?.project, "/fixture/project", id);
            assert.deepEqual(view.native?.selector, { kind: "project" }, id);
          }
        }
      }
      for (const name of ["backoff", "end-retry"]) {
        assert.equal((await store.runs.get(`run-${name}`)).backoffUntil, clock + 60_000, name);
      }
      assert.equal((await store.runs.get("run-native-busy")).wakeAt, clock + 60_000);
      for (const [name, kind, takenAt] of [["cancelled", "cancel", clock], ["end-retry", "stop", null],
        ["person-stopped", "stop", clock], ["reopened", "steer", null]]) {
        const commands = await store.commands(`run-${name}`, 0);
        assert.deepEqual(commands.map((row) => [row.kind, row.takenAt]), [[kind, takenAt]], name);
      }
      assert.deepEqual(await store.commands("run-cli-interrupted", 0), []);
      assert.deepEqual(await store.settings.get("tool-settings"), { web_search: { provider: "off" } });
      for (const { key, value } of settings) assert.deepEqual(await store.settings.get(key), JSON.parse(value), key);
    } finally {
      await store.close();
    }
    assert.deepEqual(await catalogAt(file), await loadSnapshot());
    await checkRuns(file, true);
  });
}

test("a fresh SQLite store publishes run changes and advances both listing marks", sqliteOnly("run triggers"), () =>
  withFreshSqlite((file) => checkRuns(file, false)));

function probe(db) {
  db.exec("SAVEPOINT probe");
  try {
    db.exec(`INSERT INTO runs (id, agent_id, revision_id, state, started_at)
      VALUES ('probe', 'a', 'r', 'queued', 1), ('audit.probe', 'a', 'r', 'running', 1)`);
    const mark = (id) => db.prepare("SELECT list_mark FROM runs WHERE id = ?").get(id).list_mark;
    const parent = mark("probe");
    const child = mark("audit.probe");
    db.exec("UPDATE runs SET summary = 'visible' WHERE id = 'audit.probe'");
    assert.equal(mark("audit.probe"), child + 1, "runs_list_moved");
    assert.equal(mark("probe"), parent + 1, "runs_list_parent");
    db.exec("UPDATE runs SET state = 'parked' WHERE id = 'probe'");
    assert.deepEqual(db.prepare("SELECT * FROM run_changes WHERE run_id IN ('probe','audit.probe')").all().map(({ seq, ...row }) => row),
      [{ run_id: "probe", state: "parked", ended_at: null, epoch: 0, runner: null }], "runs_changed");
  } finally {
    db.exec("ROLLBACK TO probe; RELEASE probe");
  }
}

async function checkRuns(file, rebuild) {
  const expected = (await loadSnapshot()).runs;
  assert.equal(Object.keys(expected.indexes).length, 10);
  assert.deepEqual(expected.triggers, ["runs_changed", "runs_list_moved", "runs_list_parent"]);
  const db = new DatabaseSync(file, { enableForeignKeyConstraints: false });
  try {
    probe(db);
    if (!rebuild) return;
    // Rehearse a table copy on the disposable upgrade. Leave references from other tables pointing at runs.
    const objects = db.prepare("SELECT name, sql FROM sqlite_schema WHERE tbl_name = 'runs' AND sql IS NOT NULL").all();
    const ddl = (name) => objects.find((object) => object.name === name).sql;
    db.exec(`PRAGMA legacy_alter_table = ON;
      ALTER TABLE runs RENAME TO old_runs;
      ${ddl("runs")};
      INSERT INTO runs SELECT * FROM old_runs;
      DROP TABLE old_runs;`);
    for (const { name, sql } of objects) if (name !== "runs") db.exec(sql);
    const compare = async () => assert.deepEqual((await catalogAt(file)).runs, expected);
    await compare();
    probe(db);
    db.exec("DROP INDEX runs_listing_live; CREATE INDEX runs_listing_live ON runs (started_at)");
    await assert.rejects(compare, assert.AssertionError);
    db.exec(`DROP INDEX runs_listing_live; ${ddl("runs_listing_live")}; DROP TRIGGER runs_changed`);
    await assert.rejects(compare, assert.AssertionError);
    db.exec("CREATE TRIGGER runs_changed AFTER UPDATE ON runs BEGIN SELECT 1; END");
    await compare();
    assert.throws(() => probe(db), /runs_changed/);
  } finally {
    db.close();
  }
}
