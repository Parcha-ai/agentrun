// The store's one schema: every table the rewrite's modules write (A's runs and commands, E's triggers and the channel
// outbox, the review ledger, the MCP registry, each revision's MCP pin, idempotency, the computer ledger), every time an INTEGER epoch ms,
// and foreign keys enforced. A run update can carry rows in the same commit (a journal commit's staged patch: the outbox),
// and a fenced one writes none of them.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { computerIntervalsOf } from "../dist/run-usage.js";
import { Fenced, StoreConstraint } from "../dist/store/store.js";
import { openSqliteStore } from "../dist/store/sqlite/store.js";
import { queued, storeOn, T0 } from "./store-helpers.mjs";
import { raw, sqliteOnly } from "./store-target.mjs";

const TABLES = [
  "agent_attaches", "agent_named_panes", "agent_panes", "agents", "channel_attempts", "channel_posts", "channel_told", "commands", "computer_intervals", "computer_leases", "computer_ledger", "computer_owed", "computer_viewers", "hand_backs", "idempotency", "imported_templates", "learning", "learning_items", "learning_ledger", "learning_proposals", "learning_records", "learning_saves", "learning_spend", "mcp_oauth_pending",
  "mcp_servers", "minted_tokens", "owned_computers", "owned_pairing_codes", "paired_computers", "pairing_codes", "review_ledger", "revisions", "run_attempts", "run_changes", "run_launch", "run_live", "run_origins", "runners", "runs", "sealed_keys", "settings", "sign_in_tombstones", "sign_ins", "store_meta",
  "task_computer_events", "task_computers", "tool_decisions", "tool_intents", "tool_outcomes",
  "trigger_conversations", "trigger_firings", "trigger_holds", "trigger_scopes", "trigger_settings", "triggers", "usage_cuts",
];

test("the schema has every table, and every time column is an INTEGER", async (t) => {
  const { store, file } = await storeOn(t);
  await store.flush();
  const db = await raw(file, { readOnly: true });
  // The schema as the database records it: SQLite's sqlite_schema and table_info, Postgres's information_schema (its
  // INTEGER is BIGINT; schema_migrations is the Postgres migrations' own record).
  const columnsOf = async (table) => db.kind === "sqlite"
    ? (await db.all(`PRAGMA table_info(${table})`)).map((column) => ({ name: column.name, type: column.type }))
    : (await db.all("SELECT column_name AS name, upper(data_type) AS type FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ?", table)).map((column) => ({ name: column.name, type: column.type === "BIGINT" ? "INTEGER" : column.type }));
  try {
    const tables = db.kind === "sqlite"
      ? (await db.all("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'pi\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name")).map((row) => row.name)
      : (await db.all("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name NOT LIKE 'pi\\_%' AND table_name <> 'schema_migrations' ORDER BY table_name COLLATE \"C\"")).map((row) => row.name);
    assert.deepEqual(tables, TABLES);
    const times = [];
    for (const table of tables) {
      for (const column of await columnsOf(table)) {
        if (/(_at|_until)$/.test(column.name) || ["at"].includes(column.name)) times.push([table, column.name, column.type]);
      }
    }
    assert.deepEqual(times.filter(([, , type]) => type !== "INTEGER"), [], "every time is INTEGER epoch ms");
    assert.ok(times.some(([table, name]) => table === "runs" && name === "wake_at"), "runs.wake_at");
    assert.ok(times.some(([table, name]) => table === "runs" && name === "left_running_at"), "runs.left_running_at (the Browserbase settle window reads it)");
    assert.ok((await columnsOf("revisions")).some((column) => column.name === "package"), "revisions.package");
    assert.ok((await columnsOf("revisions")).some((column) => column.name === "mcp_pin"), "revisions.mcp_pin (an agent's MCP tools, pinned at its save)");
    assert.ok((await columnsOf("commands")).some((column) => column.name === "refused"), "commands.refused");
    // An externally owned agent keeps its source reference; each of its revisions keeps the external version it maps.
    assert.ok((await columnsOf("agents")).some((column) => column.name === "external_ref"), "agents.external_ref");
    assert.ok((await columnsOf("revisions")).some((column) => column.name === "external_version"), "revisions.external_version");
    assert.ok(times.some(([table, name]) => table === "mcp_servers" && name === "credential_changed_at"), "mcp_servers.credential_changed_at");
  } finally {
    await db.close();
  }
});

