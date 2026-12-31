// Run creation is one transaction. Only a committed local run wakes a runner.
import assert from "node:assert/strict";
import { diskRead } from "./run-life-disk.mjs";
import { test } from "node:test";
import { watchCommandsAt } from "../dist/store/command-wake.js";
import { SQLITE } from "../dist/store/dialect.js";
import { postgresDialect } from "../dist/store/postgres/dialect.js";
import { storeOver } from "../dist/store/sqlite/store.js";
import { AgentArchived, ExternalBodyConflict, PaneLive, PaneStopping, StoreConstraint } from "../dist/store/store.js";
import { agentWithRevision, storeOn, T0 } from "./store-helpers.mjs";
import { raw } from "./store-target.mjs";

const keys = { id: "run-1", agentId: "agent-1", revisionId: "rev-1" };
const launch = { body: { input: { content: "hello" }, archil_disk: { disk_id: "disk-1", kind: "launch" } } };
const firing = { triggerId: "trigger-1", key: "delivery-1", by: "schedule" };
const labelled = {
  id: keys.id, origin: { key: "origin", fingerprint: "fingerprint" },
  workspace: "workspace", fetchGroup: "group", labels: { z: "last", a: "first" },
};
const inline = {
  agent: { id: keys.agentId, ref: "external:1", name: "One" },
  revision: { id: keys.revisionId, version: "1", kind: "agentic", body: {} },
  run: labelled, launch,
};
const imported = {
  ...keys, launch, importedFrom: { source: "codex", session: "session-1" },
  startedAt: T0 - 100, outcome: "completed", costUsd: 0.25, metrics: { path: "agent" }, summary: "done",
  transcript: [[
    { type: "conversation", value: { id: 1 } },
    { type: "entry", value: { id: 2, conversationId: 1, kind: "message" } },
  ]],
};

const create = (store, id = keys.id) => store.runs.create({ ...keys, ...labelled, id, pane: true, startedAt: T0 - 1 }, launch, { key: "initial", value: 1 });
const fire = (store, id = keys.id) => store.triggers.fire(firing, { ...keys, id }, { launch });

// Record writes on each dialect. An inline run uses the mapped agent and revision.
// In particular the order of the workspace and fetch group differs by path.
async function record(dialect, kind, write) {
  const calls = [];
  const tx = {
    dialect,
    async get(sql, ...args) {
      calls.push([sql, ...args]);
      if (sql.startsWith("SELECT agent_id FROM triggers")) return { agent_id: keys.agentId };
      if (sql.includes("FROM agents WHERE external_ref")) return { id: "mapped" };
      if (sql.includes("FROM revisions WHERE agent_id")) return { id: "existing", body: "{}" };
      if (sql.startsWith("INSERT INTO runs ")) return {
        id: keys.id, agent_id: keys.agentId, revision_id: keys.revisionId,
        metrics: null, imported_from: null, sign_in_handed: null, labels: null,
        state: kind === "import" ? "ended" : "queued", started_at: T0,
        inserted_rowid: dialect.name === "sqlite" ? 42 : null,
      };
    },
    async all(...args) { calls.push(args); return []; },
    async run(...args) { calls.push(args); },
    async runCounted(...args) { calls.push(args); return 1; },
  };
  const db = {
    dialect, where: kind,
    async transaction(work) {
      calls.push(["begin"]);
      const result = await work(tx);
      calls.push(["commit"]);
      return result;
    },
    notifyQueued(id) { calls.push(["queued", id]); },
  };
  await write(storeOver(db, () => T0, 19));
  const start = calls.findIndex(([sql]) => sql.startsWith("INSERT INTO runs "));
  assert.ok(start > 0);
  return calls.slice(start);
}

for (const dialect of [SQLITE, postgresDialect("test")]) {
  test(`${dialect.name} keeps each run's bindings, follow-up order and commit before notification`, async () => {
    const writes = (calls) => calls.map(([sql]) => sql.split(" ").slice(0, 3).join(" "));
    const fired = await record(dialect, "fire", (store) => fire(store));
    const made = await record(dialect, "create", (store) => create(store));
    const mapped = await record(dialect, "inline", (store) => store.runs.createInline(inline));
    const history = await record(dialect, "import", (store) => store.importRun(imported));
    const labels = '{"a":"first","z":"last"}';
    assert.deepEqual(fired[0].slice(1), ["run-1", "agent-1", "rev-1", "disk-1", T0]);
    assert.deepEqual(made[0].slice(1), ["run-1", "agent-1", "rev-1", labels, "disk-1", T0 - 1]);
    assert.deepEqual(mapped[0].slice(1), ["run-1", "mapped", "existing", labels, "disk-1", T0]);
    assert.deepEqual(history[0].slice(1), [
      "run-1", "agent-1", "rev-1", "ended", 0.25, '{"path":"agent"}', "done", "completed",
      '{"source":"codex","session":"session-1"}', "disk-1", T0 - 100, T0,
    ]);
    for (const calls of [fired, made, mapped]) assert.deepEqual(calls.slice(-2), [["commit"], ["queued", "run-1"]]);
    assert.deepEqual(writes(fired).slice(1, -2), ["INSERT INTO run_launch", "SELECT attrs FROM", "INSERT INTO trigger_firings", "UPDATE triggers SET", "SELECT r.id, r.disk,", "SELECT version FROM"]);
    const workspace = ["UPDATE runs SET workspace = ? WHERE id = ?", "workspace", keys.id];
    const group = ["UPDATE runs SET fetch_group = ? WHERE id = ?", "group", keys.id];
    // A pane's rows: its name's, then the agent's newest pane as an earlier build reads it.
    assert.deepEqual(writes(made).slice(1, 5), ["DELETE FROM agent_named_panes", "INSERT INTO agent_named_panes", "DELETE FROM agent_panes", "INSERT INTO agent_panes"]);
    assert.deepEqual(made.slice(5, 7), [workspace, group]);
    assert.deepEqual(mapped.slice(1, 3), [group, workspace]);
    assert.deepEqual(writes(made).slice(7, -2), ["INSERT INTO run_origins", "INSERT INTO run_launch", "SELECT r.id, r.disk,", "SELECT version FROM", "INSERT INTO settings"]);
    assert.deepEqual(writes(mapped).slice(3, -2), ["INSERT INTO run_origins", "INSERT INTO run_launch", "SELECT r.id, r.disk,", "SELECT version FROM"]);
    for (const calls of [fired, made, mapped]) {
      const versions = calls.findIndex(([sql]) => sql.startsWith("SELECT version FROM runners"));
      assert.deepEqual(calls[versions - 1], diskRead(dialect, keys.id));
    }
    assert.match(history[1][0], /^INSERT INTO run_launch /);
    assert.match(history[2][0], dialect.name === "sqlite" ? /rowid = \?/ : /xmin = pg_current_xact_id/);
    assert.deepEqual(history[2].slice(1), dialect.name === "sqlite" ? ["run-1", 0, 42] : ["run-1", 0]);
    const metadata = writes(history).indexOf("INSERT INTO pi_metadata");
    assert.ok(metadata > 2);
    assert.ok(writes(history).indexOf("INSERT INTO learning_ledger") > metadata);
    assert.deepEqual(history.at(-1), ["commit"]);
  });
}

