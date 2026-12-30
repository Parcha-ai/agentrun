// These strings came from the store before the predicates moved. Compare the statements at the
// connection boundary, including spacing, aliases, placeholder order and dialect-specific JSON reads.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SQLITE } from "../dist/store/dialect.js";
import { postgresDialect } from "../dist/store/postgres/dialect.js";
import { SCHEMA_VERSION, RUN_LISTING_DDL, SETTLED_LIST_STATUS, listingUpgrade } from "../dist/store/schema.js";
import { RunFinal } from "../dist/store/store.js";
import { refuseLeftovers } from "../dist/store/sqlite/run-patch.js";
import { SQLITE_UPGRADES, storeOver } from "../dist/store/sqlite/store.js";
import { agentWithRevision, storeOn, T0 } from "./store-helpers.mjs";
import { raw } from "./store-target.mjs";

const listing = `CASE
    WHEN state = 'ended' THEN 'completed'
    WHEN state = 'failed' THEN 'failed'
    WHEN state = 'stopped' AND (outcome IS NULL OR outcome <> 'stopped' OR imported_from IS NOT NULL
      OR (SELECT kind FROM revisions WHERE revisions.id = runs.revision_id) <> 'agentic') THEN 'cancelled'
    ELSE NULL END`;

test("SQLite emits the same listing indexes, triggers and upgrade backfill", () => {
  assert.equal(SCHEMA_VERSION, 20);
  assert.deepEqual([...SQLITE_UPGRADES], [11, 12, 13, 14, 15, 16, 17, 18, 19]);
  assert.equal(SETTLED_LIST_STATUS, listing);
  assert.deepEqual(RUN_LISTING_DDL, [
    `CREATE INDEX IF NOT EXISTS runs_listing_behind ON runs (started_at) WHERE listing_mark < list_mark`,
    `CREATE INDEX IF NOT EXISTS runs_listing_live ON runs (started_at) WHERE listing_live = 1`,
    `CREATE INDEX IF NOT EXISTS runs_listing_until ON runs (listing_until) WHERE listing_until IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS runs_by_list_status ON runs (list_status, started_at)`,
    `CREATE INDEX IF NOT EXISTS runs_listing_flagged ON runs (agent_id) WHERE listing_flags <> 0`,
    `CREATE INDEX IF NOT EXISTS learning_proposals_by_learning_run ON learning_proposals (learning_run_id) WHERE learning_run_id IS NOT NULL`,
    `CREATE TRIGGER IF NOT EXISTS runs_list_moved AFTER UPDATE OF state, epoch, runner, cost_usd, cost_upper_bound, metrics, summary, outcome, imported_from, sign_in_handed, labels, ended_at ON runs
    BEGIN
      UPDATE runs SET list_mark = list_mark + 1, list_status = CASE
    WHEN state = 'ended' THEN 'completed'
    WHEN state = 'failed' THEN 'failed'
    WHEN state = 'stopped' AND (outcome IS NULL OR outcome <> 'stopped' OR imported_from IS NOT NULL
      OR (SELECT kind FROM revisions WHERE revisions.id = runs.revision_id) <> 'agentic') THEN 'cancelled'
    ELSE NULL END WHERE id = NEW.id;
    END`,
    `CREATE TRIGGER IF NOT EXISTS runs_list_parent AFTER UPDATE OF list_mark ON runs
    WHEN substr(NEW.id, 1, 6) = 'audit.' OR EXISTS (SELECT 1 FROM learning_proposals WHERE learning_run_id = NEW.id)
    BEGIN
      UPDATE runs SET list_mark = list_mark + 1
        WHERE (substr(NEW.id, 1, 6) = 'audit.' AND id = substr(NEW.id, 7)) OR id IN (SELECT run_id FROM learning_proposals WHERE learning_run_id = NEW.id);
    END`,
    `CREATE TRIGGER IF NOT EXISTS commands_list_moved AFTER INSERT ON commands
    BEGIN
      UPDATE runs SET list_mark = list_mark + 1 WHERE id = NEW.run_id;
    END`,
    `CREATE TRIGGER IF NOT EXISTS commands_list_settled AFTER UPDATE OF taken_at, refused ON commands
    BEGIN
      UPDATE runs SET list_mark = list_mark + 1 WHERE id = NEW.run_id;
    END`,
    `CREATE TRIGGER IF NOT EXISTS learning_list_moved AFTER INSERT ON learning_proposals
    BEGIN
      UPDATE runs SET list_mark = list_mark + 1 WHERE id = NEW.run_id;
    END`,
    `CREATE TRIGGER IF NOT EXISTS learning_list_changed AFTER UPDATE ON learning_proposals
    BEGIN
      UPDATE runs SET list_mark = list_mark + 1 WHERE id = NEW.run_id;
    END`,
  ]);
  assert.equal(listingUpgrade(new Set()).at(-2), `UPDATE runs SET list_status = ${listing}`);
});