test("foreign keys are enforced: a run of an unknown agent is refused", async (t) => {
  const { store } = await storeOn(t);
  await assert.rejects(store.runs.create({ id: "run-x", agentId: "agent-none", revisionId: "rev-none" }), StoreConstraint);
});

test("a server open drops a stale browser_viewers table a prior build left, and keeps computer_viewers", sqliteOnly("an earlier build's store file"), async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "store.sqlite");
  const first = await openSqliteStore({ file, role: "server", now: () => T0 });
  await first.close();
  // The per-run viewer table was renamed browser_viewers → computer_viewers; its rows are ephemeral, so none migrate. A
  // store file an earlier build wrote still holds the old table: a server open must drop it, leaving no stale table behind.
  const raw = new DatabaseSync(file);
  try {
    raw.exec("CREATE TABLE browser_viewers (run_id TEXT)");
  } finally {
    raw.close();
  }
  const second = await openSqliteStore({ file, role: "server", now: () => T0 });
  try {
    const check = new DatabaseSync(file, { readOnly: true });
    try {
      const names = check.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('browser_viewers', 'computer_viewers') ORDER BY name").all().map((row) => row.name);
      assert.deepEqual(names, ["computer_viewers"], "the stale browser_viewers is dropped at open; computer_viewers stays");
    } finally {
      check.close();
    }
  } finally {
    await second.close();
  }
});

test("one answer per approval: a second approve or deny command for one approval of a run is refused; another approval, another run, and every other kind are not; a server open adds the index to a store an earlier build made", sqliteOnly("its one-answer index (Postgres gets it in its own migration: waits on the Postgres commands_one_answer migration, pgstore-1)"), async (t) => {
  const { store, file } = await storeOn(t);
  await queued(store, "run-1");
  await queued(store, "run-2");
  await store.command("run-1", { kind: "approve", body: { approval: "call-1" } });
  await assert.rejects(store.command("run-1", { kind: "approve", body: { approval: "call-1" } }), StoreConstraint, "the same answer twice");
  await assert.rejects(store.command("run-1", { kind: "deny", body: { approval: "call-1", note: "no" } }), StoreConstraint, "another answer");
  await store.command("run-1", { kind: "deny", body: { approval: "call-2" } });
  await store.command("run-2", { kind: "approve", body: { approval: "call-1" } });
  await store.command("run-1", { kind: "steer", body: { content: "a" } });
  await store.command("run-1", { kind: "steer", body: { content: "a" } });
  assert.deepEqual((await store.commands("run-1", 0)).map((c) => [c.kind, c.body.approval ?? null]), [["approve", "call-1"], ["deny", "call-2"], ["steer", null], ["steer", null]]);
  await store.close();

  // A store file an earlier build of this version wrote has no such index: a server open adds it.
  const raw = new DatabaseSync(file);
  try {
    raw.exec("DROP INDEX IF EXISTS commands_one_answer");
  } finally {
    raw.close();
  }
  const reopened = await openSqliteStore({ file, role: "server", now: () => T0 });
  try {
    await assert.rejects(reopened.command("run-2", { kind: "deny", body: { approval: "call-1" } }), StoreConstraint, "after the open, one answer again");
  } finally {
    await reopened.close();
  }
});

test("a run update carries rows in the same commit (an outbox post, a told marker); a fenced one writes none", async (t) => {
  const { store, clock, file } = await storeOn(t);
  await queued(store);
  const stale = await store.claim("run-1", "runner-a", { leaseMs: 1_000 });
  clock.now += 2_000;
  const claim = await store.claim("run-1", "runner-b", { leaseMs: 30_000 });
  const post = { id: "post-1", channel: "slack:C1", moment: "ended", body: { text: "done" } };
  await assert.rejects(store.runs.update(stale, { state: "ended" }, { also: [{ table: "channel_posts", row: post }] }), Fenced);
  await store.runs.update(claim, { state: "ended", costUsd: 0.5 }, { also: [{ table: "channel_posts", row: post }, { table: "channel_told", row: { channel: "slack:C1", marker: "ended" } }] });
  await store.flush();
  const db = await raw(file, { readOnly: true });
  try {
    assert.deepEqual(await db.all("SELECT id, run_id, channel, moment, state, next_at, created_at FROM channel_posts"), [{ id: "post-1", run_id: "run-1", channel: "slack:C1", moment: "ended", state: "queued", next_at: clock.now, created_at: clock.now }]);
    assert.deepEqual(await db.all("SELECT channel, run_id, marker, at FROM channel_told"), [{ channel: "slack:C1", run_id: "run-1", marker: "ended", at: clock.now }]);
  } finally {
    await db.close();
  }
});

