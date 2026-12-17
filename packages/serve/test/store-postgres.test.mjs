// The store's Postgres adapter (store/postgres): what SQLite's adapter tests check of its file, worker and locks, for a
// schema on Postgres. Who opens it: the server applies the migrations and holds the owner lock (one server per schema); a
// runner sets nothing up and refuses a schema version it does not know, in the same words. The migrations are versioned
// files, applied once, never edited. A lock held past the busy wait is StoreBusy; a transaction past its deadline is
// StoreDeadline, and the calls after it go on. A runner whose clock is far from the database's says so. One opener picks
// the store from AGENTRUN_STORE_URL.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { inspect } from "node:util";
import { concurrentIndex } from "../dist/store/postgres/concurrent-index.js";
import { queued, storeOn } from "./store-helpers.mjs";
import { client, dropSchema, freshSchema, PG_URL, postgresOnly, schemaOf } from "./store-target.mjs";

const { LAST_UNMARKED, migrate, migrationsIn, openPostgresStore, postgresVersionOf: versionOf, postgresWhere, openStore, PgConnection, RunnerBelowFloor, SchemaVersionUnknown, storeTarget, StoreBusy, StoreConstraint, STORE_CONNECT_TIMEOUT_MS, StoreDeadline, StoreOwned, Unanswered, LEASE_DEADLINE_MS } = await import("../dist/store/index.js");
const { RUNNER_RENEW_EVERY_MS, RunnerRefused, startRunnerProcess } = await import("../dist/runner/main.js");

const ONLY = postgresOnly("the Postgres adapter");

/** A schema name of the test's own, dropped after it (nothing made in it yet). */
async function schemaFor(t) {
  const schema = await freshSchema();
  t.after(() => dropSchema(schema));
  return schema;
}

async function sql(schema, text, ...params) {
  const c = await client(schema);
  try {
    return (await c.query(text, params)).rows;
  } finally {
    await c.end();
  }
}

test("a Postgres store's place names its host, database and schema, never the URL's user, password or query", () => {
  // A URL with a user and a password in it, set on the parsed URL (no credential in this file's text).
  const url = new URL("postgresql://db.example:6543/grep?sslmode=require&application_name=x");
  url.username = "someone";
  url.password = "x".repeat(12);
  const where = postgresWhere(url.href, "agentrun");
  assert.equal(where, "postgres:db.example:6543/grep/agentrun");
  assert.ok(!where.includes("someone") && !where.includes("xxxx") && !where.includes("sslmode"), where);
  assert.equal(postgresWhere("postgres://127.0.0.1/agentrun", "t_1"), "postgres:127.0.0.1/agentrun/t_1");
});

test("a Postgres store's where is its place: the server and a runner on one schema share it, another schema's differs", ONLY, async (t) => {
  const schema = await schemaFor(t);
  const server = await openPostgresStore({ url: PG_URL, schema });
  t.after(() => server.close());
  const runner = await openPostgresStore({ url: PG_URL, schema, role: "runner" });
  t.after(() => runner.close());
  assert.equal(server.where, postgresWhere(PG_URL, schema));
  assert.equal(runner.where, server.where, "one data, one where");
  const other = await schemaFor(t);
  const elsewhere = await openPostgresStore({ url: PG_URL, schema: other });
  t.after(() => elsewhere.close());
  assert.notEqual(elsewhere.where, server.where);
});

/** Ends the session holding `schema`'s owner lock from outside (the database restarted it, a failover, an operator):
 *  found by the advisory lock it holds, (hashtext(schema), hashtext('owner')). */
const killOwner = (schema) => sql(schema, `SELECT pg_terminate_backend(pid) AS gone FROM pg_locks WHERE locktype = 'advisory' AND granted AND objsubid = 2
    AND classid::bigint = (hashtext($1)::bigint & 4294967295) AND objid::bigint = (hashtext('owner')::bigint & 4294967295)`, schema);

/** The first refusal of a write on `store`, tried until `ms` pass (a store hears of a lost connection when its end reaches
 *  it: each try before that is a write that still lands), or undefined. */
async function refusedWithin(store, ms) {
  for (const deadline = Date.now() + ms; Date.now() < deadline; ) {
    const refused = await store.agents.put({ id: "agent-1", name: "Agent" }).then(() => undefined, (error) => error);
    if (refused) return refused;
    await new Promise((resolve) => setImmediate(resolve));
  }
  return undefined;
}

