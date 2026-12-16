// A runner beside a server of a later release, on Postgres (migrate.ts runnerFloorOf; runner/main.ts watchFloor), and the
// learning rows' release on SQLite too (its SCHEMA_VERSION: a runner that knows an earlier one is refused, loudly). The
// server migrates first, under runners of the earlier release that keep running:
//   - an additive migration leaves the runner floor where it was: a runner of the earlier build opens the schema ahead of
//     it, and one already running finishes its run and goes on claiming;
//   - a breaking migration (its `-- runners: breaking` header) raises the floor to its version: a running runner of an
//     earlier build reads it at its next renewal, claims nothing more, hands its run back for another runner, and its
//     process ends with exit 3; one starting is refused (RunnerBelowFloor);
//   - a runner of a later build than the schema's waits for its server (StoreAwaitsServer: refused, nothing written), and
//     runs once that server migrated.
// "This build" is the earlier release here: the later one is this build's migrations and one more, applied as its server
// would (migrate()).
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { startRunnerProcess, watchFloor } from "../dist/runner/main.js";
import { serveVersion } from "../dist/otel/tracer.js";
import { LAST_UNMARKED, migrate, Unanswered, migrationsIn, openPostgresStore, openSqliteStore, RunnerBelowFloor, runnerFloorOf, runnerOn, StoreAwaitsServer } from "../dist/store/index.js";
import { refuseBelowFloor } from "../dist/store/postgres/migrate.js";
import { SCHEMA_VERSION } from "../dist/store/schema.js";
import { readStoreSchema, STORE_SCHEMA_LOCK_MS } from "../dist/store/store-schema.js";
import { SCHEMA_STATE_MS } from "../dist/store/postgres/store.js";
import { fauxLoops, until } from "./runner-support.mjs";
import { client, dropSchema, freshSchema, PG_URL, postgresOnly } from "./store-target.mjs";

const ONLY = postgresOnly("a runner beside a later server's migrations");
const SEAL = randomBytes(32).toString("base64");
const KNOWN = migrationsIn().at(-1).version;

/** The floor a store that applied this build's migrations up to `version` holds: the newest of them marked breaking, or
 *  LAST_UNMARKED and before. */
const floorAt = (version) => Math.max(...migrationsIn().filter((m) => m.version <= version && (m.breaking || m.version <= LAST_UNMARKED)).map((m) => m.version));

/** A later release adds a nullable column. */
function later(version = KNOWN + 1) {
  const sql = `ALTER TABLE runs ADD COLUMN IF NOT EXISTS skew_note_${version} TEXT COLLATE "C";\nUPDATE store_meta SET schema_version = ${version} WHERE singleton = 1;\n`;
  return { version, name: "later_additive", sql, sha256: createHash("sha256").update(sql).digest("hex") };
}

/** The version of the learning rows' migration (0032_learning_rows.sql), and the version before it: what a runner of the
 *  release before learning rows knows. */
const ROWS = migrationsIn().find((m) => m.name === "learning_rows").version;
/** The SQLite schema version of the release before learning rows: its runner opens only that version. */
const SQLITE_BEFORE_ROWS = 16;

/** A scratch schema dropped at the test's end, with a test client on it. */
async function schemaFor(t) {
  const schema = await freshSchema();
  const sql = await client();
  t.after(async () => {
    await sql.end();
    await dropSchema(schema);
  });
  return { schema, sql };
}

/** The later release's server migrates `schema` to this build's migrations and `more`. */
async function migrateTo(sql, schema, more, floor) {
  await migrate(sql, schema, Date.now(), [...migrationsIn(), ...more]);
  // This build refuses a new breaking migration. Simulate the ledger a later build left for a runner below its floor.
  if (floor) await sql.query(`UPDATE ${schema}.schema_migrations SET runners_breaking = true WHERE version = $1`, [floor]);
}