test("the computer ledger: a provider's session labels and detail put, read, listed by provider, replaced in place, removed", async (t) => {
  const { store, clock } = await storeOn(t);
  const labels = { "agentrun.run": "run-1", "agentrun.epoch": "3" };
  const detail = { image: "android-14", deadline: "2026-11-08T21:30:00.000Z" };
  await store.computerLedger.put("phone-harness", "sess-a", labels, detail);
  await store.computerLedger.put("phone-harness", "sess-b", { "agentrun.run": "run-2" }, {});
  await store.computerLedger.put("other", "sess-a", { "agentrun.run": "run-9" }, {});
  assert.deepEqual(await store.computerLedger.get("phone-harness", "sess-a"), { provider: "phone-harness", sessionId: "sess-a", labels, detail, updatedAt: clock.now });
  assert.equal(await store.computerLedger.get("phone-harness", "sess-none"), undefined);
  assert.deepEqual((await store.computerLedger.list("phone-harness")).map((row) => row.sessionId), ["sess-a", "sess-b"], "one provider's sessions, by id");
  clock.now += 1_000;
  await store.computerLedger.put("phone-harness", "sess-a", { "agentrun.run": "run-1", "agentrun.epoch": "4" }, { ...detail, deadline: "2026-11-08T22:00:00.000Z" });
  assert.deepEqual(await store.computerLedger.get("phone-harness", "sess-a"), { provider: "phone-harness", sessionId: "sess-a", labels: { "agentrun.run": "run-1", "agentrun.epoch": "4" }, detail: { ...detail, deadline: "2026-11-08T22:00:00.000Z" }, updatedAt: clock.now }, "replaced in place");
  await store.computerLedger.remove("phone-harness", "sess-b");
  assert.deepEqual((await store.computerLedger.list("phone-harness")).map((row) => row.sessionId), ["sess-a"]);
  assert.deepEqual((await store.computerLedger.list("other")).map((row) => row.sessionId), ["sess-a"], "another provider's row is its own");
});

test("the computer ledger is STRICT, its labels and detail JSON and its time INTEGER, and it outlives the store that wrote it", async (t) => {
  const { store, file } = await storeOn(t);
  await store.computerLedger.put("phone-harness", "sess-a", { "agentrun.run": "run-1" }, {});
  await store.flush();
  await store.close();
  const db = await raw(file);
  try {
    // STRICT is SQLite's (Postgres's columns are typed as declared); the JSON checks are both stores'.
    if (db.kind === "sqlite") assert.match((await db.get("SELECT sql FROM sqlite_schema WHERE name = 'computer_ledger'")).sql, /\)\s*STRICT$/);
    const refused = db.kind === "sqlite" ? /CHECK constraint/ : /invalid input syntax for type json/;
    await assert.rejects(db.run("INSERT INTO computer_ledger (provider, session_id, labels, detail, updated_at) VALUES ('p', 's', 'not json', '{}', 1)"), refused);
    await assert.rejects(db.run("INSERT INTO computer_ledger (provider, session_id, labels, detail, updated_at) VALUES ('p', 's', '{}', 'not json', 1)"), refused);
  } finally {
    await db.close();
  }
  // A restart: a new store over the same file still lists the session.
  const again = await storeOn(t, { file });
  assert.deepEqual((await again.store.computerLedger.list("phone-harness")).map((row) => [row.sessionId, row.labels]), [["sess-a", { "agentrun.run": "run-1" }]]);
});