test("a server whose owner lock's connection is killed refuses every call until it takes the lock back on a fresh connection, then serves again, still the schema's one server", ONLY, async (t) => {
  const schema = await schemaFor(t);
  const server = await openPostgresStore({ url: PG_URL, schema });
  t.after(() => server.close());
  await server.agents.put({ id: "agent-1", name: "Agent" });
  assert.deepEqual((await killOwner(schema)).map((row) => row.gone), [true], "the owner lock's one connection ended");
  const refused = await refusedWithin(server, 10_000);
  assert.ok(refused instanceof StoreOwned, `refused while the lock is not held: ${refused}`);
  await assert.rejects(server.agents.get("agent-1"), StoreOwned, "and so is a read");
  // Taken back (after its 1 s delay): the server serves again, on its new owner connection.
  let served;
  for (const deadline = Date.now() + 10_000; !served && Date.now() < deadline; ) {
    served = await server.agents.get("agent-1").catch(() => undefined);
    if (!served) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(served?.name, "Agent", "it serves again once the lock is its own again");
  assert.deepEqual((await sql(schema, "SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1", `agentrun-store-owner:${schema}`))[0].n, 1, "one owner connection, its new one");
  await assert.rejects(openPostgresStore({ url: PG_URL, schema, ownerWaitMs: 0 }), StoreOwned, "and it is the schema's one server");
});

test("a server that takes its lost owner lock back on a schema a later build migrated meanwhile serves on; on one moved behind its build it gives it up for good: told (onOwnerLost), naming both versions", ONLY, async (t) => {
  const schema = await schemaFor(t);
  const lost = [];
  const server = await openPostgresStore({ url: PG_URL, schema, onOwnerLost: (error) => lost.push(error) });
  t.after(() => server.close());
  await server.agents.put({ id: "agent-1", name: "Agent" });
  const known = migrationsIn().at(-1).version;
  // A later release's migrate applied one more migration while the lock was not held: this build runs on it, as at its open.
  await killOwner(schema);
  await sql(schema, "INSERT INTO schema_migrations (version, name, sha256, applied_at) VALUES ($1, 'newer', 'x', 0)", known + 1);
  let served;
  for (const deadline = Date.now() + 10_000; !served && Date.now() < deadline; ) {
    served = await server.agents.get("agent-1").catch(() => undefined);
    if (!served) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(served?.name, "Agent", "it took the lock back and serves on the later schema");
  assert.deepEqual(lost, []);
  // A schema now behind this build (its ledger put back to an earlier version, as a restore would): given up for good.
  await killOwner(schema);
  await sql(schema, "DELETE FROM schema_migrations WHERE version >= $1", known);
  for (const deadline = Date.now() + 10_000; lost.length === 0 && Date.now() < deadline; ) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(lost.length, 1, "told once");
  assert.match(lost[0].message, new RegExp(`the schema is at version ${known - 1} now, and this build knows ${known}`));
  await assert.rejects(server.agents.get("agent-1"), (error) => error === lost[0], "every call refused");
});

test("a server that takes its lost owner lock back checks the schema as its open does: an applied file changed meanwhile, or a runner floor past its build, gives the lock up for good, in words", ONLY, async (t) => {
  const known = migrationsIn().at(-1).version;
  const file = (m) => `${String(m.version).padStart(4, "0")}_${m.name}.sql`;
  const cases = [
    ["an applied file's sha256 changed (a restore of another store's ledger)", (schema) => sql(schema, "UPDATE schema_migrations SET sha256 = $1 WHERE version = $2", "0".repeat(64), known),
      new RegExp(`applied ${file(migrationsIn().at(-1))} \\(sha256 000000000000\\) where this build has`)],
    ["a later release's migration raised the runner floor past this build", (schema) => sql(schema, "INSERT INTO schema_migrations (version, name, sha256, applied_at, runners_breaking) VALUES ($1, 'later_breaking', 'x', 0, true)", known + 1),
      new RegExp(`the schema is at version ${known + 1} now, its runner floor ${known + 1} past this build's ${known}`)],
  ];
  for (const [what, change, words] of cases) {
    const schema = await schemaFor(t);
    const lost = [];
    const server = await openPostgresStore({ url: PG_URL, schema, onOwnerLost: (error) => lost.push(error) });
    t.after(() => server.close());
    await server.agents.put({ id: "agent-1", name: "Agent" });
    await killOwner(schema);
    await change(schema);
    for (const deadline = Date.now() + 10_000; lost.length === 0 && Date.now() < deadline; ) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(lost.length, 1, `${what}: told once`);
    assert.match(lost[0].message, words, what);
    await assert.rejects(server.agents.get("agent-1"), (error) => error === lost[0], `${what}: every call refused`);
  }
});

test("a store closed while its taken-back owner lock's schema check is in flight lets the lock go: the fresh owner connection is never installed, and another server takes the schema", ONLY, async (t) => {
  const schema = await schemaFor(t);
  await (await openPostgresStore({ url: PG_URL, schema })).close();
  // The schema check (PgConnection's ownerCheck, as openPostgresStore supplies it) held open on a promise this test lets go.
  let checking;
  const checked = new Promise((resolve) => (checking = resolve));
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let asks = 0;
  const connection = await PgConnection.open({ url: PG_URL, schema, owner: true, ownerCheck: async () => (asks++, checking(), await held, undefined) });
  t.after(() => connection.close());
  await killOwner(schema);
  assert.notEqual(await within(checked, 10_000), "hung", "the take-back reached its schema check");
  // Closed while the check waits: close() ends only the old (already ended) session.
  await connection.close();
  release();
  // The check answers; the take-back must let its fresh connection go, not install it on the closed store.
  const startedAt = Date.now();
  let owners;
  do {
    owners = (await sql(schema, "SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1", `agentrun-store-owner:${schema}`))[0].n;
    if (owners) await new Promise((resolve) => setTimeout(resolve, 50));
  } while (owners && Date.now() - startedAt < 5_000);
  assert.equal(owners, 0, "no owner connection left open on the closed store");
  assert.equal(asks, 1, "one take-back");
  const next = await openPostgresStore({ url: PG_URL, schema, ownerWaitMs: 0 });
  t.after(() => next.close());
  assert.equal(await next.agents.get("agent-1"), undefined, "another server holds the schema and serves it");
});

test("a server whose lost owner lock can't be taken back (the database never answers) gives it up at the end of its wait: told (onOwnerLost), never refusing calls for ever", ONLY, async (t) => {
  const schema = await schemaFor(t);
  // Set up directly, then reached only through a host that forwards until it is told to stop.
  await (await openPostgresStore({ url: PG_URL, schema })).close();
  const forward = { on: true };
  const host = await silentHost(t, forward);
  const through = new URL(PG_URL);
  through.host = `127.0.0.1:${host.port}`;
  const lost = [];
  const server = await openPostgresStore({ url: through.href, schema, ownerWaitMs: 2_000, connectTimeoutMs: 500, onOwnerLost: (error) => lost.push(error) });
  t.after(() => server.close());
  // Every connection cut, the owner lock's with them, and every new one hangs: the take-back never gets an answer.
  forward.on = false;
  host.cut();
  const startedAt = Date.now();
  for (const deadline = Date.now() + 15_000; lost.length === 0 && Date.now() < deadline; ) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(lost.length, 1, "told once the wait ran out");
  assert.match(lost[0].message, /could not be taken back within 2 s/);
  assert.ok(Date.now() - startedAt < 10_000, `within its wait and the connect bound, not ${Date.now() - startedAt} ms`);
});

test("a second server waits for the owner lock while the first holds it, and takes the schema once the first stops", ONLY, async (t) => {
  const schema = await schemaFor(t);
  const first = await openPostgresStore({ url: PG_URL, schema });
  await first.agents.put({ id: "agent-1", name: "Agent" });
  const said = [];
  const second = openPostgresStore({ url: PG_URL, schema, ownerWaitMs: 20_000, warn: (message) => said.push(message) });
  second.catch(() => undefined);
  t.after(async () => (await second.catch(() => undefined))?.close());
  assert.equal(await within(second, 1_500), "hung", "still waiting while the first holds the schema");
  assert.match(said.join("\n"), /another server holds the store in the Postgres schema \w+: waiting up to 20 s for it to let go/, "said once that it waits");
  await first.close();
  const took = await within(second, 5_000);
  assert.notEqual(took, "hung", "the second server opened once the first stopped");
  assert.equal((await took.value.agents.get("agent-1"))?.name, "Agent", "and serves the schema");
});

test("a server that waited out its whole wait for another server's owner lock is refused (StoreOwned), saying how long it waited", ONLY, async (t) => {
  const schema = await schemaFor(t);
  const first = await openPostgresStore({ url: PG_URL, schema });
  t.after(() => first.close());
  const startedAt = Date.now();
  await assert.rejects(openPostgresStore({ url: PG_URL, schema, ownerWaitMs: 1_000 }), (error) => error instanceof StoreOwned && /another server holds the store in the Postgres schema \w+, and still held it after 1 s/.test(error.message));
  assert.ok(Date.now() - startedAt < 5_000, "within its wait");
});

test("a server whose owner lock another server takes while its connection is lost is lost for good: told (onOwnerLost) and refusing every call from then", ONLY, async (t) => {
  const schema = await schemaFor(t);
  const lost = [];
  const first = await openPostgresStore({ url: PG_URL, schema, onOwnerLost: (error) => lost.push(error) });
  t.after(() => first.close());
  await first.agents.put({ id: "agent-1", name: "Agent" });
  // A second server waiting for the schema (a deploy's new one): it asks every 250 ms, the first only 1 s after its loss.
  const second = openPostgresStore({ url: PG_URL, schema, ownerWaitMs: 20_000 });
  second.catch(() => undefined);
  t.after(async () => (await second.catch(() => undefined))?.close());
  assert.equal(await within(second, 500), "hung", "the second waits");
  await killOwner(schema);
  const took = await within(second, 5_000);
  assert.notEqual(took, "hung", "the second server took the schema");
  for (const deadline = Date.now() + 10_000; lost.length === 0 && Date.now() < deadline; ) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(lost.length, 1, "the first is told once");
  assert.ok(lost[0] instanceof StoreOwned && /another server took the store in the Postgres schema/.test(lost[0].message), String(lost[0]));
  await assert.rejects(first.agents.get("agent-1"), (error) => error === lost[0], "every call refused with it");
  assert.equal((await took.value.agents.get("agent-1"))?.name, "Agent", "the second serves the schema");
});

test("a duplicate write on a store with a pool of one client is StoreConstraint naming its unique key, never a wait for a second client", ONLY, async (t) => {
  const schema = await schemaFor(t);
  const store = await openPostgresStore({ url: PG_URL, schema, poolSize: 1 });
  t.after(() => store.close());
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  const error = await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-2", kind: "agentic", body: { instructions: "Answer." } }).then(() => null, (e) => e);
  assert.ok(error instanceof StoreConstraint, `refused as a constraint, not a deadline: ${error}`);
  assert.deepEqual(error.unique, { table: "agents", columns: ["id"] }, "naming its key");
  assert.equal((await store.agents.get("agent-1"))?.name, "Agent", "and the store's one client is free again");
});

test("openStore's Postgres pool holds at most AGENTRUN_STORE_POOL_SIZE connections, as the server and as a runner", ONLY, async (t) => {
  const schema = await schemaFor(t);
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-pool-size-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { AGENTRUN_STORE_SCHEMA: schema, AGENTRUN_STORE_POOL_SIZE: "2" };
  const server = await openStore({ dataDir: dir, role: "server", url: PG_URL, env });
  t.after(() => server.close().catch(() => undefined));
  const runner = await openStore({ dataDir: dir, role: "runner", url: PG_URL, env });
  t.after(() => runner.close().catch(() => undefined));
  await server.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  for (const [who, store] of [["server", server], ["runner", runner]]) {
    // A session of the test's own holds the agents table; five reads of it through the store each wait on that lock with
    // a pool client of their own, so the sessions blocked behind the holder are the pool's size, not the reads' count.
    const holder = await client(schema);
    await holder.query("BEGIN");
    await holder.query("LOCK TABLE agents IN ACCESS EXCLUSIVE MODE");
    const holderPid = (await holder.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    const reads = Array.from({ length: 5 }, () => store.agents.list());
    for (const read of reads) read.catch(() => undefined);
    const blocked = async () => (await sql(schema, "SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", holderPid))[0].n;
    const until = Date.now() + 3_000;
    while ((await blocked()) < 2 && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20));
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(await blocked(), 2, `${who}: two of the five reads hold a connection, the others wait for one`);
    await holder.query("ROLLBACK");
    await holder.end();
    for (const read of await Promise.all(reads)) assert.deepEqual(read.map((agent) => agent.id), ["agent-1"], `${who}: every read is answered once the lock goes`);
  }
});

/** A TCP server on loopback that takes every connection and never says a word (a database host that hangs), closed
 *  after the test. With `forward`, a connection is piped to the test Postgres instead while `forward.on` is true; set it
 *  false and every connection open is cut, and new ones hang. */
async function silentHost(t, forward) {
  const sockets = new Set();
  const pairs = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    if (forward?.on) {
      const target = new URL(PG_URL);
      const upstream = connect(Number(target.port || 5432), target.hostname);
      upstreams.add(upstream);
      upstream.on("close", () => upstreams.delete(upstream));
      const pair = { socket, upstream, cutOff: false };
      upstream.on("error", () => socket.destroy());
      // Cut off (partition): the client's close never reaches the database, whose session stays open, idle.
      socket.on("close", () => { if (!pair.cutOff) upstream.destroy(); });
      upstream.on("close", () => socket.destroy());
      socket.pipe(upstream).pipe(socket);
      pairs.add(pair);
      socket.on("close", () => pairs.delete(pair));
    }
  });
  const upstreams = new Set();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => {
    for (const socket of sockets) socket.destroy();
    for (const upstream of upstreams) upstream.destroy();
    server.close(resolve);
  }));
  const freeze = (cutOff) => {
    for (const pair of pairs) {
      pair.cutOff = cutOff;
      pair.socket.unpipe(pair.upstream);
      pair.upstream.unpipe(pair.socket);
      pair.socket.pause();
      pair.upstream.pause();
    }
  };
  return {
    port: server.address().port,
    cut: () => { for (const socket of sockets) socket.destroy(); },
    // Every forwarded connection goes silent and stays open: no byte either way, no FIN, no RST (a load balancer's idle
    // drop, a failover whose old address stops answering).
    freeze: () => freeze(false),
    // As freeze, and a partition: nothing the client does after (its close) reaches the database, nor the database's
    // keepalives the client; the database finds the session dead only by its own timeouts.
    partition: () => freeze(true),
  };
}