const active = `SELECT id, agent_id, revision_id, state, epoch, runner, claimed_until, wake_at, backoff_until, cost_usd, cost_upper_bound, metrics, summary, outcome, archived_at, imported_from, sign_in_handed, labels, disk, started_at, ended_at, purged_at FROM runs WHERE purged_at IS NULL AND imported_from IS NULL AND (state IN ('queued', 'running', 'parked') OR (state = 'stopped' AND outcome = 'stopped' AND id NOT IN (SELECT learning_run_id FROM learning_proposals WHERE learning_run_id IS NOT NULL) AND substr(runs.id, 1, 6) <> 'audit.' AND EXISTS (SELECT 1 FROM revisions WHERE revisions.id = runs.revision_id AND revisions.kind = 'agentic'))) ORDER BY started_at DESC, id DESC`;
const counts = `SELECT COUNT(*) AS count, SUM(CASE WHEN runs.state IN ('queued', 'running', 'parked')
               OR (runs.state = 'stopped' AND runs.outcome = 'stopped' AND runs.imported_from IS NULL AND revisions.kind = 'agentic') THEN 1 ELSE 0 END) AS live
             FROM runs JOIN revisions ON revisions.id = runs.revision_id
             WHERE runs.agent_id = ? AND substr(runs.id, 1, 6) <> 'audit.' AND runs.id NOT IN (SELECT learning_run_id FROM learning_proposals WHERE learning_run_id IS NOT NULL) AND runs.purged_at IS NULL`;