test("a run's computer intervals: opened once, kept, ended once and never moved, read by run in the order they were made", async (t) => {
  const { store } = await storeOn(t);
  const at = (minutes) => T0 + minutes * 60_000;
  const none = { gpuType: null, gpuCount: null, cpus: null, memoryMb: null, diskGb: null };
  await store.computerIntervals.opened({ runId: "run-1", provider: "e2b", providerId: "sbx-b", kind: "sandbox", ...none, startedAt: at(5) });
  await store.computerIntervals.opened({ runId: "run-1", provider: "daytona", providerId: "gpu-1", kind: "sandbox", gpuType: "H100", gpuCount: 1, cpus: 4, memoryMb: 8192, diskGb: 10, startedAt: at(1) });
  await store.computerIntervals.opened({ runId: "run-2", provider: "e2b", providerId: "sbx-c", kind: "desktop", ...none, startedAt: at(2) });
  // A retried create answers the computer it made: its second opened changes nothing, its time and run included.
  await store.computerIntervals.opened({ runId: "run-9", provider: "e2b", providerId: "sbx-b", kind: "phone", ...none, startedAt: at(9) });
  await store.computerIntervals.kept("e2b", "sbx-b");
  await store.computerIntervals.ended("e2b", "sbx-b", at(20));
  // A second delete's ok never moves the end; an end of a computer with no row writes none.
  await store.computerIntervals.ended("e2b", "sbx-b", at(30));
  await store.computerIntervals.ended("e2b", "sbx-none", at(30));
  assert.deepEqual(await store.computerIntervals.forRun("run-1"), [
    { runId: "run-1", provider: "daytona", providerId: "gpu-1", kind: "sandbox", gpuType: "H100", gpuCount: 1, cpus: 4, memoryMb: 8192, diskGb: 10, startedAt: at(1), kept: false, endedAt: null, bookedMs: 0, connectedAt: null },
    { runId: "run-1", provider: "e2b", providerId: "sbx-b", kind: "sandbox", ...none, startedAt: at(5), kept: true, endedAt: at(20), bookedMs: 0, connectedAt: null },
  ]);
  assert.deepEqual((await store.computerIntervals.forRun("run-2")).map((row) => [row.providerId, row.endedAt]), [["sbx-c", null]], "another run's own");
  assert.deepEqual(await store.computerIntervals.forRun("run-9"), [], "the ignored second opened made no row of its run");
  // Read inside a snapshot, as the usage read does.
  assert.equal((await store.snapshot((snapshot) => snapshot.computerIntervals.forRun("run-1"))).length, 2);
});

test("a computer's booked time adds up, by whole ms above 0 alone, and a computer with no row gets none", async (t) => {
  const { store } = await storeOn(t);
  await store.computerIntervals.opened({ runId: "run-1", provider: "e2b", providerId: "sbx-a", kind: "sandbox", gpuType: null, gpuCount: null, cpus: 2, memoryMb: 512, diskGb: null, startedAt: T0 });
  await store.computerIntervals.booked("e2b", "sbx-a", 300_000);
  await store.computerIntervals.booked("e2b", "sbx-a", 45_500);
  for (const ignored of [0, -5, 1.5, Number.NaN]) await store.computerIntervals.booked("e2b", "sbx-a", ignored);
  await store.computerIntervals.booked("e2b", "sbx-none", 1_000);
  assert.deepEqual((await store.computerIntervals.forRun("run-1")).map((row) => row.bookedMs), [345_500]);
});

test("a computer's first connection is kept and never moved; one never reached says so, and a row that did not keep it says nothing", async (t) => {
  const { store, file } = await storeOn(t);
  const none = { kind: "phone", gpuType: null, gpuCount: null, cpus: null, memoryMb: null, diskGb: null };
  for (const [minute, providerId] of ["reached", "never", "earlier"].entries()) await store.computerIntervals.opened({ runId: "run-1", provider: "phone-harness", providerId, ...none, startedAt: T0 + minute });
  await store.computerIntervals.connected("phone-harness", "reached", T0 + 5_000);
  await store.computerIntervals.connected("phone-harness", "reached", T0 + 90_000);
  await store.computerIntervals.connected("phone-harness", "no-row", T0);
  await store.flush();
  // The row an earlier build writes: it names its columns, and this one is none of them.
  const db = await raw(file);
  try {
    await db.run("UPDATE computer_intervals SET connected_at = NULL WHERE provider_id = 'earlier'");
  } finally {
    await db.close();
  }
  // That build's row stays silent whatever a later claim connects to: its first connection is not known.
  await store.computerIntervals.connected("phone-harness", "earlier", T0 + 90_000);
  const rows = await store.computerIntervals.forRun("run-1");
  assert.deepEqual(rows.map((row) => [row.providerId, "connectedAt" in row, row.connectedAt]), [["reached", true, T0 + 5_000], ["never", true, null], ["earlier", false, undefined]]);
  assert.deepEqual(computerIntervalsOf(rows).map((one) => ["connected_at" in one, one.connected_at]), [[true, new Date(T0 + 5_000).toISOString()], [true, null], [false, undefined]]);
  assert.deepEqual((await store.computerIntervals.forRuns(["run-1"])).get("run-1"), rows);
});