/** agent-1 and `runs` queued, made by this build's server, which then closes. */
async function setUp(schema, runs) {
  const server = await openPostgresStore({ url: PG_URL, schema });
  try {
    await server.agents.create({ id: "agent-1", name: "Agent one" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
    for (const id of runs) await server.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" });
  } finally {
    await server.close();
  }
}

/** Queues `id` with the one statement the store's runs.create runs (sqlite/store.ts, both stores' code), straight on the
 *  schema: the later server queueing a run on a schema no store of this build may open as a server. */
const queueRaw = (sql, schema, id) => sql.query(`INSERT INTO ${schema}.runs (id, agent_id, revision_id, state, epoch, started_at) VALUES ($1, 'agent-1', 'rev-1', 'queued', 0, $2)`, [id, Date.now()]);

/** A run's row, read straight from the schema. */
const row = async (sql, schema, id) => (await sql.query(`SELECT state, runner FROM ${schema}.runs WHERE id = $1`, [id])).rows[0];

function runner(t, schema, options) {
  const dataDir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-skew-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  return startRunnerProcess({ dataDir, storeUrl: PG_URL, env: { ...process.env, AGENTRUN_STORE_SCHEMA: schema, AGENTRUN_SEAL_KEY: SEAL }, loops: 2, ...options });
}

test("the server records which migrations break runners: the floor is the newest of them, or LAST_UNMARKED", ONLY, async (t) => {
  const { schema, sql } = await schemaFor(t);
  assert.deepEqual(await runnerFloorOf(sql, schema), { version: null, runnerFloor: null }, "nothing set up");
  await migrateTo(sql, schema, []);
  assert.deepEqual(await runnerFloorOf(sql, schema), { version: KNOWN, runnerFloor: floorAt(KNOWN) });
  await migrateTo(sql, schema, [later()]);
  assert.deepEqual(await runnerFloorOf(sql, schema), { version: KNOWN + 1, runnerFloor: floorAt(KNOWN) }, "an additive migration leaves the floor");
  await migrateTo(sql, schema, [later(), later(KNOWN + 2), later(KNOWN + 3)], KNOWN + 2);
  assert.deepEqual(await runnerFloorOf(sql, schema), { version: KNOWN + 3, runnerFloor: KNOWN + 2 }, "a breaking one raises it to its version, and the next additive one leaves it there");
  const marks = (await sql.query(`SELECT version, runners_breaking FROM ${schema}.schema_migrations WHERE version > $1 ORDER BY version`, [KNOWN])).rows;
  assert.deepEqual(marks.map((m) => [Number(m.version), m.runners_breaking]), [[KNOWN + 1, false], [KNOWN + 2, true], [KNOWN + 3, false]]);
});

test("a ledger an earlier server kept, with no breaking marks, has its version as its floor", ONLY, async (t) => {
  const { schema, sql } = await schemaFor(t);
  // An earlier server's ledger: no breaking marks, and so no migration past LAST_UNMARKED (the marks came with 0023).
  await migrate(sql, schema, Date.now(), migrationsIn().slice(0, LAST_UNMARKED));
  await sql.query(`ALTER TABLE ${schema}.schema_migrations DROP COLUMN runners_breaking`);
  assert.deepEqual(await runnerFloorOf(sql, schema), { version: LAST_UNMARKED, runnerFloor: LAST_UNMARKED });
  // This build's server marks it at its next start, and marks each migration it applies past it.
  await migrateTo(sql, schema, []);
  assert.deepEqual(await runnerFloorOf(sql, schema), { version: KNOWN, runnerFloor: floorAt(KNOWN) });
});

test("after additive migrations, a runner of the earlier build opens the schema ahead of it, names every migration it does not know, and runs a run to its end", ONLY, async (t) => {
  const { schema, sql } = await schemaFor(t);
  await setUp(schema, ["run-1"]);
  await migrateTo(sql, schema, [later(), later(KNOWN + 2)]);
  const said = [];
  const started = await runner(t, schema, { name: "runner-old", createLoop: fauxLoops({ turns: 2, turnMs: 10 }).createLoop, warn: (line) => said.push(line) });
  let closed = false;
  t.after(() => (closed ? undefined : started.close()));
  const file = (version) => `${String(version).padStart(4, "0")}_later_additive.sql`;
  assert.deepEqual(said.filter((line) => line.includes("ahead of this build")), [`the Postgres schema ${schema} is at migration ${KNOWN + 2}, ahead of this build's ${KNOWN}: a later release applied ${file(KNOWN + 1)}, ${file(KNOWN + 2)}, which this build does not know. Its runner floor is ${floorAt(KNOWN)}, so this runner runs on them until a later migration raises the floor`], said.join(" | "));
  await until(async () => (await row(sql, schema, "run-1")).state === "ended", "the run ends on the newer schema", 15_000);
  await until(async () => (await row(sql, schema, "run-1")).runner === null, "its release");
  await started.close();
  closed = true;
});

test("an additive migration under a running runner of the earlier build: it finishes its run, goes on claiming, and never stops", ONLY, async (t) => {
  const { schema, sql } = await schemaFor(t);
  await setUp(schema, ["run-1"]);
  const faux = fauxLoops({ turns: 40, turnMs: 25 });
  const started = await runner(t, schema, { name: "runner-old", createLoop: faux.createLoop, floorEveryMs: 50 });
  let closed = false;
  t.after(() => (closed ? undefined : started.close()));
  let outdated;
  void started.outdated.then((why) => (outdated = why));
  await until(async () => (await row(sql, schema, "run-1")).runner === "runner-old", "it holds the run");
  await migrateTo(sql, schema, [later()]);
  // The later server queues one more run on the schema it migrated: the runner, its floor unmoved, claims it (the control
  // for the breaking case below, which queues the same way and is never claimed).
  await queueRaw(sql, schema, "run-2");
  for (const id of ["run-1", "run-2"]) await until(async () => (await row(sql, schema, id)).state === "ended", `${id} ends`, 20_000);
  assert.equal(outdated, undefined, "the floor did not rise: it never stopped");
  assert.deepEqual(faux.loops.map((loop) => loop.claim.runner), ["runner-old", "runner-old"]);
  await started.close();
  closed = true;
});

test("a breaking migration under a running runner of the earlier build: it claims nothing more, hands its run back, and says why", ONLY, async (t) => {
  const { schema, sql } = await schemaFor(t);
  await setUp(schema, ["run-1"]);
  const faux = fauxLoops({ turns: 400, turnMs: 25 });
  const started = await runner(t, schema, { name: "runner-old", createLoop: faux.createLoop, floorEveryMs: 50 });
  let closed = false;
  t.after(() => (closed ? undefined : started.close()));
  await until(async () => (await row(sql, schema, "run-1")).runner === "runner-old", "it holds the run");
  await migrateTo(sql, schema, [later()], KNOWN + 1);
  const why = await Promise.race([started.outdated, new Promise((resolve) => setTimeout(() => resolve("never"), 10_000))]);
  assert.equal(why, `the store is at schema version ${KNOWN + 1}, and its runner floor rose to ${KNOWN + 1}, above the version this runner (agentrun ${serveVersion()}) knows (${KNOWN}): a later server changed the schema in a way this runner cannot run beside`);
  // The later server queues a run now. The runner has a free loop (2, holding 1) and polls every second: it claims nothing.
  await queueRaw(sql, schema, "run-2");
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  assert.deepEqual(await row(sql, schema, "run-2"), { state: "queued", runner: null }, "the run queued after the floor rose is never claimed");
  // The process's stop (runnerMain: runUntilSignalled, then exit 3): the close, its run handed back.
  await started.close();
  closed = true;
  const after = await row(sql, schema, "run-1");
  assert.equal(after.runner, null, "handed back: no runner holds it");
  assert.ok(!["ended", "stopped", "failed"].includes(after.state), `not ended for the stop: ${after.state}`);
  assert.equal(faux.loops.length, 1, "it claimed nothing after the floor rose, with a loop free and a run queued");
  assert.deepEqual(faux.loops.map((loop) => loop.stopCalls.map((call) => call.kind)), [["shutdown"]], "its loop was stopped for a shutdown, to resume elsewhere");
  // A runner of the earlier build starting now is refused, in words that say what to run.
  await assert.rejects(runner(t, schema, { createLoop: fauxLoops().createLoop }), (error) => {
    assert.equal(error.name, "RunnerRefused");
    assert.ok(error.cause instanceof RunnerBelowFloor, String(error.cause));
    assert.equal(error.message, `The store in the Postgres schema ${schema} is at schema version ${KNOWN + 1}, and a runner on it must know version ${KNOWN + 1} or later; this runner (agentrun ${serveVersion()}) knows ${KNOWN}: run a runner of the server's release.`);
    return true;
  });
});

// What a refused runner says names its own build beside the schema versions, so whoever runs a stray runner finds which
// release it is in their own log: the floor read's words, on either store (no database here: the floor read is the store's).
test("a runner whose floor read finds the floor above what it knows says so, naming its agentrun version, the floor and the version it knows", async (t) => {
  const store = { schemaState: async () => ({ version: KNOWN + 1, runnerFloor: KNOWN + 1, known: KNOWN }) };
  const floor = watchFloor(store, KNOWN, 20);
  t.after(() => floor.stop());
  const why = await Promise.race([floor.outdated, new Promise((resolve) => setTimeout(() => resolve("never"), 5_000))]);
  assert.equal(why, `the store is at schema version ${KNOWN + 1}, and its runner floor rose to ${KNOWN + 1}, above the version this runner (agentrun ${serveVersion()}) knows (${KNOWN}): a later server changed the schema in a way this runner cannot run beside`);
});

test("an idle runner of the earlier build, holding no run, reads the floor too: a breaking migration stops it", ONLY, async (t) => {
  const { schema, sql } = await schemaFor(t);
  await setUp(schema, []);
  const started = await runner(t, schema, { name: "runner-idle", createLoop: fauxLoops().createLoop, floorEveryMs: 50 });
  t.after(() => started.close());
  assert.deepEqual(started.runner.held(), [], "it holds nothing");
  await migrateTo(sql, schema, [later()], KNOWN + 1);
  const why = await Promise.race([started.outdated, new Promise((resolve) => setTimeout(() => resolve("never"), 10_000))]);
  assert.match(why, new RegExp(`runner floor rose to ${KNOWN + 1}, above the version this runner \\(agentrun ${serveVersion().replace(/\./g, "\\.")}\\) knows \\(${KNOWN}\\)`));
});

test("a runner of a later build than the schema's waits for its server: refused, nothing written, then it runs once the server migrated", ONLY, async (t) => {
  const { schema, sql } = await schemaFor(t);
  // The earlier release's server left the schema one migration behind this build.
  await migrate(sql, schema, Date.now(), migrationsIn().slice(0, -1));
  const ledger = async () => (await sql.query(`SELECT * FROM ${schema}.schema_migrations ORDER BY version`)).rows;
  const before = await ledger();
  const faux = fauxLoops({ turns: 1, turnMs: 10 });
  await assert.rejects(runner(t, schema, { name: "runner-new", createLoop: faux.createLoop }), (error) => {
    assert.equal(error.name, "RunnerRefused");
    assert.ok(error.cause instanceof StoreAwaitsServer, String(error.cause));
    assert.match(error.message, /is behind this runner: start the server first, which upgrades the store in place, then the runner/);
    return true;
  });
  assert.deepEqual(await ledger(), before, "the runner migrated nothing");
  assert.equal(faux.loops.length, 0, "and claimed nothing");
  // The server of the runner's release migrates, and queues a run: the runner, started again, runs it.
  await setUp(schema, ["run-1"]);
  const started = await runner(t, schema, { name: "runner-new", createLoop: faux.createLoop });
  t.after(() => started.close());
  await until(async () => (await row(sql, schema, "run-1")).state === "ended", "the run ends", 15_000);
  assert.equal(faux.loops[0].claim.runner, "runner-new");
});

test("store-schema reads the live schema and floor beside this build's version, and writes nothing", ONLY, async (t) => {
  const { schema, sql } = await schemaFor(t);
  const env = { ...process.env, AGENTRUN_STORE_SCHEMA: schema };
  const read = () => readStoreSchema("/nonexistent-data-dir", env, PG_URL);
  const where = `the Postgres schema ${schema}`;
  // With AGENTRUN_MIGRATE=off this build's server refuses a store behind it, or none: agentrun-serve migrate goes first.
  const off = async () => (await readStoreSchema("/nonexistent-data-dir", { ...env, AGENTRUN_MIGRATE: "off" }, PG_URL)).server;
  assert.deepEqual(await read(), { store: "postgres", where, schema: null, runnerFloor: null, build: KNOWN, server: "sets up", runner: "refused" });
  assert.equal(await off(), "refuses");
  assert.equal((await sql.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [schema])).rowCount, 0, "no schema made");
  await migrate(sql, schema, Date.now(), migrationsIn().slice(0, -1));
  assert.deepEqual(await read(), { store: "postgres", where, schema: KNOWN - 1, runnerFloor: floorAt(KNOWN - 1), build: KNOWN, server: "migrates", runner: "waits" });
  assert.equal(await off(), "refuses");
  await migrateTo(sql, schema, []);
  assert.deepEqual(await read(), { store: "postgres", where, schema: KNOWN, runnerFloor: floorAt(KNOWN), build: KNOWN, server: "opens", runner: "opens" });
  assert.equal(await off(), "opens");
  await migrateTo(sql, schema, [later()]);
  assert.deepEqual(await read(), { store: "postgres", where, schema: KNOWN + 1, runnerFloor: floorAt(KNOWN), build: KNOWN, server: "opens", runner: "opens" }, "a rollback across an additive migration: this build's server and runner open it");
  await migrateTo(sql, schema, [later(), later(KNOWN + 2)], KNOWN + 2);
  assert.deepEqual(await read(), { store: "postgres", where, schema: KNOWN + 2, runnerFloor: KNOWN + 2, build: KNOWN, server: "refuses", runner: "refused" });
  const ledger = (await sql.query(`SELECT * FROM ${schema}.schema_migrations ORDER BY version`)).rows;
  await read();
  assert.deepEqual((await sql.query(`SELECT * FROM ${schema}.schema_migrations ORDER BY version`)).rows, ledger, "a read changes nothing");
});

/** A link to the test database that forwards until `stall()`, then passes nothing on either way: a database that stopped
 *  answering, its connections still open. */
async function stallingLink() {
  const target = new URL(PG_URL);
  const sockets = new Set();
  let stalled = false;
  const server = createServer((socket) => {
    const upstream = connect(Number(target.port || 5432), target.hostname);
    for (const [from, to] of [[socket, upstream], [upstream, socket]]) {
      sockets.add(from);
      from.on("error", () => undefined);
      from.on("data", (chunk) => void (!stalled && to.writable && to.write(chunk)));
      from.on("close", () => to.destroy());
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = new URL(PG_URL);
  url.host = `127.0.0.1:${server.address().port}`;
  return {
    url: url.toString(),
    stall: () => void (stalled = true),
    close: () => new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(resolve);
    }),
  };
}

test("store-schema behind a server's migration (its lock on the ledger) fails at its lock timeout, never waits it out", ONLY, async (t) => {
  const { schema, sql } = await schemaFor(t);
  await setUp(schema, []);
  // A server migrating holds the ledger: its ALTER TABLE takes it ACCESS EXCLUSIVE until its transaction ends.
  const migrating = await client();
  t.after(() => migrating.end());
  await migrating.query("BEGIN");
  await migrating.query(`LOCK TABLE ${schema}.schema_migrations IN ACCESS EXCLUSIVE MODE`);
  const began = Date.now();
  await assert.rejects(readStoreSchema("/nonexistent-data-dir", { ...process.env, AGENTRUN_STORE_SCHEMA: schema }, PG_URL), (error) => error.code === "55P03" || /lock timeout/i.test(error.message));
  const took = Date.now() - began;
  assert.ok(took >= STORE_SCHEMA_LOCK_MS - 200 && took < STORE_SCHEMA_LOCK_MS + 3_000, `gave up at its lock timeout: ${took} ms`);
  await migrating.query("ROLLBACK");
  assert.equal((await readStoreSchema("/nonexistent-data-dir", { ...process.env, AGENTRUN_STORE_SCHEMA: schema }, PG_URL)).schema, KNOWN, "and reads once the migration is done");
});

test("a floor read on a database that stopped answering gives up at its deadline, dropping its connection: the next read and the close are never held", ONLY, async (t) => {
  const { schema } = await schemaFor(t);
  await setUp(schema, []);
  const link = await stallingLink();
  t.after(() => link.close());
  const store = await openPostgresStore({ url: link.url, schema, role: "runner" });
  assert.equal((await store.schemaState()).version, KNOWN, "read through the link while it answers");
  link.stall();
  const began = Date.now();
  await assert.rejects(store.schemaState(), Unanswered);
  const took = Date.now() - began;
  assert.ok(took >= SCHEMA_STATE_MS - 100 && took < SCHEMA_STATE_MS + 2_000, `gave up at its deadline: ${took} ms`);
  // The close waits for every call in flight: none is left to hold it.
  const closing = Date.now();
  await store.close();
  assert.ok(Date.now() - closing < 5_000, `closed promptly: ${Date.now() - closing} ms`);
});

// Learning rows are runners-breaking: a runner of the release before them commits a run's learning to its git folder and
// settings keys, which this server neither reads nor purges, so it must never run beside this server's store. It is
// refused at its open, in words that name the floor, on either store.
test("the learning rows' migration (0032) is breaking for runners: a schema migrated through it refuses a runner that knows only the version before it", () => {
  const rows = migrationsIn().find((m) => m.version === ROWS);
  assert.equal(rows.breaking, true, `${String(ROWS).padStart(4, "0")}_${rows.name}.sql says "-- runners: breaking" in its leading comment`);
  const state = { version: ROWS, runnerFloor: floorAt(ROWS) };
  assert.equal(state.runnerFloor, ROWS);
  assert.equal(runnerOn(state, ROWS - 1), "refused");
  assert.throws(() => refuseBelowFloor("agentrun", state, ROWS - 1), (error) => error instanceof RunnerBelowFloor && error.floor === ROWS && error.message.includes(`must know version ${ROWS} or later`), "RunnerBelowFloor, naming the floor");
  assert.equal(runnerOn(state, ROWS), "opens", "this build's runner opens it");
});

// The ledger's re-record mark (0034) and the imported packages' workspace keys (0036) are breaking for runners; the
// workspace columns (0033) and the hooked firing column (0035) are additive: the floor this build's Postgres store holds
// is 0036, so a runner of any earlier build is refused, and drains before this build's server starts.
test("the reopened-run ledger mark (0034) and the upload keys (0036) are breaking, the workspace columns (0033) and the hooked firing column (0035) additive: the floor at 36 is 36", () => {
  const all = migrationsIn();
  const byName = (name) => all.find((m) => m.name === name);
  assert.deepEqual([byName("workspace")?.version, byName("workspace")?.breaking], [33, false], "0033_workspace.sql, additive");
  assert.deepEqual([byName("learning_ledger_rerecorded")?.version, byName("learning_ledger_rerecorded")?.breaking], [34, true], "0034_learning_ledger_rerecorded.sql, -- runners: breaking");
  assert.deepEqual([byName("trigger_firing_hooked")?.version, byName("trigger_firing_hooked")?.breaking], [35, false], "0035_trigger_firing_hooked.sql, additive");
  assert.deepEqual([byName("imported_templates_by_workspace")?.version, byName("imported_templates_by_workspace")?.breaking], [36, true], "0036_imported_templates_by_workspace.sql, -- runners: breaking");
  const state = { version: 36, runnerFloor: floorAt(36) };
  assert.equal(state.runnerFloor, 36);
  assert.equal(runnerOn(state, 33), "refused", "a runner that knows the workspace columns only");
  assert.equal(runnerOn(state, 34), "refused", "a runner that knows the ledger mark but not the hooked column");
  assert.equal(runnerOn(state, 35), "refused", "a runner of the build before the upload keys");
  assert.equal(runnerOn(state, 36), "opens", "a runner that knows 36 opens it");
});

// The runner floor (0037) is raised with no change to the schema: a runner of a build before it chooses a model the
// server admits differently (a namespaced gateway id such as agent-model/fireworks/kimi-k3 is refused by its name check
// after its sandbox starts), and such a runner still claims from the same store while it knows 36. Raising the floor is
// the one refusal every runner since the floor's reading (beta.80) obeys: at its next floor read it claims nothing more,
// hands its runs back and exits 3, in words that name the floor and the version it knows.
test("the runner floor (0037) is breaking for runners and changes no table: this build's floor is 37, and a runner of any build that knows 36 is refused", () => {
  const all = migrationsIn();
  const floor = all.find((m) => m.version === 37);
  assert.deepEqual([floor?.name, floor?.breaking], ["runner_floor", true], "0037_runner_floor.sql, -- runners: breaking");
  assert.deepEqual(all.slice(35, 37).map((m) => m.version), [36, 37], "0036 then 0037, in order");
  const statements = floor.sql.replace(/--.*$/gm, "").split(";").map((one) => one.replace(/\s+/g, " ").trim()).filter(Boolean);
  assert.deepEqual(statements, ["UPDATE store_meta SET schema_version = 37 WHERE singleton = 1"], "no statement but the version store_meta keeps, as every migration sets it");
  const state = { version: 37, runnerFloor: floorAt(37) };
  assert.equal(state.runnerFloor, 37);
  assert.equal(runnerOn(state, 36), "refused", "a runner of a build before the floor (every release through this one's predecessor)");
  assert.throws(() => refuseBelowFloor("agentrun", state, 36), (error) => error instanceof RunnerBelowFloor && error.floor === 37 && error.known === 36);
  assert.equal(runnerOn(state, 37), "opens", "this build's runner opens it");
});

test("the conversation opener column (0038) is additive: the floor at 38 stays 37, and a runner that knows 38, or only 37, opens it", () => {
  const all = migrationsIn();
  const opener = all.find((m) => m.version === 38);
  assert.deepEqual([opener?.name, opener?.breaking], ["trigger_conversation_opener", false], "0038_trigger_conversation_opener.sql, additive");
  const state = { version: 38, runnerFloor: floorAt(38) };
  assert.equal(state.runnerFloor, 37);
  assert.equal(runnerOn(state, 36), "refused", "a runner of a build before the floor");
  assert.equal(runnerOn(state, 37), "opens", "a runner that knows 37 opens it: it reads no conversation");
  assert.equal(runnerOn(state, 38), "opens", "a runner that knows 38 opens it");
});

// The panes' tables (0039, EXPERIMENTAL) are breaking for runners: a runner of the build before them reads a pane run's
// launch without its `pane` and would run it as an ordinary run, so the floor rises to 39 and that runner stops claiming.
// Their `cli` check admits the four CLIs a pane is built for in one migration, so a later pane needs none of its own.
test("the panes' migration (0039) is breaking for runners: the floor rises to 39, a runner that knows only 38 is refused, and its CLI check admits codex, pi, claude and agy", () => {
  const all = migrationsIn();
  const panes = all.find((m) => m.version === 39);
  assert.deepEqual([panes?.name, panes?.breaking], ["agent_panes", true], "0039_agent_panes.sql says \"-- runners: breaking\" in its leading comment");
  assert.equal(all.filter((m) => m.version === 37).length, 1, "one 0037, the runner floor");
  assert.equal(all.filter((m) => m.version === 38).length, 1, "one 0038, the conversation opener");
  assert.deepEqual(all.slice(37, 39).map((m) => m.version), [38, 39], "0038 then 0039, in order");
  assert.match(panes.sql, /CREATE TABLE IF NOT EXISTS agent_attaches[\s\S]*CHECK \(cli IN \('codex', 'pi', 'claude', 'agy'\)\)/);
  assert.match(panes.sql, /CREATE TABLE IF NOT EXISTS agent_panes/);
  const state = { version: 39, runnerFloor: floorAt(39) };
  assert.equal(state.runnerFloor, 39);
  assert.equal(runnerOn(state, 38), "refused", "a runner of the build before the panes, which would run a pane run as an ordinary one");
  assert.equal(runnerOn(state, 39), "opens", "this build's runner");
});

// The runs' fetch group (0040) is additive: the column is nullable and a runner of an earlier build neither reads nor
// writes it, so the floor stays where the panes put it and a runner that knows 39 still opens the store.
test("the runs' fetch group column (0040) is additive: the floor at 40 stays 39, and a runner that knows 40, or only 39, opens it", () => {
  const all = migrationsIn();
  const group = all.find((m) => m.version === 40);
  assert.deepEqual([group?.name, group?.breaking], ["run_fetch_group", false], "0040_run_fetch_group.sql, additive");
  assert.equal(all.filter((m) => m.name === "run_fetch_group").length, 1, "one fetch group migration, at 0040");
  assert.deepEqual(all.slice(38, 40).map((m) => m.version), [39, 40], "0039 then 0040, in order");
  assert.match(group.sql, /ALTER TABLE runs ADD COLUMN IF NOT EXISTS fetch_group TEXT/);
  const state = { version: 40, runnerFloor: floorAt(40) };
  assert.equal(state.runnerFloor, 39);
  assert.equal(runnerOn(state, 38), "refused", "a runner of the build before the panes");
  assert.equal(runnerOn(state, 39), "opens", "a runner that knows 39 opens it: it reads no fetch group");
  assert.equal(runnerOn(state, 40), "opens", "this build's runner");
});

// A death's count on the run's attempts (0041) is additive: the column is nullable and a runner of an earlier build
// neither reads nor writes it (it fails a run whose process died at once), so the floor stays at 39; this build's runner,
// which writes it at a death's hand-back and counts it at each claim, waits for a server at 41.
test("the attempts' death column (0041) is additive: the floor at 41 stays 39, a runner that knows 40 opens it, and this build's runner waits for a store at 40", () => {
  const all = migrationsIn();
  const died = all.find((m) => m.version === 41);
  assert.deepEqual([died?.name, died?.breaking], ["run_attempts_died", false], "0041_run_attempts_died.sql, additive");
  assert.equal(all.filter((m) => m.name === "run_attempts_died").length, 1, "one death migration, at 0041");
  assert.deepEqual(all.slice(39, 41).map((m) => m.version), [40, 41], "0040 then 0041, in order");
  assert.match(died.sql, /ALTER TABLE run_attempts ADD COLUMN IF NOT EXISTS died TEXT/);
  const state = { version: 41, runnerFloor: floorAt(41) };
  assert.equal(state.runnerFloor, 39);
  assert.equal(runnerOn(state, 40), "opens", "a runner that knows 40 opens it: it reads no death");
  assert.equal(runnerOn(state, 41), "opens", "this build's runner");
  assert.equal(runnerOn({ version: 40, runnerFloor: floorAt(40) }, 41), "waits", "this build's runner on a store its server has not taken to 41");
});

// A store fault's count on the run's attempts (0042) is additive the same way: a runner of an earlier build neither reads
// nor writes it (it fails a run whose step the store failed at once), so the floor stays at 39; this build's runner, which
// writes it at a store fault's hand-back and counts it at each claim, waits for a server at 42.
test("the attempts' store fault column (0042) is additive: the floor at 42 stays 39, a runner that knows 41 opens it, and this build's runner waits for a store at 41", () => {
  const all = migrationsIn();
  const fault = all.find((m) => m.version === 42);
  assert.deepEqual([fault?.name, fault?.breaking], ["run_attempts_fault", false], "0042_run_attempts_fault.sql, additive");
  assert.equal(all.filter((m) => m.name === "run_attempts_fault").length, 1, "one store fault migration, at 0042");
  assert.deepEqual(all.slice(40, 42).map((m) => m.version), [41, 42], "0041 then 0042, in order");
  assert.match(fault.sql, /ALTER TABLE run_attempts ADD COLUMN IF NOT EXISTS fault TEXT/);
  const state = { version: 42, runnerFloor: floorAt(42) };
  assert.equal(state.runnerFloor, 39);
  assert.equal(runnerOn(state, 41), "opens", "a runner that knows 41 opens it: it reads no store fault");
  assert.equal(runnerOn(state, 42), "opens", "this build's runner");
  assert.equal(runnerOn({ version: 41, runnerFloor: floorAt(41) }, 42), "waits", "this build's runner on a store its server has not taken to 42");
});

// The workflow journal's key rewrite (0043) is breaking for runners: pi-durable 1.8 refuses the NUL a runner of an earlier
// build joins a journal key and an effect id with, and the rewritten keys hold U+0001, which that runner never reads, so
// the floor rises to 43 and that runner stops claiming.
test("the effect key migration (0043) is breaking for runners: the floor rises to 43, and a runner that knows only 42 is refused", () => {
  const all = migrationsIn();
  const rekey = all.find((m) => m.version === 43);
  assert.deepEqual([rekey?.name, rekey?.breaking], ["effect_key_separator", true], "0043_effect_key_separator.sql says \"-- runners: breaking\" in its leading comment");
  assert.deepEqual(all.slice(40, 43).map((m) => m.version), [41, 42, 43], "0041, 0042 then 0043, in order");
  assert.match(rekey.sql, /UPDATE pi_documents/);
  const state = { version: 43, runnerFloor: floorAt(43) };
  assert.equal(state.runnerFloor, 43);
  assert.equal(runnerOn(state, 42), "refused", "a runner of the build before the rewrite, which joins its keys by NUL");
  assert.equal(runnerOn(state, 43), "opens", "this build's runner");
});

// The computer time a lost claim's ledger refused (0044) is a table no runner of an earlier build reads or writes: additive,
// so the floor stays at 43, and the build before it runs beside it.
test("the owed computer time migration (0044) is additive: the floor stays at 43, and a runner that knows 43 opens a store at 44", () => {
  const all = migrationsIn();
  const owed = all.find((m) => m.version === 44);
  assert.deepEqual([owed?.name, owed?.breaking], ["computer_owed", false], "0044_computer_owed.sql, additive");
  assert.deepEqual(all.slice(42, 44).map((m) => m.version), [43, 44], "0043 then 0044, in order");
  assert.match(owed.sql, /CREATE TABLE IF NOT EXISTS computer_owed/);
  const state = { version: 44, runnerFloor: floorAt(44) };
  assert.equal(state.runnerFloor, 43);
  assert.equal(runnerOn(state, 43), "opens", "a runner of the build before it: it never reads the owed time");
  assert.equal(runnerOn(state, 44), "opens", "this build's runner");
  assert.equal(runnerOn({ version: 43, runnerFloor: floorAt(43) }, 44), "waits", "this build's runner on a store its server has not taken to 44");
});

// Each claim's runner build on its attempt (0047) is a nullable column a runner of an earlier build neither reads nor
// writes (its claims leave it null, which the claim rule reads as no build): additive, so the floor stays at 43, and the
// build before it runs beside it; this build's runner, which writes it at each claim, waits for a server at 47.
test("the attempts' runner build column (0047) is additive: the floor stays at 43, a runner that knows 46 opens it, and this build's runner waits for a store at 46", () => {
  const all = migrationsIn();
  const version = all.find((m) => m.version === 47);
  assert.deepEqual([version?.name, version?.breaking], ["run_attempts_version", false], "0047_run_attempts_version.sql, additive");
  assert.equal(all.filter((m) => m.name === "run_attempts_version").length, 1, "one runner build migration, at 0047");
  assert.deepEqual(all.slice(45, 47).map((m) => m.version), [46, 47], "0046 then 0047, in order");
  assert.match(version.sql, /ALTER TABLE run_attempts ADD COLUMN IF NOT EXISTS version TEXT COLLATE "C";/);
  const state = { version: 47, runnerFloor: floorAt(47) };
  assert.equal(state.runnerFloor, 43);
  assert.equal(runnerOn(state, 46), "opens", "a runner of the build before it: it never reads the build");
  assert.equal(runnerOn(state, 47), "opens", "this build's runner");
  assert.equal(runnerOn({ version: 46, runnerFloor: floorAt(46) }, 47), "waits", "this build's runner on a store its server has not taken to 47");
});

test("on SQLite, this build's store is past the release before learning rows: its runner is refused, a later store's runner gets RunnerBelowFloor naming the floor, and an earlier store waits for its server", async (t) => {
  assert.ok(SCHEMA_VERSION > SQLITE_BEFORE_ROWS, `SCHEMA_VERSION (${SCHEMA_VERSION}) is past ${SQLITE_BEFORE_ROWS}, the version a runner before learning rows opens`);
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-skew-sqlite-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "store.sqlite");
  const server = await openSqliteStore({ file });
  const state = await server.schemaState();
  await server.close();
  assert.deepEqual([state.version, state.runnerFloor], [SCHEMA_VERSION, SCHEMA_VERSION]);
  assert.equal(runnerOn(state, SQLITE_BEFORE_ROWS), "refused", "a runner that knows the version before learning rows");
  // A later release's file: this build's runner is refused at its open, its words naming the floor.
  const raw = new DatabaseSync(file);
  raw.exec(`UPDATE store_meta SET schema_version = ${SCHEMA_VERSION + 1}`);
  raw.close();
  await assert.rejects(openSqliteStore({ file, role: "runner" }), (error) => error instanceof RunnerBelowFloor && error.floor === SCHEMA_VERSION + 1 && error.known === SCHEMA_VERSION && error.message.includes(`must know version ${SCHEMA_VERSION + 1} or later`) && error.message.includes(`this runner knows ${SCHEMA_VERSION}`));
  // The release before learning rows' file: a runner of this build waits for its server, which brings it to this version.
  const back = new DatabaseSync(file);
  back.exec(`UPDATE store_meta SET schema_version = ${SQLITE_BEFORE_ROWS}`);
  back.close();
  await assert.rejects(openSqliteStore({ file, role: "runner" }), (error) => error instanceof StoreAwaitsServer);
  const upgraded = await openSqliteStore({ file });
  assert.equal((await upgraded.schemaState()).version, SCHEMA_VERSION);
  await upgraded.close();
  const runner = await openSqliteStore({ file, role: "runner" });
  await runner.close();
});

test("a Postgres schema this build's server migrated through the learning rows refuses a runner of the release before them: RunnerBelowFloor at its open, naming the floor", ONLY, async (t) => {
  const { schema, sql } = await schemaFor(t);
  await migrate(sql, schema, Date.now(), migrationsIn().filter((m) => m.version < ROWS));
  const before = await runnerFloorOf(sql, schema);
  assert.equal(runnerOn(before, ROWS - 1), "opens", "the release before learning rows runs on its own schema");
  // Through the learning rows only: a later breaking migration raises the floor past them.
  await migrate(sql, schema, Date.now(), migrationsIn().filter((m) => m.version <= ROWS));
  const state = await runnerFloorOf(sql, schema);
  assert.equal(state.runnerFloor, ROWS, "the floor rose to the learning rows' migration");
  assert.throws(() => refuseBelowFloor(schema, state, ROWS - 1), (error) => error instanceof RunnerBelowFloor && error.floor === ROWS && error.message.includes(`must know version ${ROWS} or later`));
});