const statements = {
  sqlite: {
    cost: `SELECT id FROM runs WHERE cost_usd IS NULL AND cost_upper_bound = 0 AND state IN ('ended', 'stopped', 'failed') AND imported_from IS NULL AND ended_at IS NOT NULL
              AND NOT (state = 'stopped' AND COALESCE(outcome, '') = 'stopped' AND COALESCE((SELECT kind FROM revisions WHERE revisions.id = runs.revision_id), 'agentic') = 'agentic')
              AND NOT (COALESCE((SELECT kind FROM revisions WHERE revisions.id = runs.revision_id), 'agentic') = 'agentic' AND EXISTS (SELECT 1 FROM run_launch WHERE run_launch.run_id = runs.id AND json_extract(run_launch.body, '$.native') IS NOT NULL))
              ORDER BY id LIMIT ?`,
    costAfter: `SELECT id FROM runs WHERE cost_usd IS NULL AND cost_upper_bound = 0 AND state IN ('ended', 'stopped', 'failed') AND imported_from IS NULL AND ended_at IS NOT NULL
              AND NOT (state = 'stopped' AND COALESCE(outcome, '') = 'stopped' AND COALESCE((SELECT kind FROM revisions WHERE revisions.id = runs.revision_id), 'agentic') = 'agentic')
              AND NOT (COALESCE((SELECT kind FROM revisions WHERE revisions.id = runs.revision_id), 'agentic') = 'agentic' AND EXISTS (SELECT 1 FROM run_launch WHERE run_launch.run_id = runs.id AND json_extract(run_launch.body, '$.native') IS NOT NULL))
              AND id > ? ORDER BY id LIMIT ?`,
    reopen: `UPDATE runs SET state = 'running', runner = NULL, claimed_until = NULL, wake_at = NULL, backoff_until = NULL, ended_at = NULL, summary = NULL, outcome = NULL WHERE id = ? AND (state = 'ended' OR (state = 'stopped' AND outcome = 'stopped') OR (state = 'failed' AND substr(summary, 1, 53) = 'computer_unavailable: the machine this run was given ')) AND imported_from IS NULL AND purged_at IS NULL
  AND EXISTS (SELECT 1 FROM revisions WHERE revisions.id = runs.revision_id AND revisions.kind = 'agentic')
  AND NOT EXISTS (SELECT 1 FROM run_launch WHERE run_launch.run_id = runs.id AND json_extract(run_launch.body, '$.harness') = 'learning')`,
    reopenAt: `UPDATE runs SET state = 'running', runner = NULL, claimed_until = NULL, wake_at = NULL, backoff_until = NULL, ended_at = NULL, summary = NULL, outcome = NULL WHERE id = ? AND (state = 'ended' OR (state = 'stopped' AND outcome = 'stopped') OR (state = 'failed' AND substr(summary, 1, 53) = 'computer_unavailable: the machine this run was given ')) AND imported_from IS NULL AND purged_at IS NULL
  AND EXISTS (SELECT 1 FROM revisions WHERE revisions.id = runs.revision_id AND revisions.kind = 'agentic')
  AND NOT EXISTS (SELECT 1 FROM run_launch WHERE run_launch.run_id = runs.id AND json_extract(run_launch.body, '$.harness') = 'learning') AND ended_at = ?`,
    waiting: `UPDATE runs SET state = 'running', runner = NULL, claimed_until = NULL, wake_at = NULL, backoff_until = NULL, ended_at = NULL, summary = NULL, outcome = NULL WHERE id = ? AND (state = 'ended' OR (state = 'stopped' AND outcome = 'stopped')) AND imported_from IS NULL AND purged_at IS NULL
  AND EXISTS (SELECT 1 FROM revisions WHERE revisions.id = runs.revision_id AND revisions.kind = 'agentic')
  AND NOT EXISTS (SELECT 1 FROM run_launch WHERE run_launch.run_id = runs.id AND json_extract(run_launch.body, '$.harness') = 'learning')
        AND EXISTS (SELECT 1 FROM commands WHERE commands.run_id = runs.id AND commands.taken_at IS NULL AND commands.kind = 'steer'
          AND json_extract(commands.body, '$.reopens') IS NOT 0) RETURNING id`,
  },
  postgres: {
    cost: String.raw`SELECT id FROM runs WHERE cost_usd IS NULL AND cost_upper_bound = 0 AND state IN ('ended', 'stopped', 'failed') AND imported_from IS NULL AND ended_at IS NOT NULL
              AND NOT (state = 'stopped' AND COALESCE(outcome, '') = 'stopped' AND COALESCE((SELECT kind FROM revisions WHERE revisions.id = runs.revision_id), 'agentic') = 'agentic')
              AND NOT (COALESCE((SELECT kind FROM revisions WHERE revisions.id = runs.revision_id), 'agentic') = 'agentic' AND EXISTS (SELECT 1 FROM run_launch WHERE run_launch.run_id = runs.id AND (regexp_replace(run_launch.body, '(?<!\\)((?:\\\\)*)\\u(0000|[dD][89a-fA-F][0-9a-fA-F]{2})', '\1\\u0020', 'g')::json #>> '{native}') IS NOT NULL))
              ORDER BY id LIMIT ?`,
    costAfter: String.raw`SELECT id FROM runs WHERE cost_usd IS NULL AND cost_upper_bound = 0 AND state IN ('ended', 'stopped', 'failed') AND imported_from IS NULL AND ended_at IS NOT NULL
              AND NOT (state = 'stopped' AND COALESCE(outcome, '') = 'stopped' AND COALESCE((SELECT kind FROM revisions WHERE revisions.id = runs.revision_id), 'agentic') = 'agentic')
              AND NOT (COALESCE((SELECT kind FROM revisions WHERE revisions.id = runs.revision_id), 'agentic') = 'agentic' AND EXISTS (SELECT 1 FROM run_launch WHERE run_launch.run_id = runs.id AND (regexp_replace(run_launch.body, '(?<!\\)((?:\\\\)*)\\u(0000|[dD][89a-fA-F][0-9a-fA-F]{2})', '\1\\u0020', 'g')::json #>> '{native}') IS NOT NULL))
              AND id > ? ORDER BY id LIMIT ?`,
    reopen: String.raw`UPDATE runs SET state = 'running', runner = NULL, claimed_until = NULL, wake_at = NULL, backoff_until = NULL, ended_at = NULL, summary = NULL, outcome = NULL WHERE id = ? AND (state = 'ended' OR (state = 'stopped' AND outcome = 'stopped') OR (state = 'failed' AND substr(summary, 1, 53) = 'computer_unavailable: the machine this run was given ')) AND imported_from IS NULL AND purged_at IS NULL
  AND EXISTS (SELECT 1 FROM revisions WHERE revisions.id = runs.revision_id AND revisions.kind = 'agentic')
  AND NOT EXISTS (SELECT 1 FROM run_launch WHERE run_launch.run_id = runs.id AND (regexp_replace(run_launch.body, '(?<!\\)((?:\\\\)*)\\u(0000|[dD][89a-fA-F][0-9a-fA-F]{2})', '\1\\u0020', 'g')::json #>> '{harness}') = 'learning')`,
    reopenAt: String.raw`UPDATE runs SET state = 'running', runner = NULL, claimed_until = NULL, wake_at = NULL, backoff_until = NULL, ended_at = NULL, summary = NULL, outcome = NULL WHERE id = ? AND (state = 'ended' OR (state = 'stopped' AND outcome = 'stopped') OR (state = 'failed' AND substr(summary, 1, 53) = 'computer_unavailable: the machine this run was given ')) AND imported_from IS NULL AND purged_at IS NULL
  AND EXISTS (SELECT 1 FROM revisions WHERE revisions.id = runs.revision_id AND revisions.kind = 'agentic')
  AND NOT EXISTS (SELECT 1 FROM run_launch WHERE run_launch.run_id = runs.id AND (regexp_replace(run_launch.body, '(?<!\\)((?:\\\\)*)\\u(0000|[dD][89a-fA-F][0-9a-fA-F]{2})', '\1\\u0020', 'g')::json #>> '{harness}') = 'learning') AND ended_at = ?`,
    waiting: String.raw`UPDATE runs SET state = 'running', runner = NULL, claimed_until = NULL, wake_at = NULL, backoff_until = NULL, ended_at = NULL, summary = NULL, outcome = NULL WHERE id = ? AND (state = 'ended' OR (state = 'stopped' AND outcome = 'stopped')) AND imported_from IS NULL AND purged_at IS NULL
  AND EXISTS (SELECT 1 FROM revisions WHERE revisions.id = runs.revision_id AND revisions.kind = 'agentic')
  AND NOT EXISTS (SELECT 1 FROM run_launch WHERE run_launch.run_id = runs.id AND (regexp_replace(run_launch.body, '(?<!\\)((?:\\\\)*)\\u(0000|[dD][89a-fA-F][0-9a-fA-F]{2})', '\1\\u0020', 'g')::json #>> '{harness}') = 'learning')
        AND EXISTS (SELECT 1 FROM commands WHERE commands.run_id = runs.id AND commands.taken_at IS NULL AND commands.kind = 'steer'
          AND COALESCE((regexp_replace(commands.body, '(?<!\\)((?:\\\\)*)\\u(0000|[dD][89a-fA-F][0-9a-fA-F]{2})', '\1\\u0020', 'g')::json #> '{reopens}')::text NOT IN ('false', '0'), TRUE)) RETURNING id`,
  },
};