test("a computer_intervals an earlier build made, with no disk, booked time or first connection, gets them at the server's open: its rows' disk and connection unknown and none booked", sqliteOnly("an earlier build's store file"), async (t) => {
  const { store, file } = await storeOn(t);
  await store.computerIntervals.opened({ runId: "run-1", provider: "e2b", providerId: "sbx-a", kind: "sandbox", gpuType: null, gpuCount: null, cpus: 2, memoryMb: 512, diskGb: 4, startedAt: T0 });
  await store.flush();
  await store.close();
  const db = await raw(file);
  try {
    await db.run("ALTER TABLE computer_intervals DROP COLUMN disk_gb");
    await db.run("ALTER TABLE computer_intervals DROP COLUMN booked_ms");
    await db.run("ALTER TABLE computer_intervals DROP COLUMN connected_at");
  } finally {
    await db.close();
  }
  const again = await storeOn(t, { file });
  await again.store.computerIntervals.booked("e2b", "sbx-a", 1_000);
  assert.deepEqual((await again.store.computerIntervals.forRun("run-1")).map((row) => [row.diskGb, row.bookedMs, "connectedAt" in row]), [[null, 1_000, false]]);
});

test("computer_intervals is STRICT (SQLite), keyed by provider and its id, and outlives the store that wrote it", async (t) => {
  const { store, file } = await storeOn(t);
  await store.computerIntervals.opened({ runId: "run-1", provider: "e2b", providerId: "sbx-a", kind: "sandbox", gpuType: null, gpuCount: null, cpus: null, memoryMb: null, diskGb: null, startedAt: T0 });
  await store.flush();
  await store.close();
  const db = await raw(file);
  try {
    if (db.kind === "sqlite") assert.match((await db.get("SELECT sql FROM sqlite_schema WHERE name = 'computer_intervals'")).sql, /\)\s*STRICT$/);
    await assert.rejects(db.run("INSERT INTO computer_intervals (provider, provider_id, run_id, started_at) VALUES ('e2b', 'sbx-a', 'run-2', 1)"), /UNIQUE|duplicate key/);
    await assert.rejects(db.run("INSERT INTO computer_intervals (provider, provider_id, run_id, started_at, kept) VALUES ('e2b', 'sbx-z', 'run-2', 1, 2)"), /CHECK|check constraint/);
    await assert.rejects(db.run("INSERT INTO computer_intervals (provider, provider_id, run_id, started_at, booked_ms) VALUES ('e2b', 'sbx-y', 'run-2', 1, -1)"), /CHECK|check constraint/);
  } finally {
    await db.close();
  }
  const again = await storeOn(t, { file });
  assert.deepEqual((await again.store.computerIntervals.forRun("run-1")).map((row) => [row.provider, row.providerId, row.startedAt, row.endedAt]), [["e2b", "sbx-a", T0, null]]);
});