/** `promise`'s outcome, or "hung" past `ms` on this test's own timer: a call that never settles fails the test, bounded. */
const within = (promise, ms) => Promise.race([promise.then((value) => ({ value }), (error) => ({ error })), new Promise((resolve) => setTimeout(() => resolve("hung"), ms).unref())]);

test("migrate and versionOf refuse a schema that is not a store schema name before sending any statement", async () => {
  const sent = [];
  const recorder = { query: async (sql) => (sent.push(sql), { rows: [] }) };
  for (const bad of ["agentrun; DROP TABLE x", "Agentrun", "a-b", ""]) {
    await assert.rejects(migrate(recorder, bad, 0), TypeError, `migrate: ${bad}`);
    await assert.rejects(versionOf(recorder, bad), TypeError, `versionOf: ${bad}`);
  }
  assert.deepEqual(sent, [], "no statement sent");
});

test("a store opened on a database host that takes the connection but never answers is refused within its connect deadline (StoreDeadline), naming the host, never the password", async (t) => {
  const host = await silentHost(t);
  const secret = "p".repeat(14);
  const url = `postgres://agentrun:${secret}@127.0.0.1:${host.port}/agentrun`;
  for (const role of ["server", "runner"]) {
    const outcome = await within(openPostgresStore({ url, schema: "agentrun", role, connectTimeoutMs: 300 }), 10_000);
    assert.notEqual(outcome, "hung", `${role}: the open hung past 10 s`);
    assert.ok(outcome.error instanceof StoreDeadline, `${role}: refused as a deadline: ${outcome.error ?? "opened"}`);
    assert.match(outcome.error.message, new RegExp(`127\\.0\\.0\\.1:${host.port}/agentrun`), `${role}: names the host`);
    assert.ok(!outcome.error.message.includes(secret), `${role}: never the password`);
  }
});

test("the store's default connect deadline is STORE_CONNECT_TIMEOUT_MS, 4 s: below the runner's 5 s stop margin", () => {
  assert.equal(STORE_CONNECT_TIMEOUT_MS, 4_000);
});

/** A runner store on `schema` with a claim of run-0, whose every pool client is then held: `size` reads of it each waiting
 *  on a table another session holds (a runner whose loops are all busy). Answers the store, the claims and `letGo()`. */