for (const dialect of [SQLITE, postgresDialect("test")]) {
  test(`${dialect.name} emits the same active, live, cost repair and reopen SQL`, async () => {
    const expected = statements[dialect.name];
    const reads = [];
    const updates = [];
    const db = {
      dialect,
      async all(sql, ...args) {
        reads.push([sql, args]);
        return [];
      },
      transaction: (write) => write(db),
      async runCounted(sql, ...args) {
        updates.push([sql, args]);
        return 0;
      },
      async get(sql, ...args) {
        if (sql.startsWith("UPDATE runs SET state = 'running'")) {
          updates.push([sql, args]);
          return { id: "turn" };
        }
      },
      async run() {},
    };
    const { runs } = storeOver(db, () => T0, 19);
    await runs.list({ scope: "active" });
    await runs.counts("agent");
    await runs.costUnknown({ limit: 10 });
    await runs.costUnknown({ limit: 10, after: "a" });
    assert.deepEqual(reads, [
      [active, []],
      [counts, ["agent"]],
      [expected.cost, [10]],
      [expected.costAfter, ["a", 10]],
    ]);

    // Direct reopen can compare the end time, and takes a run that failed since the machine it was given could not be had.
    // A steer that was already waiting opens no failed run: inside the transaction that ends the run, with its own command
    // guard, it takes the other ends alone.
    for (const endedAt of [undefined, T0]) {
      await assert.rejects(runs.reopen("turn", { kind: "steer" }, { endedAt }), RunFinal);
    }
    await refuseLeftovers(db, "turn", "stopped", T0, dialect);
    assert.deepEqual(updates, [
      [expected.reopen, ["turn"]],
      [expected.reopenAt, ["turn", T0]],
      [expected.waiting, ["turn"]],
    ]);
  });
}