// Check the local wake independently of the database notification above. A
// refusal must restore every column, even if the run and launch were written.
async function fixture(t) {
  const { store, file } = await storeOn(t);
  const db = await raw(file);
  t.after(() => db.close());
  const wakes = [];
  t.after(watchCommandsAt(store.where, (event) => wakes.push(event)));
  async function snapshot() {
    const rows = {};
    for (const table of [
      "agents", "revisions", "agent_panes", "agent_named_panes", "runs", "run_origins", "run_launch", "run_changes",
      "settings", "triggers", "trigger_firings", "learning_ledger", "learning_spend",
      "pi_conversations", "pi_entries", "pi_metadata", "pi_record_ids",
    ]) rows[table] = await db.all(`SELECT * FROM ${table} ORDER BY 1, 2`);
    return { ...rows, wakes: [...wakes] };
  }
  async function refused(work, error) {
    const before = await snapshot();
    await assert.rejects(work, error);
    assert.deepEqual(await snapshot(), before);
  }
  return { store, snapshot, refused };
}

const queued = [{ runId: keys.id, what: "queued" }];

test("one firing starts one run and launch even on duplicate delivery", async (t) => {
  const { store, snapshot, refused } = await fixture(t);
  await agentWithRevision(store);
  await store.triggers.create({
    id: firing.triggerId, agentId: keys.agentId, name: "daily", enabled: true,
    source: { kind: "schedule" }, target: {}, nextAt: T0, catchupWindowS: 60,
  });
  await refused(() => store.triggers.fire(firing, { ...keys, agentId: "other" }), StoreConstraint);
  await fire(store);
  const made = await snapshot();
  assert.equal(made.trigger_firings[0].run_id, keys.id);
  assert.equal(made.run_launch[0].run_id, keys.id);
  assert.deepEqual(made.wakes, queued);
  await refused(() => fire(store, "again"), StoreConstraint);
  await store.agents.archive(keys.agentId, true, { at: "now", reason: "archived" });
  await refused(() => fire(store, "archived"), AgentArchived);
});

test("a pane keeps its origin and initial setting through live and stopping refusals", async (t) => {
  const { store, snapshot, refused } = await fixture(t);
  await agentWithRevision(store);
  await create(store);
  const made = await snapshot();
  assert.equal(made.run_origins[0].run_id, keys.id);
  assert.ok(made.settings.some((row) => row.key === "initial"));
  assert.deepEqual(made.wakes, queued);
  await refused(() => create(store, "second"), PaneLive);
  await store.claim(keys.id, "runner", { leaseMs: 30_000 });
  await store.command(keys.id, { kind: "stop" });
  await refused(() => create(store, "third"), PaneStopping);
});

test("inline conflicts roll back the new revision and never queue a second run", async (t) => {
  const { store, snapshot, refused } = await fixture(t);
  await store.runs.createInline(inline);
  assert.deepEqual((await snapshot()).wakes, queued);
  const run = { ...labelled, id: "second" };
  const again = (revision) => store.runs.createInline({ ...inline, run, revision });
  await refused(() => again({ ...inline.revision, body: { changed: true } }), ExternalBodyConflict);
  await refused(() => again({ ...inline.revision, version: "2", id: "rev-2" }), StoreConstraint);
});

test("only a complete transcript lands with its launch and ledger, without a wake", async (t) => {
  const { store, snapshot, refused } = await fixture(t);
  await agentWithRevision(store);
  const bad = [...imported.transcript, [imported.transcript[0][1]]];
  await refused(() => store.importRun({ ...imported, transcript: bad }), /ID 2 already belongs to entry/);
  await store.importRun(imported);
  const history = await snapshot();
  assert.equal(history.runs[0].outcome, "completed");
  assert.equal(history.pi_entries.length, 1);
  assert.equal(history.learning_ledger[0].job_usd, 0.25);
  assert.deepEqual(history.wakes, []);
  await refused(() => store.importRun({ ...imported, id: "duplicate" }), StoreConstraint);
});