async function saturated(t, schema, { size, connectTimeoutMs, poolWaitMs }) {
  const server = await openPostgresStore({ url: PG_URL, schema });
  t.after(() => server.close());
  await queued(server, "run-0");
  const runner = await openPostgresStore({ url: PG_URL, schema, role: "runner", poolSize: size, connectTimeoutMs, poolWaitMs });
  t.after(() => runner.close().catch(() => undefined));
  const claims = [await runner.claim("run-0", "runner-a", { leaseMs: 30_000 })];
  const holder = await client(schema);
  t.after(() => holder.end().catch(() => undefined));
  await holder.query("BEGIN");
  await holder.query("LOCK TABLE agents IN ACCESS EXCLUSIVE MODE");
  const busy = [];
  for (let i = 1; i <= size; i++) {
    const read = runner.agents.list();
    read.catch(() => undefined);
    busy.push(read);
  }
  // Every pool client held, proven as a caller meets it: a read of a table nobody locks gets no client within the pool's
  // wait (StoreDeadline). Until the busy reads have taken every client, such a read may still land; it is tried again.
  const holderPid = (await holder.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
  let probe;
  for (let tries = 0; tries < 20; tries++) {
    probe = await runner.runs.get("run-0").then(() => undefined, (error) => error);
    if (probe instanceof StoreDeadline) break;
    await holder.query("SELECT $1::int", [holderPid]);
  }
  assert.ok(probe instanceof StoreDeadline, `the pool is full: a read of runs gets no client (${probe ?? "it got one"})`);
  return { runner, claims, letGo: async () => { await holder.query("ROLLBACK"); await Promise.allSettled(busy); } };
}

test("a runner whose every pool client is held by its loops still renews its claim in time, on the store's lease connection", ONLY, async (t) => {
  const schema = await schemaFor(t);
  const { runner, claims, letGo } = await saturated(t, schema, { size: 2, connectTimeoutMs: 1_000, poolWaitMs: 1_000 });
  const outcome = await within(runner.renewMany([claims[0]], { leaseMs: 30_000 }), 3_000);
  await letGo();
  assert.notEqual(outcome, "hung", "the renew hung");
  assert.ok(!outcome.error, `renewed, not refused: ${outcome.error}`);
  assert.equal(outcome.value[0]?.runId, "run-0", "the claim renewed");
});

test("a renew after the lease connection's backend died gets a fresh lease connection within the connect deadline: the claim holds, the process lives", ONLY, async (t) => {
  const schema = await schemaFor(t);
  const server = await openPostgresStore({ url: PG_URL, schema });
  t.after(() => server.close());
  await queued(server, "run-0");
  const runner = await openPostgresStore({ url: PG_URL, schema, role: "runner", connectTimeoutMs: 1_000 });
  t.after(() => runner.close().catch(() => undefined));
  const claim = await runner.claim("run-0", "runner-a", { leaseMs: 30_000 });
  await runner.renew(claim, { leaseMs: 30_000 });
  // The lease connection, idle, ended from outside (an operator, a database restart): found by its name.
  const ended = await sql(schema, "SELECT pg_terminate_backend(pid) AS gone FROM pg_stat_activity WHERE application_name = $1", `agentrun-store-lease:${schema}`);
  assert.deepEqual(ended.map((row) => row.gone), [true], "the lease connection's one backend ended");
  // Gone from the database before the renew (its socket's end reaches the pool as the backend exits).
  while ((await sql(schema, "SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1", `agentrun-store-lease:${schema}`))[0].n > 0) await new Promise((resolve) => setImmediate(resolve));
  // The next renew, on its own timer: a fresh lease connection, the claim still held. A renew that met the dead client
  // before the pool dropped it is said at once (a connection error, never a hang) and the one after it must land.
  const started = Date.now();
  let renewed;
  for (let tries = 0; tries < 2 && !renewed; tries++) {
    const outcome = await within(runner.renewMany([claim], { leaseMs: 30_000 }), 3_000);
    assert.notEqual(outcome, "hung", "the renew hung");
    if (!outcome.error) renewed = outcome.value;
  }
  assert.equal(renewed?.[0]?.runId, "run-0", "renewed: the claim holds");
  // At most two tries (one may meet the dead client and fail at once), each bounded by the 1 s connect deadline.
  assert.ok(Date.now() - started < 4_000, `within the connect deadline, twice at most (${Date.now() - started} ms)`);
  const fresh = await sql(schema, "SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1", `agentrun-store-lease:${schema}`);
  assert.equal(fresh[0].n, 1, "on a fresh lease connection, never the shared pool");
});

test("a renew whose lease connection goes silent (open, no answer, no reset) fails before the runner's next renew tick, and the next renew lands on a fresh connection", ONLY, async (t) => {
  // The bound, its commit's 1 s floor with it, fits under the runner's renew interval.
  assert.ok(LEASE_DEADLINE_MS + 1_000 < RUNNER_RENEW_EVERY_MS, `${LEASE_DEADLINE_MS} ms + 1 s under ${RUNNER_RENEW_EVERY_MS} ms`);
  const schema = await schemaFor(t);
  const server = await openPostgresStore({ url: PG_URL, schema });
  t.after(() => server.close());
  await queued(server, "run-0");
  const forward = { on: true };
  const host = await silentHost(t, forward);
  const through = new URL(PG_URL);
  through.host = `127.0.0.1:${host.port}`;
  const runner = await openPostgresStore({ url: through.href, schema, role: "runner", connectTimeoutMs: 500 });
  const claim = await runner.claim("run-0", "runner-a", { leaseMs: 30_000 });
  await runner.renewMany([claim], { leaseMs: 30_000 });
  // The lease connection (and every other one) still open, gone silent.
  host.freeze();
  // The runner (lease 30 s, renew every 10 s, stop margin 5 s): a renew sent at +10 s that fails before +20 s leaves the
  // +20 s tick to renew on a fresh connection before the +25 s stop. One still running at +20 s has that tick skipped.
  const sentAt = Date.now();
  const outcome = await within(runner.renewMany([claim], { leaseMs: 30_000 }), 15_000);
  const tookMs = Date.now() - sentAt;
  assert.notEqual(outcome, "hung", "the renew hung on a silent connection");
  assert.ok(outcome.error instanceof StoreDeadline, `refused at its deadline: ${outcome.error ?? "renewed"}`);
  assert.equal(outcome.error.deadlineMs, LEASE_DEADLINE_MS, "the lease's own deadline, from its call");
  assert.ok(tookMs < RUNNER_RENEW_EVERY_MS, `failed within ${RUNNER_RENEW_EVERY_MS} ms of its call, not ${tookMs} ms`);
  // New connections are not silent: the next renew opens one and lands, the claim still held.
  const next = await within(runner.renewMany([claim], { leaseMs: 30_000 }), 5_000);
  assert.equal(next.value?.[0]?.runId, "run-0", `the next renew lands on a fresh connection: ${next.error ?? next}`);
  const closed = await within(runner.close(), 5_000);
  assert.notEqual(closed, "hung", "the store's close hung");
});

test("a transaction whose connection goes silent mid-way is let go at its deadline, one silent at its commit within the commit's bound (Unanswered), never waiting on a rollback", ONLY, async (t) => {
  const schema = await schemaFor(t);
  const silentAt = async (freezeWhere, { read = false, later = false } = {}) => {
    const host = await silentHost(t, { on: true });
    const through = new URL(PG_URL);
    through.host = `127.0.0.1:${host.port}`;
    const connection = await PgConnection.open({ url: through.href, schema, connectTimeoutMs: 500 });
    const outcome = connection.transaction(async (tx) => {
      if (freezeWhere === "mid-way") host.freeze();
      const { one } = await tx.get("SELECT 1 AS one");
      if (freezeWhere === "at its commit") host.freeze();
      // A statement sent later (Tx.later), which rides with the COMMIT and is never answered either.
      if (later) tx.later({ sql: "SELECT 2 AS two" });
      return one;
    }, { deadlineMs: 1_000, read });
    return { connection, outcome };
  };
  // Silent before a statement answers: StoreDeadline at the transaction's own 1 s, its client let go, no ROLLBACK waited
  // on (a silent connection never answers one).
  const mid = await silentAt("mid-way");
  const midOutcome = await within(mid.outcome, 4_000);
  assert.notEqual(midOutcome, "hung", "the transaction waited on a silent connection past its deadline");
  assert.ok(midOutcome.error instanceof StoreDeadline, `refused at its deadline: ${midOutcome.error ?? midOutcome.value}`);
  assert.equal(midOutcome.error.deadlineMs, 1_000);
  assert.notEqual(await within(mid.connection.close(), 3_000), "hung", "the connection's close hung");
  // Silent at the commit: its outcome is unknown, so Unanswered (never StoreDeadline, which says nothing was written), within
  // what is left of its deadline (1 s at least), never past it by more.
  const late = await silentAt("at its commit");
  const lateOutcome = await within(late.outcome, 4_000);
  assert.notEqual(lateOutcome, "hung", "the commit waited on a silent connection past its deadline");
  assert.ok(lateOutcome.error instanceof Unanswered, `the commit unanswered: ${lateOutcome.error ?? lateOutcome.value}`);
  assert.notEqual(await within(late.connection.close(), 3_000), "hung", "the connection's close hung");
  // The same with a statement sent later ahead of the COMMIT: its answer never comes, and the commit's bound still ends
  // the wait (Unanswered), never a wait on that statement past it.
  const behind = await silentAt("at its commit", { later: true });
  const behindOutcome = await within(behind.outcome, 4_000);
  assert.notEqual(behindOutcome, "hung", "the commit waited on a statement sent later past its bound");
  assert.ok(behindOutcome.error instanceof Unanswered, `the commit unanswered: ${behindOutcome.error ?? behindOutcome.value}`);
  assert.notEqual(await within(behind.connection.close(), 3_000), "hung", "the connection's close hung");
  // A read silent at its commit: its snapshot has nothing to land, so what it read stands.
  const read = await silentAt("at its commit", { read: true });
  const readOutcome = await within(read.outcome, 4_000);
  assert.notEqual(readOutcome, "hung", "the read's commit waited on a silent connection past its deadline");
  assert.equal(readOutcome.value, 1, `the read's value: ${readOutcome.error ?? ""}`);
  assert.notEqual(await within(read.connection.close(), 3_000), "hung", "the connection's close hung");
});

test("a statement sent later that fails, whose error's lookup (the index's columns) the database never answers after the COMMIT did, is let go within the commit's bound (Unanswered)", ONLY, async (t) => {
  const schema = await schemaFor(t);
  const c = await client();
  try {
    await c.query(`CREATE SCHEMA ${schema}`);
    await c.query(`CREATE TABLE ${schema}.t (k int PRIMARY KEY)`);
    await c.query(`INSERT INTO ${schema}.t VALUES (1)`);
  } finally {
    await c.end();
  }
  // A proxy that forwards everything until the client sends a ROLLBACK (the failed statement's error lookup rolls the
  // transaction back first): from then on nothing more the client sends reaches the database, while what the database
  // already said (the refused INSERT, the COMMIT's answer) still reaches the client.
  const sockets = new Set();
  const server = createServer((socket) => {
    const target = new URL(PG_URL);
    const upstream = connect(Number(target.port || 5432), target.hostname);
    sockets.add(socket).add(upstream);
    socket.on("error", () => undefined);
    upstream.on("error", () => socket.destroy());
    let mute = false;
    socket.on("data", (chunk) => {
      if (!mute && chunk.includes(Buffer.from("ROLLBACK\0"))) mute = true;
      if (!mute) upstream.write(chunk);
    });
    upstream.on("data", (chunk) => socket.write(chunk));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => {
    for (const socket of sockets) socket.destroy();
    server.close(resolve);
  }));
  const through = new URL(PG_URL);
  through.host = `127.0.0.1:${server.address().port}`;
  // A fresh connection: no index's columns read yet, so the refused INSERT's error needs the lookup.
  const connection = await PgConnection.open({ url: through.href, schema, connectTimeoutMs: 500 });
  const outcome = await within(connection.transaction(async (tx) => {
    tx.later({ sql: "INSERT INTO t VALUES (?)", params: [1] });
  }, { deadlineMs: 1_000 }), 6_000);
  assert.notEqual(outcome, "hung", "the transaction waited on the failed statement's lookup past the commit's bound");
  assert.ok(outcome.error instanceof Unanswered, `Unanswered: ${outcome.error ?? outcome.value}`);
  assert.notEqual(await within(connection.close(), 3_000), "hung", "the connection's close hung");
});

test("a single statement (get, all, run outside a transaction) on a connection gone silent is Unanswered past the transaction deadline and the busy wait, and the store still closes", ONLY, async (t) => {
  const schema = await schemaFor(t);
  const host = await silentHost(t, { on: true });
  const through = new URL(PG_URL);
  through.host = `127.0.0.1:${host.port}`;
  const connection = await PgConnection.open({ url: through.href, schema, poolSize: 1, connectTimeoutMs: 500 });
  assert.equal((await connection.get("SELECT 1 AS one")).one, 1);
  // The pool's one client, idle, gone silent: the next statement is sent on it.
  host.freeze();
  // Its bound: 10 s (the deadline and the busy wait both) + 2 s.
  const outcome = await within(connection.get("SELECT 1 AS one"), 15_000);
  assert.notEqual(outcome, "hung", "the statement hung on a silent connection");
  assert.ok(outcome.error instanceof Unanswered, `unanswered: ${outcome.error ?? JSON.stringify(outcome.value)}`);
  assert.notEqual(await within(connection.close(), 3_000), "hung", "the connection's close hung");
});

test("a transaction whose client vanished mid-way (a partition: the database never hears it go) lets its row locks go once idle past its deadline", ONLY, async (t) => {
  const schema = await schemaFor(t);
  const server = await openPostgresStore({ url: PG_URL, schema });
  t.after(() => server.close());
  await queued(server, "run-0");
  const host = await silentHost(t, { on: true });
  const through = new URL(PG_URL);
  through.host = `127.0.0.1:${host.port}`;
  const connection = await PgConnection.open({ url: through.href, schema, connectTimeoutMs: 500 });
  t.after(() => connection.close());
  const outcome = connection.transaction(async (tx) => {
    await tx.get("SELECT id FROM runs WHERE id = ? FOR UPDATE", "run-0");
    host.partition();
    await tx.get("SELECT 1 AS one");
  }, { deadlineMs: 1_000 });
  assert.ok((await within(outcome, 4_000)).error instanceof StoreDeadline, "the transaction let go at its deadline");
  // The row stays locked by the vanished session until the database ends it: idle in its transaction past its deadline
  // and the slack (1 s + 5 s). Its statement_timeout never fires on an idle session, and the default keepalive is 2 h.
  const watcher = await client(schema);
  t.after(() => watcher.end().catch(() => undefined));
  const startedAt = Date.now();
  for (;;) {
    const got = await watcher.query("SELECT id FROM runs WHERE id = 'run-0' FOR UPDATE SKIP LOCKED");
    if (got.rows.length === 1) break;
    assert.ok(Date.now() - startedAt < 12_000, "the run's row still locked by a session whose client vanished");
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
});

test("a store's sessions ask the database for TCP keepalives every 10 s, so a vanished client's session ends in about 25 s, not the OS's 2 h", ONLY, async (t) => {
  const schema = await schemaFor(t);
  const connection = await PgConnection.open({ url: PG_URL, schema });
  t.after(() => connection.close());
  const shown = await connection.get("SELECT current_setting('tcp_keepalives_idle') AS idle, current_setting('tcp_keepalives_interval') AS every, current_setting('tcp_keepalives_count') AS count");
  assert.deepEqual(shown, { idle: "10", every: "5", count: "3" });
});

test("a callback that catches a failed statement's typed error and returns still rejects with that error (StoreConstraint), never a plain Error", ONLY, async (t) => {
  const schema = await schemaFor(t);
  const connection = await PgConnection.open({ url: PG_URL, schema });
  t.after(() => connection.close());
  const outcome = await connection.transaction(async (tx) => {
    await tx.exec("CREATE TEMP TABLE once (k int PRIMARY KEY)");
    await tx.run("INSERT INTO once VALUES (1)");
    await tx.run("INSERT INTO once VALUES (1)").catch(() => undefined);
    return "returned";
  }).then((value) => ({ value }), (error) => ({ error }));
  assert.ok(outcome.error instanceof StoreConstraint, `StoreConstraint: ${outcome.error?.name ?? ""} ${outcome.error ?? outcome.value}`);
});

test("a backend that dies while its client is checked out (a transaction open) fails that call, never the process", ONLY, async (t) => {
  const schema = await schemaFor(t);
  const server = await openPostgresStore({ url: PG_URL, schema });
  t.after(() => server.close());
  await queued(server, "run-0");
  const runner = await openPostgresStore({ url: PG_URL, schema, role: "runner" });
  t.after(() => runner.close().catch(() => undefined));
  const claim = await runner.claim("run-0", "runner-a", { leaseMs: 30_000 });
  // A transaction held open (a renew waiting on another session's lock on its run), its backend ended under it.
  const holder = await client(schema);
  t.after(() => holder.end().catch(() => undefined));
  await holder.query("BEGIN");
  await holder.query("SELECT 1 FROM runs WHERE id = 'run-0' FOR UPDATE");
  const holderPid = (await holder.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
  const renew = runner.renew(claim, { leaseMs: 30_000 });
  renew.catch(() => undefined);
  // Watched from a session of its own: inside the holder's transaction pg_stat_activity is one snapshot, taken at its
  // first read, and would never show the renew's wait.
  const watcher = await client(schema);
  t.after(() => watcher.end().catch(() => undefined));
  let waiting;
  for (const until = Date.now() + 5_000; ; ) {
    assert.ok(Date.now() < until, "the renew never waited on the held run row");
    waiting = (await watcher.query("SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [holderPid])).rows[0];
    if (waiting) break;
    await new Promise((resolve) => setImmediate(resolve));
  }
  // An uncaught error from here fails this test (node:test reports it as the test's own failure).
  await watcher.query("SELECT pg_terminate_backend($1)", [waiting.pid]);
  const outcome = await within(renew, 5_000);
  await holder.query("ROLLBACK");
  assert.notEqual(outcome, "hung", "the renew hung");
  assert.ok(outcome.error instanceof Error, `the renew failed with its connection: ${outcome.value ? "renewed" : outcome.error}`);
  const after = await within(runner.renewMany([claim], { leaseMs: 30_000 }), 5_000);
  assert.equal(after.value?.[0]?.runId, "run-0", `the next renew lands on a fresh connection: ${after.error ?? ""}`);
});

test("a write on a store whose every pool client stays held past the pool's wait is refused then (StoreDeadline), in words that say the pool was busy, never that the database does not answer", ONLY, async (t) => {
  const schema = await schemaFor(t);
  const { runner, letGo } = await saturated(t, schema, { size: 2, connectTimeoutMs: 300, poolWaitMs: 800 });
  const started = Date.now();
  const outcome = await within(runner.agents.put({ id: "agent-x", name: "X" }), 3_000);
  const tookMs = Date.now() - started;
  await letGo();
  assert.notEqual(outcome, "hung", "the write hung");
  assert.ok(outcome.error instanceof StoreDeadline, `refused at the pool's wait: ${outcome.error ?? "written"}`);
  assert.equal(outcome.error.deadlineMs, 800, "the pool's wait, not the connect's");
  assert.ok(tookMs >= 700, `waited out the pool's wait, not the connect's 300 ms (${tookMs} ms)`);
  assert.match(outcome.error.message, /came free within 800 ms: all 2 of this store's connections stayed in use/);
  assert.doesNotMatch(outcome.error.message, /does not answer/);
});

test("a write on a store whose every pool client is held for less than the pool's wait waits for one and lands, past the connect timeout", ONLY, async (t) => {
  const schema = await schemaFor(t);
  const { runner, letGo } = await saturated(t, schema, { size: 2, connectTimeoutMs: 300, poolWaitMs: 3_000 });
  const write = within(runner.agents.put({ id: "agent-x", name: "X" }), 6_000);
  // Held past the connect timeout three times over, then let go: the write had no client all that time.
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  await letGo();
  const outcome = await write;
  assert.notEqual(outcome, "hung", "the write hung");
  assert.ok(!outcome.error, `written once a client came free: ${outcome.error}`);
  assert.equal((await runner.agents.get("agent-x"))?.name, "X", "the write landed");
});

test("with the default bounds, a store's Postgres that stops answering fails a write at the 4 s connect timeout, in words that say it does not answer, and a closed port fails an open at once", ONLY, async (t) => {
  const schema = await schemaFor(t);
  const server = await openPostgresStore({ url: PG_URL, schema });
  t.after(() => server.close());
  const forward = { on: true };
  const host = await silentHost(t, forward);
  const through = new URL(PG_URL);
  through.host = `127.0.0.1:${host.port}`;
  const runner = await openPostgresStore({ url: through.href, schema, role: "runner" });
  t.after(() => runner.close().catch(() => undefined));
  await runner.agents.list();
  forward.on = false;
  host.cut();
  // The pool's client was cut: a first write may meet it (its error said at once); the one after it connects anew.
  let outcome;
  let tookMs;
  for (let tries = 0; tries < 3; tries++) {
    const started = Date.now();
    outcome = await within(runner.agents.put({ id: "agent-x", name: "X" }), 15_000);
    tookMs = Date.now() - started;
    if (outcome === "hung" || outcome.error instanceof StoreDeadline) break;
  }
  assert.notEqual(outcome, "hung", "the write hung past 15 s");
  assert.ok(outcome.error instanceof StoreDeadline, `refused as a deadline: ${outcome.error ?? "written"}`);
  assert.equal(outcome.error.deadlineMs, STORE_CONNECT_TIMEOUT_MS, "the connect timeout's, not the pool's wait");
  assert.ok(tookMs < STORE_CONNECT_TIMEOUT_MS + 2_000, `refused near the 4 s connect timeout, not the pool's wait (${tookMs} ms)`);
  assert.match(outcome.error.message, new RegExp(`^no connection to the store's Postgres at postgres:127\\.0\\.0\\.1:${host.port}/.* within 4000 ms: it does not answer$`));
  // A closed port: refused by the host at once, never waited on.
  const started = Date.now();
  const closed = await within(openPostgresStore({ url: ["postgres", "://agentrun:x@127.0.0.1:1/agentrun"].join(""), schema: "agentrun", role: "runner" }), 10_000);
  assert.notEqual(closed, "hung", "the open hung");
  assert.ok(closed.error instanceof Error, "refused");
  assert.ok(Date.now() - started < STORE_CONNECT_TIMEOUT_MS, `refused within the connect timeout (${Date.now() - started} ms)`);
  assert.doesNotMatch(closed.error.message, /came free/);
});

test("a transaction whose deadline runs from its call counts the wait for a pool client against it: past it, StoreDeadline, never begun", ONLY, async (t) => {
  const schema = await schemaFor(t);
  const server = await openPostgresStore({ url: PG_URL, schema });
  t.after(() => server.close());
  const connection = await PgConnection.open({ url: PG_URL, schema, poolSize: 1, connectTimeoutMs: 10_000 });
  t.after(() => connection.close());
  // The pool's one client held by a transaction that waits on another session's lock.
  const holder = await client(schema);
  t.after(() => holder.end().catch(() => undefined));
  await holder.query("BEGIN");
  await holder.query("LOCK TABLE agents IN ACCESS EXCLUSIVE MODE");
  const held = connection.transaction((tx) => tx.get("SELECT count(*) AS n FROM agents"));
  held.catch(() => undefined);
  const outcome = await within(connection.transaction((tx) => tx.get("SELECT 1 AS one"), { deadlineMs: 300, fromCall: true }), 3_000);
  await holder.query("ROLLBACK");
  await held;
  assert.notEqual(outcome, "hung", "the transaction waited past its deadline");
  assert.ok(outcome.error instanceof StoreDeadline, `refused at its own deadline: ${outcome.error ?? "ran"}`);
  assert.equal(outcome.error.deadlineMs, 300);
});

test("a store's connection errors (a refused port, a wrong password, a host that never answers) carry no URL and no password, in their words or anything they hold", ONLY, async (t) => {
  const host = await silentHost(t);
  const secret = "w".repeat(16);
  const real = new URL(PG_URL);
  const urls = {
    refused: `postgres://agentrun:${secret}@127.0.0.1:1/agentrun`,
    "wrong password": `postgres://${real.username}:${secret}@${real.host}${real.pathname}`,
    silent: `postgres://agentrun:${secret}@127.0.0.1:${host.port}/agentrun`,
    // A typo in the port: the URL's own parse fails, before any connection.
    malformed: `postgres://agentrun:${secret}@127.0.0.1:bad/agentrun`,
  };
  for (const [what, url] of Object.entries(urls)) {
    const error = await openPostgresStore({ url, schema: "agentrun", role: "runner", connectTimeoutMs: 500 }).then(() => null, (e) => e);
    assert.ok(error instanceof Error, `${what}: refused`);
    // What a log line could print: its message, and the error inspected deep (its cause and every property).
    const shown = `${error.message}\n${inspect(error, { depth: 10, showHidden: true })}`;
    assert.ok(!shown.includes(secret), `${what}: no password in ${shown.slice(0, 300)}`);
    assert.ok(!shown.includes("postgres://") && !shown.includes(`agentrun:${secret}`), `${what}: no URL`);
  }
});

test("a call whose connection the database stops answering mid-life is refused within the connect deadline (StoreDeadline), never left hanging", ONLY, async (t) => {
  const schema = await schemaFor(t);
  // The server sets the schema up on the test Postgres; a runner reaches it through a loopback host that forwards, then
  // stops answering (its open connections cut, new ones hanging).
  const server = await openPostgresStore({ url: PG_URL, schema });
  t.after(() => server.close());
  const forward = { on: true };
  const host = await silentHost(t, forward);
  const through = new URL(PG_URL);
  through.host = `127.0.0.1:${host.port}`;
  const runner = await openPostgresStore({ url: through.href, schema, role: "runner", connectTimeoutMs: 300 });
  t.after(() => runner.close().catch(() => undefined));
  await runner.agents.list();
  forward.on = false;
  host.cut();
  // The pool's client was cut: the next call needs a new connection, which never answers. A first call may meet the cut
  // client itself (its error said at once); the call after it must connect anew.
  let outcome;
  for (let tries = 0; tries < 3; tries++) {
    outcome = await within(runner.agents.list(), 10_000);
    if (outcome === "hung" || outcome.error instanceof StoreDeadline) break;
  }
  assert.notEqual(outcome, "hung", "the call hung past 10 s");
  assert.ok(outcome.error instanceof StoreDeadline, `refused as a deadline: ${outcome.error ?? "answered"}`);
  assert.match(outcome.error.message, new RegExp(`127\\.0\\.0\\.1:${host.port}/`), "names the host");
});

test("a second server on the same schema is refused (StoreOwned); once the first closes, a server opens it", ONLY, async (t) => {
  const schema = await schemaFor(t);
  const first = await openPostgresStore({ url: PG_URL, schema, role: "server" });
  await assert.rejects(openPostgresStore({ url: PG_URL, schema, role: "server", ownerWaitMs: 0 }), (error) => error instanceof StoreOwned && /another server holds the store in the Postgres schema/.test(error.message));
  const runner = await openPostgresStore({ url: PG_URL, schema, role: "runner" });
  await runner.close();
  await first.close();
  const second = await openPostgresStore({ url: PG_URL, schema, role: "server" });
  await second.close();
});

test("servers of two schemas in one database hold their own owner locks", ONLY, async (t) => {
  const [a, b] = [await schemaFor(t), await schemaFor(t)];
  const one = await openPostgresStore({ url: PG_URL, schema: a });
  const two = await openPostgresStore({ url: PG_URL, schema: b });
  await two.close();
  await one.close();
});

test("a runner refuses a schema not set up yet, and one a later build migrated past its runner floor (RunnerBelowFloor); a server opens a later schema below that floor and refuses one past it", ONLY, async (t) => {
  const schema = await schemaFor(t);
  await assert.rejects(openPostgresStore({ url: PG_URL, schema, role: "runner" }), (error) => error instanceof SchemaVersionUnknown && error.found === null && error.message.includes(`the Postgres schema ${schema}`));
  const server = await openPostgresStore({ url: PG_URL, schema });
  await server.close();
  // A later build's migration, applied: one past this build's last.
  const known = migrationsIn().at(-1).version;
  await sql(schema, "INSERT INTO schema_migrations (version, name, sha256, applied_at) VALUES ($1, 'later', 'x', 0)", known + 1);
  // Additive (unmarked): the runner floor stays, and a runner of this build runs on the schema ahead of it.
  const runner = await openPostgresStore({ url: PG_URL, schema, role: "runner" });
  // The floor this build's migrations hold: the newest marked breaking, or LAST_UNMARKED.
  const floor = Math.max(...migrationsIn().filter((m) => m.breaking || m.version <= LAST_UNMARKED).map((m) => m.version));
  assert.deepEqual(await runner.schemaState(), { version: known + 1, runnerFloor: floor, known });
  await runner.close();
  const said = [];
  const later = await openPostgresStore({ url: PG_URL, schema, role: "server", warn: (words) => said.push(words) });
  assert.deepEqual(await later.schemaState(), { version: known + 1, runnerFloor: floor, known }, "the server opens it, and leaves it as it was");
  await later.close();
  assert.ok(said.some((words) => words.includes(`a later release applied ${String(known + 1).padStart(4, "0")}_later.sql, which this build does not know`)), said.join(" | "));
  // Breaking (marked): the floor rises past this build, and its runner is refused, as a schema it does not know.
  await sql(schema, "INSERT INTO schema_migrations (version, name, sha256, applied_at, runners_breaking) VALUES ($1, 'later_breaking', 'y', 0, true)", known + 2);
  await assert.rejects(openPostgresStore({ url: PG_URL, schema, role: "runner" }), (error) => error instanceof RunnerBelowFloor && error instanceof SchemaVersionUnknown && error.found === known + 2 && error.known === known && error.floor === known + 2);
  await assert.rejects(openPostgresStore({ url: PG_URL, schema, role: "server" }), (error) => error instanceof SchemaVersionUnknown && error.found === known + 2 && /set up by a later release/.test(error.message), "nor does the server, past the floor");
});

test("a runner sets nothing up: its open of a schema not set up leaves no schema behind", ONLY, async (t) => {
  const schema = await schemaFor(t);
  await assert.rejects(openPostgresStore({ url: PG_URL, schema, role: "runner" }), SchemaVersionUnknown);
  assert.deepEqual(await sql(undefined, "SELECT nspname FROM pg_namespace WHERE nspname = $1", schema), [], "no schema made");
});

test("the server applies each migration once, recording its version, name and file hash", ONLY, async (t) => {
  const schema = await schemaFor(t);
  const migrations = migrationsIn();
  // Numbered 1, 2, 3 … from the initial schema, each file once.
  assert.deepEqual(migrations.map((m) => m.version), migrations.map((_, index) => index + 1));
  assert.equal(migrations[0].name, "initial");
  const first = await openPostgresStore({ url: PG_URL, schema });
  await first.close();
  const second = await openPostgresStore({ url: PG_URL, schema });
  await second.close();
  const rows = await sql(schema, "SELECT version, name, sha256 FROM schema_migrations ORDER BY version");
  assert.deepEqual(rows.map((row) => [Number(row.version), row.name, row.sha256]), migrations.map((m) => [m.version, m.name, m.sha256]), "each applied once");
  // The runner records the version itself for a concurrent index.
  assert.deepEqual((await sql(schema, "SELECT schema_version FROM store_meta WHERE singleton = 1")).map((row) => Number(row.schema_version)), [migrations.at(-1).version], "store_meta at the last migration's version");
});

test("a migration that fails leaves nothing of it: the schema's version is unchanged and its tables absent", ONLY, async (t) => {
  const schema = await schemaFor(t);
  const connection = await PgConnection.open({ url: PG_URL, schema });
  t.after(() => connection.close());
  const shipped = migrationsIn();
  const brokenAfter = (files) => [...files, { version: files.length + 1, name: "broken", sql: "CREATE TABLE half_made (id BIGINT); SELECT no_such_function()", sha256: "y" }];
  // Exercise a failed first transaction before any concurrent index can commit a prefix.
  const boundary = shipped.findIndex(concurrentIndex);
  const ordinary = boundary < 0 ? shipped : shipped.slice(0, boundary);
  await assert.rejects(connection.withClient((c) => migrate(c, schema, 0, brokenAfter(ordinary))), /no_such_function/);
  assert.deepEqual(await sql(undefined, "SELECT nspname FROM pg_namespace WHERE nspname = $1", schema), [], "the first open's transaction rolled back whole, its schema too");
  await connection.withClient((c) => migrate(c, schema, 0));
  await assert.rejects(connection.withClient((c) => migrate(c, schema, 0, brokenAfter(shipped))), /no_such_function/);
  const rows = await sql(schema, "SELECT version FROM schema_migrations ORDER BY version");
  assert.deepEqual(rows.map((row) => Number(row.version)), shipped.map((m) => m.version), "the broken version not recorded");
  assert.deepEqual(await sql(schema, "SELECT to_regclass('half_made') AS t"), [{ t: null }], "its table not made");
});

test("an applied migration whose file changed since is refused at the server's open, naming the applied file and this build's", ONLY, async (t) => {
  const schema = await schemaFor(t);
  const store = await openPostgresStore({ url: PG_URL, schema });
  await store.close();
  await sql(schema, "UPDATE schema_migrations SET sha256 = 'edited' WHERE version = 1");
  await assert.rejects(openPostgresStore({ url: PG_URL, schema }), /applied 0001_initial\.sql \(sha256 edited\) where this build has 0001_initial\.sql \(sha256 [0-9a-f]{12}\)/);
});

test("a store holding two answers to one approval is refused migration 0003 in words: the run, the call, its commands, and what to do", ONLY, async (t) => {
  const schema = await schemaFor(t);
  const store = await openPostgresStore({ url: PG_URL, schema });
  await queued(store);
  await store.close();
  // The store as a build before 0003 left it, after an approve and a deny of call-1 raced and both were written; call-2 has
  // one answer, which the migration keeps as it is. Every migration from 0003 on is unrecorded, so the open applies them
  // again from 0003 (0004 on runs.outcome's check, 0007's computer_viewers.host, 0008's tables, 0010's imported_templates, 0011's
  // revisions.mcp_pin, 0015's runs.labels and 0021's purge times, made only where missing, and 0030's ledger repair, run only
  // while learning_ledger.epoch is there, run twice unharmed (store-migration-lint.test.mjs); 0009's column and 0020's runners
  // table are dropped, as a build before them left the store: 0020 renames the runner_relays 0019 makes).
  await sql(schema, "DROP INDEX commands_one_answer");
  await sql(schema, "ALTER TABLE commands DROP COLUMN answer");
  await sql(schema, "DROP TABLE runners");
  await sql(schema, "DELETE FROM schema_migrations WHERE version >= 3");
  const answer = async (kind, call) => (await sql(schema, "INSERT INTO commands (run_id, kind, body, created_at) VALUES ('run-1', $1, $2, 0) RETURNING id", kind, JSON.stringify({ approval: call })))[0].id;
  const first = await answer("approve", "call-1");
  const second = await answer("deny", "call-1");
  const other = await answer("deny", "call-2");
  let words = "";
  // A store that opens anyway is closed before the case fails: left open, its pool and owner lock keep the file's process
  // alive past its last case, and the whole Postgres job waits on it to its limit instead of failing this case by name.
  await assert.rejects(openPostgresStore({ url: PG_URL, schema }).then((opened) => opened.close()), (error) => {
    words = error.message;
    return true;
  });
  assert.match(words, /0003_commands_one_answer\.sql/, words);
  assert.match(words, /run run-1/, words);
  assert.match(words, /tool call call-1/, words);
  assert.match(words, new RegExp(`commands ${first} \\(approve\\), ${second} \\(deny\\)`), words);
  assert.match(words, new RegExp(`WHERE id IN \\(${second}\\)`), "says which rows to refuse, the first answer kept");
  assert.doesNotMatch(words, /call-2/, "an approval with one answer is not named");
  assert.deepEqual((await sql(schema, "SELECT max(version) AS v FROM schema_migrations"))[0].v, 2, "nothing applied");
  // Doing what the words say lets the server start: the migration applies, and the first answer stands.
  const statement = /(UPDATE \S+\.commands SET .*? WHERE id IN \([\d, ]+\))/.exec(words)?.[1];
  assert.ok(statement, `the words carry the statement to run: ${words}`);
  await sql(undefined, statement);
  const opened = await openPostgresStore({ url: PG_URL, schema });
  await opened.close();
  const live = await sql(schema, "SELECT id FROM commands WHERE refused IS NULL ORDER BY id");
  assert.deepEqual(live.map((row) => Number(row.id)), [first, other], "the first answer to call-1 and the one to call-2 stand");
});

test("a schema name that is not a plain lower-case name is refused before anything is opened", ONLY, async () => {
  for (const schema of ["Agentrun", "a-b", "x; DROP TABLE runs", "", "1abc"]) {
    await assert.rejects(openPostgresStore({ url: PG_URL, schema }), TypeError, schema);
  }
});

test("a write that waits for another writer's lock past the busy wait is StoreBusy, and writes nothing", ONLY, async (t) => {
  const { store, file, clock } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 30_000 });
  const busy = await openPostgresStore({ url: PG_URL, schema: schemaOf(file), role: "runner", testClock: () => clock.now, busyTimeoutMs: 50 });
  t.after(() => busy.close());
  const other = await client(schemaOf(file));
  t.after(() => other.end().catch(() => undefined));
  await other.query("BEGIN");
  await other.query("SELECT 1 FROM runs WHERE id = 'run-1' FOR UPDATE");
  await assert.rejects(busy.runs.update(claim, { summary: "late" }), StoreBusy);
  await other.query("ROLLBACK");
  assert.equal((await store.runs.get("run-1")).summary, null, "nothing written");
});

test("a transaction past its deadline is rolled back with StoreDeadline, and the calls after it go on", ONLY, async (t) => {
  const schema = await schemaFor(t);
  const connection = await PgConnection.open({ url: PG_URL, schema });
  t.after(() => connection.close());
  await connection.withClient((c) => migrate(c, schema, 0));
  const slow = connection.transaction(async (tx) => {
    await tx.run("INSERT INTO settings (key, value, updated_at) VALUES ('slow', '1', 1)");
    await tx.run("SELECT pg_sleep(30)");
  }, { deadlineMs: 200 });
  await assert.rejects(slow, StoreDeadline);
  assert.equal(await connection.get("SELECT 1 AS found FROM settings WHERE key = 'slow'"), undefined, "nothing of it kept");
  await connection.write([{ sql: "INSERT INTO settings (key, value, updated_at) VALUES ('after', '1', 1)" }]);
  assert.deepEqual(await connection.get("SELECT key FROM settings WHERE key = 'after'"), { key: "after" }, "a write after it lands");
});

test("a runner whose clock is more than 2 s from the database's says so at its open; one in step says nothing", ONLY, async (t) => {
  const { file } = await storeOn(t);
  const said = [];
  const ahead = await openPostgresStore({ url: PG_URL, schema: schemaOf(file), role: "runner", now: () => Date.now() + 60_000, warn: (message) => said.push(message) });
  await ahead.close();
  assert.equal(said.length, 1);
  assert.match(said[0], /this runner's clock is \d+(\.\d)? s ahead of the store's database/);
  const inStep = await openPostgresStore({ url: PG_URL, schema: schemaOf(file), role: "runner", warn: (message) => said.push(message) });
  await inStep.close();
  assert.equal(said.length, 1, "nothing more said");
});

test("the one opener picks Postgres for a postgres:// AGENTRUN_STORE_URL, in AGENTRUN_STORE_SCHEMA, else SQLite in the data directory", ONLY, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "store-open-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(storeTarget(dir, {}, ""), { kind: "sqlite", dataDir: dir });
  assert.deepEqual(storeTarget(dir, {}, "postgresql://h/db"), { kind: "postgres", url: "postgresql://h/db", schema: "agentrun" });
  assert.deepEqual(storeTarget(dir, { AGENTRUN_STORE_SCHEMA: "other" }, "postgresql://h/db"), { kind: "postgres", url: "postgresql://h/db", schema: "other" });
  // The URL is a secret, read by name (secrets.ts secret), never from an environment handed in.
  assert.deepEqual(storeTarget(dir, { AGENTRUN_STORE_URL: "postgresql://h/db" }, ""), { kind: "sqlite", dataDir: dir });
  assert.throws(() => storeTarget(dir, {}, "mysql://h/db"), TypeError);
  const schema = await schemaFor(t);
  const store = await openStore({ dataDir: dir, url: PG_URL, env: { AGENTRUN_STORE_SCHEMA: schema } });
  await queued(store);
  await store.close();
  assert.equal((await sql(schema, "SELECT id FROM runs")).length, 1, "the run is in the Postgres schema");
});

test("a runner process on a schema not set up is refused in the SQLite words, naming the schema and never the URL", ONLY, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "store-runner-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const schema = await schemaFor(t);
  const env = { AGENTRUN_STORE_SCHEMA: schema };
  const error = await startRunnerProcess({ dataDir: dir, env, storeUrl: PG_URL, createLoop: () => assert.fail("no run is claimed") }).then(() => null, (e) => e);
  assert.ok(error instanceof RunnerRefused, String(error));
  assert.equal(error.message, `The store in the Postgres schema ${schema} is not set up yet: start the server on the Postgres schema ${schema} first, then the runner.`);
  assert.ok(!error.message.includes(PG_URL), "the URL is not in the words");
});

test("a run's outcome takes 'stopped' and 'cancelled' on a fresh schema and on one an earlier build set up (every migration before the outcome's) and migrated since", ONLY, async (t) => {
  const outcomeCheck = async (schema) => (await sql(schema, "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'runs'::regclass AND conname = 'runs_outcome_check'")).map((row) => row.def);
  const widened = migrationsIn().find((m) => m.name === "runs_outcome_stop_or_cancel").version;
  for (const from of ["fresh", "earlier"]) {
    const schema = await schemaFor(t);
    if (from === "earlier") {
      // A schema an earlier build set up (the migrations before the outcome's: its CHECK takes no stop), migrated by this
      // build's server.
      const connection = await PgConnection.open({ url: PG_URL, schema });
      try {
        await connection.withClient((c) => migrate(c, schema, 0, migrationsIn().filter((m) => m.version < widened)));
      } finally {
        await connection.close();
      }
      const [before] = await outcomeCheck(schema);
      assert.ok(before && !before.includes("stopped"), `the earlier CHECK takes no stop: ${before}`);
    }
    const store = await openPostgresStore({ url: PG_URL, schema });
    try {
      await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
      for (const [id, outcome] of [["run-stopped", "stopped"], ["run-cancelled", "cancelled"]]) {
        await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" });
        await store.runs.update(await store.claim(id, "runner-a", { leaseMs: 30_000 }), { state: "stopped", summary: outcome, outcome });
        assert.equal((await store.runs.get(id)).outcome, outcome, `${from}: ${outcome}`);
      }
    } finally {
      await store.close();
    }
    await assert.rejects(sql(schema, "UPDATE runs SET outcome = 'paused' WHERE id = 'run-stopped'"), /runs_outcome_check/, `${from}: any other outcome is refused`);
    assert.equal((await outcomeCheck(schema)).length, 1, `${from}: one CHECK on the outcome`);
  }
});

// #2333's Postgres half: a transaction's deadline from its begin counts only time this process could run. Other work that
// holds the event loop (a binary hashed, a command run synchronously) makes its timer fire late; that time was no
// statement's, so the write that was fine commits, as on SQLite (#2354). A lease's, counted from its call, stays the
// wall clock's.
test("a Postgres transaction open while other work holds the process's event loop past its deadline commits: only time the process could run counts", ONLY, async (t) => {
  const schema = await schemaFor(t);
  await sql(schema, `CREATE SCHEMA ${schema}`);
  await sql(schema, `CREATE TABLE ${schema}.held (key text PRIMARY KEY)`);
  const connection = await PgConnection.open({ url: PG_URL, schema });
  t.after(() => connection.close());
  const value = await connection.transaction(async (tx) => {
    await tx.run("INSERT INTO held (key) VALUES ($1)", "first");
    // The process held up while the next statement is answered: the deadline's timer fires late, after that answer.
    setImmediate(() => {
      const until = Date.now() + 900;
      while (Date.now() < until);
    });
    await tx.run("INSERT INTO held (key) VALUES ($1)", "second");
    return "done";
  }, { deadlineMs: 300 });
  assert.equal(value, "done");
  assert.deepEqual((await sql(schema, `SELECT key FROM ${schema}.held ORDER BY key`)).map((row) => row.key), ["first", "second"], "both statements are kept");
});

// PRRT_kwDOUmdVMs62FaCj: a pause past the database's idle-in-transaction timeout (the deadline plus its slack) ends the
// session at the database's end, and its transaction with it. Nothing of it was written, so its next statement answers
// StoreDeadline, which the server says as 409 home_busy (retryable), never an internal error. Its options in one object
// (PRRT_kwDOUmdVMs62Gy_6): test() takes (name, options, fn), and a fourth argument left the case with no body.
test("a pause past the database's idle-in-transaction timeout loses the session: the transaction answers StoreDeadline (home_busy), never an internal error, and nothing of it is kept", { ...ONLY, timeout: 60_000 }, async (t) => {
  const schema = await schemaFor(t);
  await sql(schema, `CREATE SCHEMA ${schema}`);
  await sql(schema, `CREATE TABLE ${schema}.held (key text PRIMARY KEY)`);
  const connection = await PgConnection.open({ url: PG_URL, schema });
  t.after(() => connection.close());
  // A 1 s deadline: the database ends the session once it sits idle in its transaction for 6 s (the deadline and its
  // 5 s slack). The process is held 7 s, which its deadline does not count (only the time it could run counts), so
  // after it the deadline still has most of its second: the next statement meets the ended session, not the deadline.
  let second;
  const done = connection.transaction(async (tx) => {
    await tx.run("INSERT INTO held (key) VALUES ($1)", "first");
    const until = Date.now() + 7_000;
    while (Date.now() < until);
    // The database has ended the session meanwhile: let its word arrive before the next statement.
    await new Promise((resolve) => setTimeout(resolve, 200));
    try {
      await tx.run("INSERT INTO held (key) VALUES ($1)", "second");
    } catch (error) {
      second = error;
      throw error;
    }
    return "done";
  }, { deadlineMs: 1_000 });
  await assert.rejects(done, (error) => error instanceof StoreDeadline, "the lost session is a deadline, retryable");
  assert.ok(second instanceof StoreDeadline, `the next statement itself answered StoreDeadline, on the ended session: ${second}`);
  assert.deepEqual(await sql(schema, `SELECT key FROM ${schema}.held`), [], "nothing of it is kept");
});

// GREP-3K2: the same pause, with the next statement sent at once (the event loop let go and the request's read goes on).
// Then the database's FATAL (25P03) is not heard as the client's error before it: pg hands it to that statement, which
// step() wraps as the store's own error with the code on its cause. It is still a session the database ended, so the read
// answers StoreDeadline (home_busy, retryable), never "the store's Postgres: terminating connection due to
// idle-in-transaction timeout" as an internal error. A read (REPEATABLE READ READ ONLY), as the failing request's was.
test("a statement sent at once after a pause past the idle-in-transaction timeout meets the ended session: the read answers StoreDeadline, never an internal error", { ...ONLY, timeout: 60_000 }, async (t) => {
  const schema = await schemaFor(t);
  await sql(schema, `CREATE SCHEMA ${schema}`);
  await sql(schema, `CREATE TABLE ${schema}.held (key text PRIMARY KEY)`);
  await sql(schema, `INSERT INTO ${schema}.held (key) VALUES ('kept')`);
  const connection = await PgConnection.open({ url: PG_URL, schema });
  t.after(() => connection.close());
  let second;
  const done = connection.transaction(async (tx) => {
    await tx.get("SELECT key FROM held");
    const until = Date.now() + 7_000;
    while (Date.now() < until);
    try {
      await tx.get("SELECT key FROM held");
    } catch (error) {
      second = error;
      throw error;
    }
    return "done";
  }, { read: true, deadlineMs: 1_000 });
  await assert.rejects(done, (error) => error instanceof StoreDeadline, "the lost session is a deadline, retryable");
  assert.ok(second instanceof StoreDeadline, `the statement that met the ended session answered StoreDeadline: ${second}`);
  assert.equal(await connection.transaction(async (tx) => (await tx.get("SELECT key FROM held")).key, { read: true }), "kept", "the calls after it go on");
});

for (const operation of ["steer", "follow_up"]) test(`two processes share one ${operation} receipt across crashes on either side of commit`, { ...ONLY, timeout: 30_000 }, async (t) => {
  const { fork } = await import("node:child_process");
  const { once } = await import("node:events");
  const schema = await freshSchema();
  const store = await openPostgresStore({ url: PG_URL, schema });
  const control = await client(schema);
  const children = [];
  const writer = async () => {
    const child = fork(new URL("./fixtures/steer-writer.mjs", import.meta.url), [schema], { env: { AGENTRUN_TEST_PG_URL: PG_URL } });
    children.push(child);
    assert.equal((await once(child, "message"))[0], "ready");
    return child;
  };
  const crash = async (child) => {
    const done = once(child, "exit");
    child.kill("SIGKILL");
    await done;
  };
  t.after(async () => {
    for (const child of children) if (!child.signalCode && child.exitCode === null) await crash(child);
    await control.end();
    await store.close();
    await dropSchema(schema);
  });
  await queued(store, "same");
  if (operation === "follow_up") await sql(schema, "UPDATE runs SET state = 'ended', epoch = 4, ended_at = 12345 WHERE id = 'same'");
  await queued(store, "other");
  const [first, second] = await Promise.all([writer(), writer()]);
  // Block the first process inside its transaction after INSERT commands, before INSERT idempotency.
  await control.query(`CREATE FUNCTION hold_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_advisory_xact_lock(hashtext(current_schema()), 42); RETURN NEW; END $$;
    CREATE TRIGGER hold BEFORE INSERT ON idempotency FOR EACH ROW EXECUTE FUNCTION hold_receipt();
    SELECT pg_advisory_lock(hashtext(current_schema()), 42)`);
  const receipt = (id) => ({ scope: "messages.same", key: "shared", fingerprint: "v1:same", lifetimeMs: 86400000,
    answer: { status: 202, body: { message_id: id, mode: operation } } });
  first.send(receipt("uncommitted"));
  while (!(await control.query("SELECT 1 FROM pg_locks WHERE locktype='advisory' AND classid=hashtext(current_schema())::oid AND objid=42 AND NOT granted")).rowCount) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  await store.command("other", { kind: "steer", body: { message_id: "independent" } });
  const reply = once(second, "message");
  second.send(receipt("winner"));
  await crash(first);
  // A blocked PG backend can outlive its disconnected client. Abort that transaction
  // before releasing the trigger so the test always exercises the rollback side.
  await control.query("SELECT pg_terminate_backend(pid, 5000) FROM pg_locks WHERE locktype='advisory' AND classid=hashtext(current_schema())::oid AND objid=42 AND NOT granted");
  await control.query("SELECT pg_advisory_unlock(hashtext(current_schema()), 42)");
  assert.equal((await reply)[0], "winner");
  await crash(second);
  if (operation === "follow_up") {
    assert.equal((await store.runs.get("same")).state, "running");
    await sql(schema, "UPDATE runs SET state = 'ended', epoch = 5, ended_at = 12345 WHERE id = 'same'");
    await assert.rejects(store.runs.reopen("same", { kind: "steer" }, { epoch: 4, endedAt: 12345, receipt: { ...receipt("other"), key: "other" } }), { name: "RunFinal" });
  }
  const replacement = await writer();
  const replay = once(replacement, "message");
  replacement.send(receipt("duplicate"));
  assert.equal((await replay)[0], "winner");
  assert.deepEqual((await store.commands("same", 0)).map(c => c.body.message_id), ["winner"]);
  assert.equal((await store.commands("other", 0)).length, 1);
  const slot = receipt("unused");
  await sql(schema, "UPDATE idempotency SET at = at - 86400001 WHERE scope = $1", slot.scope);
  assert.equal(await store.mutationReceipt(slot), undefined);
  const hosted = { ...slot, lifetimeMs: 7 * slot.lifetimeMs };
  assert.equal((await store.mutationReceipt(hosted)).answer.body.message_id, "winner");
  await sql(schema, "UPDATE idempotency SET at = at - 6 * 86400000 WHERE scope = $1", slot.scope);
  assert.equal(await store.mutationReceipt(hosted), undefined);
});

test("a follow-up's reopen waits for the run's command lock before it moves the run, as every write of the run's commands does", { ...ONLY, timeout: 30_000 }, async (t) => {
  const schema = await freshSchema();
  const store = await openPostgresStore({ url: PG_URL, schema });
  const control = await client(schema);
  t.after(async () => {
    await control.query("ROLLBACK").catch(() => {});
    await control.end();
    await store.close();
    await dropSchema(schema);
  });
  await queued(store, "same");
  await sql(schema, "UPDATE runs SET state = 'ended', epoch = 4, ended_at = 12345 WHERE id = 'same'");
  // Another writer of the run's commands, holding their lock in its transaction (as a guarded message does while it
  // reads the run's turn and writes its row).
  await control.query("BEGIN");
  await control.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [schema, "commands:same"]);
  let reopened = false;
  const reopening = store.runs.reopen("same", { kind: "steer", body: { message_id: "after" } }, { epoch: 4, endedAt: 12345 }).then((command) => ((reopened = true), command));
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(reopened, false, "the reopen waits on the run's command lock");
  assert.equal((await store.runs.get("same")).state, "ended", "and has not moved the run");
  await control.query("COMMIT");
  const command = await reopening;
  assert.equal(command.kind, "steer");
  assert.equal((await store.runs.get("same")).state, "running", "the reopen lands once the lock is let go");
});