test("a missing revision defaults to agentic for cost repair alone", async (t) => {
  const { costPersonStop, settledListStatus } = await import("../dist/store/run-life-sql.js");
  const { file } = await storeOn(t);
  const db = await raw(file);
  try {
    // A derived row can lack a revision without ever disabling the store's foreign keys.
    const row = await db.get(`SELECT CASE WHEN ${costPersonStop} THEN 1 ELSE 0 END AS skip,
        ${settledListStatus} AS listing
      FROM (SELECT 'missing' AS revision_id, 'stopped' AS state, 'stopped' AS outcome, NULL AS imported_from) AS runs`);
    assert.deepEqual([row.skip, row.listing], [1, null]);
  } finally {
    await db.close();
  }
});

test("active lists and live counts distinguish ordinary stops from learning and shadow turns", async (t) => {
  const { store, file } = await storeOn(t);
  await agentWithRevision(store, "agent", "agentic");
  const db = await raw(file);
  try {
    const imported = (session) => JSON.stringify({ source: "claude-code", session });
    for (const [id, state, origin, purged] of [
      ["turn", "stopped", null, null],
      ["learn", "stopped", null, null],
      ["audit.turn", "stopped", null, null],
      ["import", "stopped", imported("past"), null],
      ["purged", "stopped", null, T0],
      ["queued", "queued", null, null],
      ["audit.queued", "queued", null, null],
      ["outside", "queued", imported("outside"), null],
    ]) {
      await db.run(`INSERT INTO runs (id, agent_id, revision_id, state, outcome, imported_from, purged_at, started_at)
        VALUES (?, 'agent', 'agentic', ?, ?, ?, ?, ?)`, id, state, state === "stopped" ? "stopped" : null, origin, purged, T0);
    }
    await db.run(`INSERT INTO learning_proposals (run_id, round, agent_id, turn, proposal, learning_run_id, created_at)
      VALUES ('turn', 1, 'agent', '{}', '{}', 'learn', ?)`, T0);
    await db.run(`INSERT INTO run_launch (run_id, body, created_at) VALUES ('learn', ?, ?)`, JSON.stringify({ harness: "learning" }), T0);
  } finally {
    await db.close();
  }

  // The active scope allows queued shadows and excludes every import. Counts exclude all
  // shadows and include queued imports. Neither admits a stopped learning turn as live.
  const activeRows = await store.runs.list({ scope: "active" });
  assert.deepEqual(activeRows.map(row => row.id), ["turn", "queued", "audit.queued"]);
  assert.deepEqual(await store.runs.counts("agent"), { count: 4, live: 3 });
  for (const id of ["learn", "import", "purged"]) {
    const before = await store.runs.get(id);
    await assert.rejects(store.runs.reopen(id, { kind: "steer" }), RunFinal, id);
    assert.deepEqual(await store.runs.get(id), before, id);
    assert.deepEqual(await store.commands(id, 0), [], id);
  }
});