test("computer_owed is STRICT (SQLite), keyed by its computer and the stretch's start, refuses a stretch that is none, and outlives the store that wrote it", async (t) => {
  const { store, file } = await storeOn(t);
  await queued(store);
  await store.computerIntervals.opened({ runId: "run-1", provider: "e2b", providerId: "sbx-a", kind: "sandbox", gpuType: null, gpuCount: null, cpus: 2, memoryMb: 4096, diskGb: null, startedAt: T0 });
  const priced = [{ resource: "vcpu", gpuType: null, perSecond: 2, rate: 0.00001 }];
  assert.equal(await store.computerIntervals.owe("e2b", "sbx-a", T0, T0 + 300_000, priced), true);
  assert.equal(await store.computerIntervals.owe("e2b", "sbx-a", T0, T0 + 300_000, priced), true, "the same stretch again: kept once");
  assert.equal(await store.computerIntervals.owe("e2b", "sbx-none", T0, T0 + 300_000, priced), false, "a computer with no row");
  await store.flush();
  await store.close();
  const db = await raw(file);
  try {
    if (db.kind === "sqlite") assert.match((await db.get("SELECT sql FROM sqlite_schema WHERE name = 'computer_owed'")).sql, /\)\s*STRICT$/);
    await assert.rejects(db.run(`INSERT INTO computer_owed (provider, provider_id, from_ms, to_ms, priced) VALUES ('e2b', 'sbx-a', ${T0}, ${T0 + 1}, '[]')`), /UNIQUE|duplicate key/);
    await assert.rejects(db.run(`INSERT INTO computer_owed (provider, provider_id, from_ms, to_ms, priced) VALUES ('e2b', 'sbx-a', ${T0 + 5}, ${T0 + 5}, '[]')`), /CHECK|check constraint/);
  } finally {
    await db.close();
  }
  const again = await storeOn(t, { file });
  assert.deepEqual(
    (await again.store.computerIntervals.owedForRun("run-1")).map((row) => [row.provider, row.providerId, row.from, row.to, row.priced]),
    [["e2b", "sbx-a", T0, T0 + 300_000, [{ resource: "vcpu", gpuType: null, perSecond: 2, rate: 0.00001 }]]],
    "one stretch, once, for a computer with a row; none for one without",
  );
  assert.equal(await again.store.computerIntervals.paidOwed("e2b", "sbx-a", T0), true);
  assert.equal(await again.store.computerIntervals.paidOwed("e2b", "sbx-a", T0), false, "booked once");
  assert.equal((await again.store.computerIntervals.forRun("run-1"))[0].bookedMs, 300_000);
});

test("a store an earlier build left with two answers to one approval opens: the earliest stands, each later one is refused (never deleted), and a refused answer holds no place in the index", sqliteOnly("an earlier build's store file"), async (t) => {
  const { store, file } = await storeOn(t);
  await queued(store, "run-1");
  await store.command("run-1", { kind: "approve", body: { approval: "call-1" } });
  await store.close();
  // An earlier build wrote a second answer the runner then refused, and a third it never took: no index refused them.
  const old = new DatabaseSync(file);
  try {
    old.exec("DROP INDEX IF EXISTS commands_one_answer");
    old.prepare("INSERT INTO commands (run_id, kind, body, created_at) VALUES (?, ?, ?, ?)").run("run-1", "deny", JSON.stringify({ approval: "call-1", note: "no" }), T0);
    old.prepare("INSERT INTO commands (run_id, kind, body, created_at, taken_at, refused) VALUES (?, ?, ?, ?, ?, ?)").run("run-1", "approve", JSON.stringify({ approval: "call-1" }), T0, T0, "refused before");
  } finally {
    old.close();
  }
  const reopened = await openSqliteStore({ file, role: "server", now: () => T0 });
  try {
    const rows = (await reopened.commands("run-1", 0)).map((c) => [c.kind, c.body.approval, c.refused === null]);
    assert.deepEqual(rows, [["approve", "call-1", true], ["deny", "call-1", false], ["approve", "call-1", false]], "the first stands; the rest refused, none deleted");
    // A refused answer holds no place: once the standing one is refused too, a new answer is written.
    const db = await raw(file);
    try {
      await db.exec("BEGIN IMMEDIATE");
      await db.run("UPDATE commands SET taken_at = ?, refused = ? WHERE id = (SELECT MIN(id) FROM commands WHERE run_id = ?)", T0, "the run could not resume", "run-1");
      await db.exec("COMMIT");
    } finally {
      await db.close();
    }
    await reopened.command("run-1", { kind: "approve", body: { approval: "call-1" } });
    await assert.rejects(reopened.command("run-1", { kind: "deny", body: { approval: "call-1" } }), StoreConstraint, "and then one answer again");
  } finally {
    await reopened.close();
  }
});
