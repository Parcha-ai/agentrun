// The store's half of a run's fetch group (Runs.fetchScope), on SQLite and on Postgres (store-target.mjs): the name a
// run's web_fetch reads are counted under with other runs', and what gave it. The run's own workspace, else its agent's,
// wins over the group its start named (a workspace's runs are counted as the workspace's); a run with neither is counted
// alone (null); a run that is not there is undefined. fetch-budget.ts says a grouped run's refusal in its account's words.
import assert from "node:assert/strict";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";
import { client, dropSchema, freshSchema, PG_URL, postgresOnly } from "./store-target.mjs";

const { migrate, migrationsIn, openPostgresStore, runnerFloorOf } = await import("../dist/store/index.js");

test("a run's fetch scope is its workspace, its own then its agent's, else the group its start named, each said with what gave it; null for neither, undefined for no run", async (t) => {
  const { store } = await storeOn(t);
  await store.agents.create({ id: "shared", name: "shared" }, { id: "rev-shared", kind: "agentic", body: { instructions: "Answer." } });
  await store.agents.create({ id: "scoped", name: "scoped", workspace: "team:agent" }, { id: "rev-scoped", kind: "agentic", body: { instructions: "Answer." } });
  await store.runs.create({ id: "grouped", agentId: "shared", revisionId: "rev-shared", fetchGroup: "team:one" });
  await store.runs.create({ id: "own-workspace", agentId: "shared", revisionId: "rev-shared", workspace: "team:run", fetchGroup: "team:one" });
  await store.runs.create({ id: "agent-workspace", agentId: "scoped", revisionId: "rev-scoped", fetchGroup: "team:one" });
  await store.runs.create({ id: "alone", agentId: "shared", revisionId: "rev-shared" });

  assert.deepEqual(await store.runs.fetchScope("grouped"), { name: "team:one", by: "group" });
  assert.deepEqual(await store.runs.fetchScope("own-workspace"), { name: "team:run", by: "workspace" }, "its own workspace wins over its group");
  assert.deepEqual(await store.runs.fetchScope("agent-workspace"), { name: "team:agent", by: "workspace" }, "its agent's workspace wins over its group");
  assert.equal(await store.runs.fetchScope("alone"), null, "a run of no workspace and no group is counted alone");
  assert.equal(await store.runs.fetchScope("run-missing"), undefined);
});

// Postgres migration 0040 only adds the column: a store at 0039 (the build before) keeps every run it has, each with no
// group, so each is counted as it was (alone, being in no workspace); a run started after names its own group.
test("Postgres migration 0040 adds runs.fetch_group to a store at 0039: a run kept from before has none and is counted alone, a run started after keeps the group it names, and it moves no runner floor", postgresOnly("the upgrade from 0039"), async (t) => {
  const schema = await freshSchema();
  const sql = await client(schema);
  t.after(async () => {
    await sql.end();
    await dropSchema(schema);
  });
  await migrate(sql, schema, Date.now(), migrationsIn().filter((m) => m.version <= 39));
  const column = async () => (await sql.query("SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'runs' AND column_name = 'fetch_group'", [schema])).rowCount;
  assert.deepEqual([(await sql.query("SELECT schema_version FROM store_meta")).rows[0].schema_version, await column()], [39, 0], "the build before: version 39, no fetch_group");
  await sql.query("INSERT INTO agents (id, name, created_at) VALUES ('kept', 'kept', 1)");
  await sql.query("INSERT INTO revisions (id, agent_id, kind, body, created_at) VALUES ('rev-kept', 'kept', 'agentic', $1, 1)", [JSON.stringify({ instructions: "Answer." })]);
  await sql.query("INSERT INTO runs (id, agent_id, revision_id, state, started_at) VALUES ('run-kept', 'kept', 'rev-kept', 'ended', 1)");

  const store = await openPostgresStore({ url: PG_URL, schema });
  t.after(() => store.close());
  // This build's server takes it to its latest (40 or later), adding the column on the way.
  const latest = migrationsIn().at(-1).version;
  assert.ok(latest >= 40);
  assert.deepEqual([(await store.schemaState()).version, await column()], [latest, 1], `this build's server takes it to ${latest}, adding the column`);
  assert.deepEqual((await sql.query("SELECT name, runners_breaking FROM schema_migrations WHERE version = 40")).rows, [{ name: "run_fetch_group", runners_breaking: false }]);
  assert.deepEqual(await runnerFloorOf(sql, schema), { version: latest, runnerFloor: migrationsIn().filter((m) => m.breaking).at(-1).version }, "additive: the floor is the latest breaking migration's, never 0040's");
  assert.deepEqual((await sql.query("SELECT id, state, fetch_group FROM runs")).rows, [{ id: "run-kept", state: "ended", fetch_group: null }], "the kept run, as it was, with no group");
  assert.equal(await store.runs.fetchScope("run-kept"), null, "counted alone, as before the migration");

  await store.runs.create({ id: "run-after", agentId: "kept", revisionId: "rev-kept", fetchGroup: "team:one" });
  assert.deepEqual(await store.runs.fetchScope("run-after"), { name: "team:one", by: "group" });
  assert.deepEqual((await sql.query("SELECT id, fetch_group FROM runs ORDER BY id")).rows, [{ id: "run-after", fetch_group: "team:one" }, { id: "run-kept", fetch_group: null }], "the kept run still has none");
});