test("cost repair keeps a NULL outcome and skips a person's stop and imported turns", async (t) => {
  const { store, file } = await storeOn(t);
  await agentWithRevision(store, "agent", "agentic");
  const db = await raw(file);
  try {
    for (const [id, outcome, origin] of [
      ["cancel", "cancelled", null],
      ["idle", "stopped", null],
      ["legacy", null, null],
      ["import", null, JSON.stringify({ source: "claude-code", session: "outside" })],
    ]) {
      await db.run(`INSERT INTO runs (id, agent_id, revision_id, state, outcome, imported_from, started_at, ended_at)
        VALUES (?, 'agent', 'agentic', 'stopped', ?, ?, ?, ?)`, id, outcome, origin, T0, T0);
      await db.run(`INSERT INTO pi_entries (run_id, id, conversation_id, commit_seq, record)
        VALUES (?, 1, 1, 1, ?)`, id, JSON.stringify({ kind: "runner.turn" }));
    }
  } finally {
    await db.close();
  }
  assert.deepEqual(await store.runs.costUnknown({ limit: 10 }), ["cancel", "legacy"]);
  assert.deepEqual(await store.runs.costUnknown({ after: "cancel", limit: 1 }), ["legacy"]);
});

test("a cancel ends a person's stop that still stands, at its own time, records the change in the feed, and no other run", async (t) => {
  const clock = { now: T0 };
  const { store, file } = await storeOn(t, { clock });
  await agentWithRevision(store, "agent", "agentic");
  const db = await raw(file);
  try {
    for (const [id, state, outcome, origin] of [
      ["turn", "stopped", "stopped", null],
      ["import", "stopped", "stopped", JSON.stringify({ source: "claude-code", session: "past" })],
      ["cancelled", "stopped", "cancelled", null],
      ["ended", "ended", "completed", null],
      ["queued", "queued", null, null],
      ["purged", "stopped", "stopped", null],
    ]) {
      await db.run(`INSERT INTO runs (id, agent_id, revision_id, state, outcome, imported_from, started_at, ended_at, purged_at)
        VALUES (?, 'agent', 'agentic', ?, ?, ?, ?, ?, ?)`, id, state, outcome, origin, T0, state === "queued" ? null : T0, id === "purged" ? T0 : null);
    }
  } finally {
    await db.close();
  }
  const before = new Map();
  for (const id of ["import", "cancelled", "ended", "queued", "purged"]) before.set(id, await store.runs.get(id));
  const head = await store.runs.changesHead();
  // A day after the stop: the end is the cancel's, so its notice's marker (the end's time) is a fresh one.
  const cancelledAt = (clock.now = T0 + 86_400_000);

  assert.equal(await store.runs.cancelStopped("turn"), true);
  const turn = await store.runs.get("turn");
  assert.deepEqual([turn.state, turn.outcome, turn.summary, turn.endedAt], ["stopped", "cancelled", "cancelled", cancelledAt], "cancelled as a cancel that wins a stop is, at the cancel's time");
  assert.deepEqual((await store.runs.list({ scope: "active" })).map((row) => row.id), ["queued"]);
  // The state stays stopped, so the change is the write's own: the follower reads the run again and tells its end.
  assert.deepEqual((await store.runs.changedSince(head)).changes.map(({ id, state, endedAt }) => [id, state, endedAt]), [["turn", "stopped", cancelledAt]]);
  await assert.rejects(store.runs.reopen("turn", { kind: "steer" }), RunFinal, "a cancelled run takes no message");

  // Once ended, and any run that is not a person's stop standing: nothing written.
  const next = await store.runs.changesHead();
  for (const id of ["turn", "import", "cancelled", "ended", "queued", "purged", "missing"]) assert.equal(await store.runs.cancelStopped(id), false, id);
  for (const [id, row] of before) assert.deepEqual(await store.runs.get(id), row, id);
  assert.deepEqual((await store.runs.changedSince(next)).changes, []);
});
