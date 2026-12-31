// A deployment on Postgres: the server started with AGENTRUN_STORE_URL opens that store (store/open.ts), never SQLite in
// its data directory, and holds the schema's owner lock; a runner started apart (`runner`, beside a `--no-runner` server)
// on the same URL and schema claims and runs what the server's API started, and the server reads it completed. With the
// server on SQLite and the runner on Postgres they are two stores, and the run is never claimed. A role with no CREATE on
// the database starts the server on a schema an administrator made ahead of time and gave it, and is refused, in words that
// say what to do, on a schema that does not exist.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { test } from "node:test";
import pg from "pg";
import { endsWith } from "./fixtures/endings.mjs";
import { agent, client, FAUX, follow, printed, scratch, serve, withEnv } from "./support.mjs";
import { schedule } from "./trigger-support.mjs";
import { client as pgClient, connectionsLeft, dropSchema, freshSchema, PG_URL, postgresOnly } from "./store-target.mjs";

const { migrationsIn, openPostgresStore, StoreOwned } = await import("../dist/store/index.js");

const CLI = new URL("../dist/cli.js", import.meta.url).pathname;
const TOKEN = `ar_test_${"p".repeat(40)}`;
const SEAL = Buffer.alloc(32, 7).toString("base64");

/** `node dist/cli.js ...args` on `env` (no launcher: secrets.ts reads the store URL from its own environment), stopped and
 *  waited for after the test. */
function cli(t, args, env) {
  const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  endsWith(t, async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    await exited;
  });
  return child;
}

/** Stop owned deployment children before teardown touches their schemas or data roots, including after an assertion
 *  fails while a child is still serving. Already-exited children need no further signal. */
async function stopChildren(children) {
  for (const child of [...children].reverse()) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGTERM");
    await exited;
  }
}

/** The environment a server on the Postgres store at `url`, in `schema`, starts with. */
function storeEnv(root, url, schema) {
  return {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: root,
    XDG_CONFIG_HOME: join(root, "config"),
    TMPDIR: process.env.TMPDIR ?? root,
    AGENTRUN_ACCOUNTS: "0",
    AGENTRUN_TOKEN: TOKEN,
    AGENTRUN_SEAL_KEY: SEAL,
    AGENTRUN_STORE_URL: url,
    AGENTRUN_STORE_SCHEMA: schema,
  };
}

/** `text` on the test database as its own user (an administrator), on a client of its own. */
async function admin(text, params = []) {
  const c = await pgClient();
  try {
    return (await c.query(text, params)).rows;
  } finally {
    await c.end();
  }
}

/** A login role of the test's own, not a superuser, with no CREATE on the database (asserted, not assumed), dropped after
 *  the test with what it owns. Answers its name and the test database's URL as that role. */
async function roleWithoutCreate(t) {
  const role = `${await freshSchema()}_role`;
  // A password made here, for a role that lives only as long as the test: none is written in this file.
  const password = randomBytes(18).toString("hex");
  await admin(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '${password}'`);
  endsWith(t, async () => {
    await admin("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1", [role]);
    await admin(`DROP OWNED BY ${role} CASCADE`);
    await admin(`DROP ROLE IF EXISTS ${role}`);
  });
  const [{ db }] = await admin("SELECT quote_ident(current_database()) AS db");
  await admin(`REVOKE CREATE ON DATABASE ${db} FROM ${role}`);
  const [{ can_create: create }] = await admin("SELECT has_database_privilege($1, current_database(), 'CREATE') AS can_create", [role]);
  assert.equal(create, false, "the role has no CREATE on the database, from any grant");
  const url = new URL(PG_URL);
  url.username = role;
  url.password = password;
  return { role, url: url.href };
}

test("a role with no CREATE on the database starts the server on a schema an administrator made ahead of time and gave it, and the server migrates it", { ...postgresOnly("a deployment's Postgres store"), timeout: 120_000 }, async (t) => {
  const { role, url } = await roleWithoutCreate(t);
  const schema = await freshSchema();
  endsWith(t, () => dropSchema(schema));
  await admin(`CREATE SCHEMA ${schema} AUTHORIZATION ${role}`);
  const root = await scratch(t);
  const server = cli(t, ["--data", join(root, "agents"), "--port", "0", "--faux", FAUX, "--no-runner"], storeEnv(root, url, schema));
  const out = await printed(server, /^Open /m);
  const port = Number(/^agentrun-serve on http:\/\/127\.0\.0\.1:(\d+)\/v2 /m.exec(out)[1]);
  const health = await fetch(`http://127.0.0.1:${port}/v2/health`);
  assert.deepEqual({ status: health.status, body: await health.json() }, { status: 200, body: { status: "ok", checks: { store: "ok", disk: "ok" }, read_ahead: { missed: 0, failed: 0 } } });
  const applied = await admin(`SELECT version FROM ${schema}.schema_migrations ORDER BY version`);
  assert.deepEqual(applied.map((row) => Number(row.version)), migrationsIn().map((m) => m.version), "every migration applied to the schema");
  const [{ owner }] = await admin("SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = $1", [schema]);
  assert.equal(owner, role, "the schema is still the one the administrator made for the role");
});

test("a role with no CREATE on the database, on a schema that does not exist, is refused at the server's start, naming the schema and what to do", { ...postgresOnly("a deployment's Postgres store"), timeout: 120_000 }, async (t) => {
  const { url } = await roleWithoutCreate(t);
  const schema = await freshSchema();
  endsWith(t, () => dropSchema(schema));
  const root = await scratch(t);
  const server = cli(t, ["--data", join(root, "agents"), "--port", "0", "--faux", FAUX, "--no-runner"], storeEnv(root, url, schema));
  const refused = await printed(server, /^Open /m).then(() => undefined, (error) => error);
  assert.ok(refused, "the server did not start");
  assert.match(refused.message, /the server exited \(1\)/);
  assert.match(refused.message, new RegExp(`the Postgres schema ${schema} does not exist, and this role may not create it \\(no CREATE on the database\\): create the schema ahead of time, owned by this role, or grant this role CREATE on the database`));
  assert.ok(!refused.message.includes(new URL(url).password), "never the password");
  assert.deepEqual(await admin("SELECT nspname FROM pg_namespace WHERE nspname = $1", [schema]), [], "no schema made");
});

test("a deploy on Postgres: a second server waits for the first's owner lock instead of exiting; when the first's lock is lost it takes the schema and serves, and the first exits 1", { ...postgresOnly("a deployment's Postgres store"), timeout: 180_000 }, async (t) => {
  const schema = await freshSchema();
  const children = [];
  t.after(async () => {
    await stopChildren(children);
    assert.deepEqual(await connectionsLeft([schema]), [], "deployment children have exited before schema teardown");
    await dropSchema(schema);
  });
  const root = await scratch(t);
  const env = storeEnv(root, PG_URL, schema);
  const start = (name) => {
    const child = cli(t, ["--data", join(root, name), "--port", "0", "--faux", FAUX, "--no-runner"], env);
    children.push(child);
    const err = [];
    createInterface({ input: child.stderr }).on("line", (line) => err.push(line));
    const exited = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
    return { child, err, exited };
  };
  const first = start("first");
  const firstPort = Number(/^agentrun-serve on http:\/\/127\.0\.0\.1:(\d+)\/v2 /m.exec(await printed(first.child, /^Open /m))[1]);
  const api = client(`http://127.0.0.1:${firstPort}/v2`, TOKEN);
  assert.equal((await api("POST", "/agents", agent("guide"))).status, 201);
  const run = await api("POST", "/agents/guide/runs", { input: { content: "Read." } });
  const path = `/runs/${run.body.run_id}/messages`;
  const steer = { content: "Use Q3.", expect_mode: "steer" };
  const key = { "idempotency-key": "guided" };
  const accepted = await api("POST", path, steer, key);
  assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
  // The second starts while the first holds the schema (a rolling deploy): it waits, saying so, and never exits.
  const second = start("second");
  const secondUp = printed(second.child, /^Open /m);
  secondUp.catch(() => undefined);
  for (const deadline = Date.now() + 30_000; !second.err.some((line) => /waiting up to \d+ s for it to let go/.test(line)) && Date.now() < deadline; ) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(second.err.some((line) => /another server holds the store in the Postgres schema \w+: waiting up to \d+ s/.test(line)), `the second says it waits: ${second.err.join("\n")}`);
  assert.equal(second.child.exitCode, null, "and has not exited");
  assert.equal((await fetch(`http://127.0.0.1:${firstPort}/v2/health`)).status, 200, "the first serves meanwhile");
  // The first's owner connection ends (a failover): the waiting second takes the schema before the first asks again.
  await admin(`SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND granted AND objsubid = 2
    AND classid::bigint = (hashtext($1)::bigint & 4294967295) AND objid::bigint = (hashtext('owner')::bigint & 4294967295)`, [schema]);
  const secondPort = Number(/^agentrun-serve on http:\/\/127\.0\.0\.1:(\d+)\/v2 /m.exec(await secondUp)[1]);
  assert.equal((await fetch(`http://127.0.0.1:${secondPort}/v2/health`)).status, 200, "the second serves the schema");
  // Independent roots share no local replay file. The replacement still knows the committed message.
  const replacement = client(`http://127.0.0.1:${secondPort}/v2`, TOKEN);
  const replay = await replacement("POST", path, steer, key);
  assert.equal(replay.headers.get("idempotent-replayed"), "true");
  assert.deepEqual(replay.body, accepted.body);
  assert.equal((await admin(`SELECT id FROM "${schema}".commands WHERE run_id = $1`, [run.body.run_id])).length, 1);
  const code = await Promise.race([first.exited, new Promise((resolve) => setTimeout(() => resolve("still running"), 30_000))]);
  assert.equal(code, 1, `the first exits 1 once another server holds its schema: ${first.err.join("\n")}`);
  assert.ok(first.err.some((line) => /another server took the store in the Postgres schema/.test(line)), "saying why");
});

// One server per data root, whatever its store: the store's owner lock holds one store, but a data root also holds what
// the server writes beside it (its token, its seal key, uploads, harness installs, learning folders). Two servers on one
// data root, each on a store of its own (two Postgres schemas, or SQLite and Postgres), would share those: the second is
// refused, naming the data root's lock, once it holds its own store.
for (const [name, secondEnv] of [["its own Postgres schema", (root, schema) => storeEnv(root, PG_URL, schema)], ["SQLite in the data root", (root) => { const { AGENTRUN_STORE_URL: _url, AGENTRUN_STORE_SCHEMA: _schema, ...env } = storeEnv(root, PG_URL, "unused"); return env; }]]) {
  test(`a second server on a data root a server on Postgres holds, on ${name}, is refused: one server per data root, whatever its store`, { ...postgresOnly("a deployment's Postgres store"), timeout: 120_000 }, async (t) => {
    const [one, two] = [await freshSchema(), await freshSchema()];
    const children = [];
    t.after(async () => {
      await stopChildren(children);
      assert.deepEqual(await connectionsLeft([one, two]), [], "data-root children have exited before schema teardown");
      await dropSchema(one);
      await dropSchema(two);
    });
    const root = await scratch(t);
    // A short drain: the second waits for the drain and its margin (31 s) before it refuses.
    const args = ["--data", join(root, "agents"), "--port", "0", "--faux", FAUX, "--no-runner", "--drain-timeout", "1s"];
    const first = cli(t, args, storeEnv(root, PG_URL, one));
    children.push(first);
    const port = Number(/^agentrun-serve on http:\/\/127\.0\.0\.1:(\d+)\/v2 /m.exec(await printed(first, /^Open /m))[1]);
    const second = cli(t, args, secondEnv(root, two));
    children.push(second);
    const refused = await printed(second, /^Open /m).then(() => undefined, (error) => error);
    assert.ok(refused, "the second server did not start");
    assert.match(refused.message, /the server exited \(1\)/);
    assert.match(refused.message, /another server holds this data root/);
    assert.equal((await fetch(`http://127.0.0.1:${port}/v2/health`)).status, 200, "the first serves on");
  });
}

/** `text` on the test database as `url`'s role, answered with its rows, or the error it was refused with. */
async function asRole(url, text) {
  const c = new pg.Client({ connectionString: url });
  c.on("error", () => undefined);
  await c.connect();
  try {
    return await c.query(text).then((result) => result.rows, (error) => error);
  } finally {
    await c.end();
  }
}

test("a least-privilege deployment (a host's three roles): the server as the schema's owner with no CREATE on the database migrates and serves; a runner as a write-only role runs what the server started and may not change the schema; a reader with no grants reads nothing", { ...postgresOnly("a deployment's Postgres store"), timeout: 180_000 }, async (t) => {
  // The roles a host makes (a migrator, a runtime role and a reader): none may create a schema.
  const migrator = await roleWithoutCreate(t);
  const runtime = await roleWithoutCreate(t);
  const reader = await roleWithoutCreate(t);
  // The schema made ahead by an administrator, owned by the migrator. The runtime role reads and writes the migrator's
  // tables through its default privileges, set before the server makes any; the reader is granted nothing.
  const schema = await freshSchema();
  endsWith(t, () => dropSchema(schema));
  await admin(`CREATE SCHEMA ${schema} AUTHORIZATION ${migrator.role}`);
  await admin(`REVOKE ALL ON SCHEMA ${schema} FROM PUBLIC`);
  await admin(`GRANT USAGE ON SCHEMA ${schema} TO ${runtime.role}`);
  await admin(`ALTER DEFAULT PRIVILEGES FOR ROLE ${migrator.role} IN SCHEMA ${schema} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${runtime.role}`);
  await admin(`ALTER DEFAULT PRIVILEGES FOR ROLE ${migrator.role} IN SCHEMA ${schema} GRANT USAGE, SELECT ON SEQUENCES TO ${runtime.role}`);
  const root = await scratch(t);
  const data = join(root, "agents");
  const server = cli(t, ["--data", data, "--port", "0", "--faux", FAUX, "--no-runner"], storeEnv(root, migrator.url, schema));
  const port = Number(/^agentrun-serve on http:\/\/127\.0\.0\.1:(\d+)\/v2 /m.exec(await printed(server, /^Open /m))[1]);
  assert.equal((await fetch(`http://127.0.0.1:${port}/v2/health`)).status, 200, "the server migrated the schema and serves");
  const api = client(`http://127.0.0.1:${port}/v2`, TOKEN);
  assert.equal((await api("POST", "/agents", agent("plain", { place: { mode: "runner" } }))).status, 201);
  const run = await api("POST", "/agents/plain/runs", { input: { content: "Say hello." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  // The runner as the runtime role: it claims, journals and ends the run on its grants alone.
  const runner = cli(t, ["runner", "--data", data, "--faux", FAUX], { ...storeEnv(root, runtime.url, schema), AGENTRUN_RUNNER_NAME: "runner-runtime" });
  const err = [];
  createInterface({ input: runner.stderr }).on("line", (line) => err.push(line));
  const runnerExit = new Promise((resolve) => runner.once("exit", (code) => (err.push(`exited ${code}`), resolve(code))));
  const { last } = await follow(api, run.body.run_id, ["completed", "failed", "cancelled"], { deadlineMs: 90_000 });
  assert.equal(last.status, "completed", `the run, under the runtime role: ${last.status} ${err.join("\n")}`);
  // A faux run ends before the runner's first renew tick, so the renew is driven here, with the runner stopped: a run
  // started through the API is claimed, its claim renewed (its lease moving on) and released, all as the runtime role.
  runner.kill("SIGTERM");
  await runnerExit;
  const queued = await api("POST", "/agents/plain/runs", { input: { content: "Again." } });
  assert.equal(queued.status, 202, JSON.stringify(queued.body));
  const runtimeStore = await openPostgresStore({ url: runtime.url, schema, role: "runner" });
  endsWith(t, () => runtimeStore.close());
  const claim = await runtimeStore.claim(queued.body.run_id, "runner-runtime", { leaseMs: 30_000 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const [renewed] = await runtimeStore.renewMany([claim], { leaseMs: 30_000 });
  assert.ok(renewed.until > claim.until, `the runtime role renews a claim, its lease moved on: ${claim.until} -> ${renewed.until}`);
  await runtimeStore.release(renewed);
  // The runtime role may not change the schema, and the reader may not read or open it.
  const ddl = await asRole(runtime.url, `CREATE TABLE ${schema}.extra (id int)`);
  assert.equal(ddl?.code, "42501", `the runtime role may not create a table: ${ddl?.message ?? "created"}`);
  const drop = await asRole(runtime.url, `DROP TABLE ${schema}.runs`);
  assert.equal(drop?.code, "42501", `nor drop one: ${drop?.message ?? "dropped"}`);
  const read = await asRole(reader.url, `SELECT id FROM ${schema}.runs`);
  assert.equal(read?.code, "42501", `the reader reads nothing: ${read?.message ?? "read"}`);
  await assert.rejects(openPostgresStore({ url: reader.url, schema, role: "runner" }), "and opens no store");
});

test("a server on Postgres whose store stops reading (its schema renamed under it) answers /v2/health 503 does_not_open, within the health bound", { ...postgresOnly("a deployment's Postgres store"), timeout: 120_000 }, async (t) => {
  const schema = await freshSchema();
  const unavailable = await freshSchema();
  let server, reader;
  t.after(async () => {
    // Stop the child before dropping either namespace: background reads must not race cleanup DDL either.
    if (server && server.exitCode === null && server.signalCode === null) {
      const exited = new Promise(resolve => server.once("exit", resolve));
      server.kill("SIGTERM");
      await exited;
    }
    if (reader) {
      try { await reader.query("ROLLBACK"); } finally { await reader.end(); }
    }
    await dropSchema(schema);
    await dropSchema(unavailable);
  });
  const root = await scratch(t);
  const env = {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: root,
    XDG_CONFIG_HOME: join(root, "config"),
    TMPDIR: process.env.TMPDIR ?? root,
    AGENTRUN_ACCOUNTS: "0",
    AGENTRUN_TOKEN: TOKEN,
    AGENTRUN_SEAL_KEY: SEAL,
    AGENTRUN_STORE_URL: PG_URL,
    AGENTRUN_STORE_SCHEMA: schema,
  };
  server = cli(t, ["--data", join(root, "agents"), "--port", "0", "--faux", FAUX, "--no-runner"], env);
  const out = await printed(server, /^Open /m);
  const port = Number(/^agentrun-serve on http:\/\/127\.0\.0\.1:(\d+)\/v2 /m.exec(out)[1]);
  assert.equal((await fetch(`http://127.0.0.1:${port}/v2/health`)).status, 200, "healthy on its store");
  // Keep a normal reader in flight. Dropping all tables acquires conflicting locks in an unspecified order and
  // can deadlock with the server; renaming makes its configured schema unavailable without taking table locks.
  reader = await pgClient(schema);
  await reader.query("BEGIN");
  await reader.query(`SELECT id FROM ${schema}.agents LIMIT 1`);
  await admin(`ALTER SCHEMA ${schema} RENAME TO ${unavailable}`);
  const startedAt = Date.now();
  const broken = await fetch(`http://127.0.0.1:${port}/v2/health`);
  assert.deepEqual({ status: broken.status, body: await broken.json() }, { status: 503, body: { status: "failing", checks: { store: "does_not_open", disk: "ok" }, read_ahead: { missed: 0, failed: 0 } } });
  assert.ok(Date.now() - startedAt < 5_000, `answered within the health bound, not ${Date.now() - startedAt} ms`);
});

test("a server started on AGENTRUN_STORE_URL opens that Postgres store under its owner lock, and a runner started apart on it runs what the server's API started, which the server reads completed", { ...postgresOnly("a deployment's Postgres store"), timeout: 180_000 }, async (t) => {
  const schema = await freshSchema();
  const children = [];
  t.after(async () => {
    await stopChildren(children);
    assert.deepEqual(await connectionsLeft([schema]), [], "server and runner have exited before schema teardown");
    await dropSchema(schema);
  });
  const root = await scratch(t);
  const data = join(root, "agents");
  const env = {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: root,
    XDG_CONFIG_HOME: join(root, "config"),
    TMPDIR: process.env.TMPDIR ?? root,
    AGENTRUN_ACCOUNTS: "0",
    AGENTRUN_TOKEN: TOKEN,
    AGENTRUN_SEAL_KEY: SEAL,
    AGENTRUN_STORE_URL: PG_URL,
    AGENTRUN_STORE_SCHEMA: schema,
  };
  const server = cli(t, ["--data", data, "--port", "0", "--faux", FAUX, "--no-runner"], env);
  children.push(server);
  const out = await printed(server, /^Open /m);
  const port = Number(/^agentrun-serve on http:\/\/127\.0\.0\.1:(\d+)\/v2 /m.exec(out)[1]);
  // The server's store is the Postgres schema, and the server holds it: a second server on the schema is refused, and no
  // SQLite store was made in the data directory.
  const second = await openPostgresStore({ url: PG_URL, schema, role: "server", ownerWaitMs: 0 }).then(async (store) => (await store.close(), null), (error) => error);
  assert.ok(second instanceof StoreOwned, `the server holds the schema's owner lock: ${second ?? "a second server opened it"}`);
  assert.equal(existsSync(join(data, "store.sqlite")), false, "no SQLite store in the data directory");
  // Health reads that store (a compose's runners wait for it: depends_on service_healthy), never a file in the data dir.
  const health = await fetch(`http://127.0.0.1:${port}/v2/health`);
  assert.deepEqual({ status: health.status, body: await health.json() }, { status: 200, body: { status: "ok", checks: { store: "ok", disk: "ok" }, read_ahead: { missed: 0, failed: 0 } } });
  const api = client(`http://127.0.0.1:${port}/v2`, TOKEN);
  // On the runner: the store is what is tested here, not a box (this machine's docker may be set up or not).
  assert.equal((await api("POST", "/agents", agent("plain", { place: { mode: "runner" } }))).status, 201);
  const run = await api("POST", "/agents/plain/runs", { input: { content: "Say hello." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  // The runner apart: the faux model by the variable a run's process reads it from (server.ts fauxEnvOf).
  const runner = cli(t, ["runner", "--data", data, "--faux", FAUX], { ...env, AGENTRUN_RUNNER_NAME: "runner-apart" });
  children.push(runner);
  const err = [];
  createInterface({ input: runner.stderr }).on("line", (line) => err.push(line));
  const ready = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ready line within 60 s: ${err.join("\n")}`)), 60_000);
    createInterface({ input: runner.stdout }).on("line", (line) => {
      if (/^Runner runner-apart ready: store postgres /.test(line)) {
        clearTimeout(timer);
        resolve(line);
      }
    });
    runner.once("exit", () => reject(new Error(`the runner exited before ready: ${err.join("\n")}`)));
  });
  assert.match(ready, /store postgres/);
  const { last, rows } = await follow(api, run.body.run_id, ["completed", "failed", "cancelled"], { deadlineMs: 90_000 });
  const read = await api("GET", `/runs/${run.body.run_id}`);
  assert.equal(last.status, "completed", `the run ended ${last.status}: ${JSON.stringify(read.body)} ${err.join("\n")}`);
  assert.ok(JSON.stringify(rows).includes("On Say hello.: done."), `the faux model's answer: ${JSON.stringify(rows)}`);
});

// Keyed replay on Postgres (store/replay-records.ts): two server processes on one schema, each on a data root of its own
// (fixtures/replay-server.mjs; the second opens the store without the owner lock, the restricted way a test runs two).
const REPLAY_SERVER = new URL("./fixtures/replay-server.mjs", import.meta.url).pathname;
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
/** The store row a request's key is kept in: its route path and key, hashed (an unscoped request's slot). */
const replayRow = (path, key) => sha256(`${path}\n${key}`);

/** A replay test server process on `schema`: its port, API client, data root and child. `hold`: where its first keyed
 *  request stops (fixtures/replay-server.mjs); `held(where)` waits for it, attached before the request is sent. */
async function replayServer(t, schema, { second = false, hold, leaseMs = 1_500, data } = {}) {
  const root = await scratch(t);
  const env = {
    ...storeEnv(root, PG_URL, schema), REPLAY_DATA: data ?? join(root, "agents"), REPLAY_TOKEN: TOKEN, REPLAY_LEASE_MS: String(leaseMs),
    ...(second ? { REPLAY_SECOND: "1" } : {}), ...(hold ? { REPLAY_HOLD: hold } : {}),
  };
  const child = spawn(process.execPath, [REPLAY_SERVER], { env, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  endsWith(t, async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    await exited;
  });
  const out = await printed(child, /^LISTEN \d+$/m);
  const port = Number(/^LISTEN (\d+)$/m.exec(out)[1]);
  // Every request with the token itself (a trigger's create among them, which the tests' client sends from an owner's
  // session by default): these servers have no owner sign-in.
  const viaToken = client(`http://127.0.0.1:${port}/v2`, TOKEN);
  const api = (method, path, body, headers = {}) => viaToken(method, path, body, { authorization: `Bearer ${TOKEN}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers });
  return { child, port, data: env.REPLAY_DATA, api, held: (where) => printed(child, new RegExp(`^HOLD ${where} `, "m")) };
}

/** Kills `server` where it stands (SIGKILL: no drain, no close) and waits for its exit. */
async function killed(server) {
  const exited = new Promise((resolve) => server.child.once("exit", resolve));
  server.child.kill("SIGKILL");
  await exited;
}

/** The replay rows of `schema`'s store, by scope and key: each row's record and its stamp. */
async function replayRows(schema) {
  const rows = await admin(`SELECT scope, key, response, at FROM ${schema}.idempotency WHERE scope = 'replay' OR scope LIKE 'replay.%' ORDER BY scope, key`);
  return rows.map((row) => ({ scope: row.scope, key: row.key, record: JSON.parse(row.response), at: Number(row.at) }));
}

/** `body` without its console address, which a replay rewrites to the address the retry reached. */
const sansPage = ({ console_url: _, ...rest }) => rest;
const listening = (body) => ({ ...schedule("calc", { cron: "0 9 * * 1", timezone: "UTC" }, { enabled: false }), ...body });

test("two servers on one Postgres schema: the same key at once does one effect and gives one answer, another body is refused, and either replays it", { ...postgresOnly("a deployment's Postgres store"), timeout: 180_000 }, async (t) => {
  const schema = await freshSchema();
  endsWith(t, () => dropSchema(schema));
  const a = await replayServer(t, schema, { hold: "keep" });
  const b = await replayServer(t, schema, { second: true });
  assert.equal((await a.api("POST", "/agents", agent("calc"))).status, 201);
  const key = { "idempotency-key": "trigger-1" };
  const held = a.held("keep");
  const first = a.api("POST", "/triggers", listening(), key);
  await held;
  // The first request's work is done on A and its answer not yet kept: B sees it at work, and refuses another body.
  const during = await b.api("POST", "/triggers", listening(), key);
  assert.deepEqual([during.status, during.body.error?.code], [409, "idempotency_in_progress"], JSON.stringify(during.body));
  const other = await b.api("POST", "/triggers", listening({ name: "other" }), key);
  assert.equal(other.body.error?.code, "idempotency_mismatch", JSON.stringify(other.body));
  a.child.kill("SIGUSR2");
  const made = await first;
  assert.deepEqual([made.status, made.headers.get("idempotent-replayed")], [201, null], JSON.stringify(made.body));
  for (const server of [a, b]) {
    const again = await server.api("POST", "/triggers", listening(), key);
    assert.deepEqual([again.status, again.headers.get("idempotent-replayed"), again.body], [201, "true", made.body]);
  }
  assert.equal((await b.api("POST", "/triggers", listening({ name: "other" }), key)).body.error?.code, "idempotency_mismatch");

  // Eight requests under one new key, at once, half to each server: one trigger is made, and every 201 answers it.
  const raced = { "idempotency-key": "trigger-race" };
  const answers = await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? b : a).api("POST", "/triggers", listening({ name: "raced" }), raced)));
  for (const answer of answers) assert.ok(answer.status === 201 || answer.body.error?.code === "idempotency_in_progress", JSON.stringify(answer.body));
  const fresh = answers.filter((answer) => answer.status === 201 && answer.headers.get("idempotent-replayed") === null);
  assert.equal(fresh.length, 1, "one request did the work");
  for (const answer of answers.filter((one) => one.status === 201)) assert.equal(answer.body.id, fresh[0].body.id);
  for (const server of [a, b]) assert.equal((await server.api("POST", "/triggers", listening({ name: "raced" }), raced)).body.id, fresh[0].body.id);
  const triggers = (await b.api("GET", "/triggers")).body.triggers;
  assert.deepEqual(triggers.map((one) => one.name).sort(), ["nightly", "raced"], "one trigger per key");

  // A delete on B forgets the answer A kept that names the agent, on every server.
  const forgetting = { "idempotency-key": "agent-forget" };
  const kept = await a.api("POST", "/agents", agent("forget-me"), forgetting);
  assert.equal(kept.status, 201);
  assert.ok((await replayRows(schema)).some((row) => row.scope === "replay" && row.key === replayRow("/agents", "agent-forget")));
  assert.equal((await b.api("POST", "/agents/forget-me/archive")).status, 200);
  assert.equal((await b.api("DELETE", "/agents/forget-me")).status, 204);
  const rows = await replayRows(schema);
  assert.ok(!rows.some((row) => row.key === replayRow("/agents", "agent-forget")), "no server keeps the answer");
  assert.ok(rows.some((row) => row.scope === "replay.forgotten" && row.key === "agent:forget-me"));
  assert.notEqual((await a.api("POST", "/agents", agent("forget-me"), forgetting)).headers.get("idempotent-replayed"), "true");

  // A trigger's answer the store refuses to keep: once that pending row's lease runs out, a retry on the server that made
  // it saves the answer and replays it, never making a second trigger; the other server then replays it from the store.
  await admin(`CREATE FUNCTION ${schema}.refuse_answer() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'answer refused'; END $$`);
  await admin(`CREATE TRIGGER refuse_answer BEFORE UPDATE ON ${schema}.idempotency FOR EACH ROW WHEN (NEW.scope = 'replay' AND NEW.response::json ->> 'state' = 'answered') EXECUTE FUNCTION ${schema}.refuse_answer()`);
  const refused = { "idempotency-key": "trigger-refused" };
  const sent = Date.now();
  const once = await a.api("POST", "/triggers", listening({ name: "refused" }), refused);
  const answered = Date.now();
  assert.deepEqual([once.status, once.headers.get("idempotent-replayed")], [201, null], JSON.stringify(once.body));
  await admin(`DROP TRIGGER refuse_answer ON ${schema}.idempotency`);
  await new Promise((resolve) => setTimeout(resolve, 2_000)); // past the pending row's 1.5 s lease, which nothing renews
  const retried = await a.api("POST", "/triggers", listening({ name: "refused" }), refused);
  assert.deepEqual([retried.status, retried.headers.get("idempotent-replayed"), retried.body.id], [201, "true", once.body.id], JSON.stringify(retried.body));
  // Saved late, the answer keeps its own request's start, so its window ends when it would have.
  const saved = (await replayRows(schema)).find((one) => one.scope === "replay" && one.key === replayRow("/triggers", "trigger-refused"));
  assert.ok(saved && saved.at >= sent && saved.at <= answered, JSON.stringify({ sent, answered, at: saved?.at }));
  const elsewhere = await b.api("POST", "/triggers", listening({ name: "refused" }), refused);
  assert.deepEqual([elsewhere.status, elsewhere.headers.get("idempotent-replayed"), elsewhere.body.id], [201, "true", once.body.id], JSON.stringify(elsewhere.body));
  assert.deepEqual((await b.api("GET", "/triggers")).body.triggers.map((one) => one.name).sort(), ["nightly", "raced", "refused"], "one trigger per key");
});

/** `request`'s answer once it is no longer 409 idempotency_in_progress (a killed server's pending row held until its lease
 *  ends), tried every 100 ms for up to 15 s. */
async function pastLease(request) {
  for (const until = Date.now() + 15_000; ; await new Promise((resolve) => setTimeout(resolve, 100))) {
    const answer = await request();
    if (answer.body?.error?.code !== "idempotency_in_progress" || Date.now() > until) return answer;
  }
}

test("a server killed mid-request on Postgres: before its effect commits nothing is kept and a retry elsewhere does it once; after a run's commit a retry answers that run; after the answer is kept a retry elsewhere replays it, as does a server on an empty data root", { ...postgresOnly("a deployment's Postgres store"), timeout: 240_000 }, async (t) => {
  const schema = await freshSchema();
  endsWith(t, () => dropSchema(schema));
  // A run's create, killed once the run is committed and before its answer is kept: the run's origin, written in the
  // run's own transaction, is the receipt a retry finds.
  const a1 = await replayServer(t, schema, { hold: "keep" });
  const b = await replayServer(t, schema, { second: true });
  assert.equal((await a1.api("POST", "/agents", agent("calc"))).status, 201);
  const run = { input: { content: "Answer soon." } };
  const runKey = { "idempotency-key": "run-1" };
  const runHeld = a1.held("keep");
  a1.api("POST", "/agents/calc/runs", run, runKey).catch(() => undefined);
  await runHeld;
  await killed(a1);
  const [made] = await admin(`SELECT id FROM ${schema}.runs WHERE agent_id = 'calc'`);
  assert.equal((await replayRows(schema)).find((row) => row.key === replayRow("/agents/calc/runs", "run-1"))?.record.state, "pending", "no answer was kept");
  const runAgain = await pastLease(() => b.api("POST", "/agents/calc/runs", run, runKey));
  assert.deepEqual([runAgain.status, runAgain.headers.get("idempotent-replayed"), runAgain.body.run_id], [202, "true", made.id], JSON.stringify(runAgain.body));
  assert.equal((await admin(`SELECT count(*)::int AS n FROM ${schema}.runs WHERE agent_id = 'calc'`))[0].n, 1, "one run");

  // A trigger's create, killed once its answer is kept and before it is sent: any server replays the kept answer.
  const a2 = await replayServer(t, schema, { hold: "kept" });
  const keptKey = { "idempotency-key": "trigger-kept" };
  const keptHeld = a2.held("kept");
  a2.api("POST", "/triggers", listening({ name: "kept" }), keptKey).catch(() => undefined);
  await keptHeld;
  await killed(a2);
  const kept = (await replayRows(schema)).find((row) => row.key === replayRow("/triggers", "trigger-kept"));
  assert.equal(kept?.record.state, "answered");
  const keptAgain = await b.api("POST", "/triggers", listening({ name: "kept" }), keptKey);
  assert.deepEqual([keptAgain.status, keptAgain.headers.get("idempotent-replayed"), keptAgain.body], [201, "true", kept.record.answer.body]);

  // A trigger's create, killed inside its transaction, before the commit (held there by a lock the test takes): nothing
  // is kept, the slot's pending row stops holding once its lease ends, and a retry on the other server makes it once.
  const a3 = await replayServer(t, schema);
  const holder = await pgClient();
  endsWith(t, () => holder.end().catch(() => undefined));
  await holder.query("BEGIN");
  await holder.query(`LOCK TABLE ${schema}.triggers IN SHARE MODE`);
  const beforeKey = { "idempotency-key": "trigger-before" };
  a3.api("POST", "/triggers", listening({ name: "before" }), beforeKey).catch(() => undefined);
  for (const until = Date.now() + 30_000; ; await new Promise((resolve) => setTimeout(resolve, 50))) {
    const waiting = await admin("SELECT 1 FROM pg_locks l JOIN pg_class c ON c.oid = l.relation JOIN pg_namespace n ON n.oid = c.relnamespace WHERE NOT l.granted AND c.relname = 'triggers' AND n.nspname = $1", [schema]);
    if (waiting.length) break;
    assert.ok(Date.now() < until, "the trigger's insert waits on the lock");
  }
  await killed(a3);
  await holder.query("ROLLBACK");
  const names = async () => (await b.api("GET", "/triggers")).body.triggers.map((one) => one.name).sort();
  assert.deepEqual(await names(), ["kept"], "the killed create committed nothing");
  assert.equal((await replayRows(schema)).find((row) => row.key === replayRow("/triggers", "trigger-before"))?.record.state, "pending", "and kept no answer");
  const before = await pastLease(() => b.api("POST", "/triggers", listening({ name: "before" }), beforeKey));
  assert.deepEqual([before.status, before.headers.get("idempotent-replayed")], [201, null], JSON.stringify(before.body));
  assert.deepEqual(await names(), ["before", "kept"]);

  // A server started on an empty data root (no volume) replays every answer the store keeps.
  const c = await replayServer(t, schema);
  assert.equal(existsSync(join(c.data, ".idempotency.json")), false);
  const replays = [
    await c.api("POST", "/agents/calc/runs", run, runKey),
    await c.api("POST", "/triggers", listening({ name: "kept" }), keptKey),
    await c.api("POST", "/triggers", listening({ name: "before" }), beforeKey),
  ];
  assert.deepEqual(replays.map((one) => [one.status, one.headers.get("idempotent-replayed")]), [[202, "true"], [201, "true"], [201, "true"]]);
  assert.deepEqual([replays[0].body.run_id, replays[1].body, replays[2].body], [made.id, kept.record.answer.body, before.body]);
  assert.deepEqual(await names(), ["before", "kept"]);
});

test("a server on Postgres imports its data root's kept answers at its start: one replays on any server, one past its window or naming a forgotten agent is left, a newer store answer wins, a store answer naming an agent purged meanwhile is forgotten, a restart writes nothing twice, and the file still holds every answer for a rollback", { ...postgresOnly("a deployment's Postgres store"), timeout: 240_000 }, async (t) => {
  // The file a build that keeps answers only in its data root writes (a SQLite server's: the same keep()), under the seal
  // key the Postgres servers share, so its fingerprints are theirs.
  withEnv(t, { AGENTRUN_SEAL_KEY: SEAL });
  const local = await serve(t, { runner: false });
  const fromFile = await local.api("POST", "/agents", agent("from-file"), { "idempotency-key": "file-1" });
  assert.equal(fromFile.status, 201);
  for (const [id, key] of [["expired", "file-old"], ["gone", "file-gone"], ["newer-file", "file-newer"]]) assert.equal((await local.api("POST", "/agents", agent(id), { "idempotency-key": key })).status, 201);
  await local.close();
  const file = JSON.parse(await readFile(join(local.data, ".idempotency.json"), "utf8"));
  assert.equal(file.entries.length, 4);
  for (const [slot, entry] of file.entries) if (slot === "/agents\nfile-old") entry.at = Date.now() - 86_400_001;

  const schema = await freshSchema();
  endsWith(t, () => dropSchema(schema));
  const p1 = await replayServer(t, schema);
  assert.equal((await p1.api("POST", "/agents", agent("gone"))).status, 201);
  assert.equal((await p1.api("POST", "/agents/gone/archive")).status, 200);
  assert.equal((await p1.api("DELETE", "/agents/gone")).status, 204);
  const newer = await p1.api("POST", "/agents", agent("newer-store"), { "idempotency-key": "file-newer" });
  assert.equal(newer.status, 201);
  assert.equal((await p1.api("POST", "/agents", agent("purged-later"), { "idempotency-key": "purged-later" })).status, 201);
  p1.child.kill("SIGTERM");
  await new Promise((resolve) => p1.child.once("exit", resolve));
  // A purge by a build that forgets only its file's answers (a rollback's): the store still holds the answer naming it.
  await admin(`UPDATE ${schema}.agents SET purged_at = 1 WHERE id = 'purged-later'`);
  assert.ok((await replayRows(schema)).some((row) => row.key === replayRow("/agents", "purged-later")));

  const data = join(await scratch(t), "agents");
  await mkdir(data, { recursive: true });
  await writeFile(join(data, ".idempotency.json"), JSON.stringify(file), { mode: 0o600 });
  const p2 = await replayServer(t, schema, { data });
  const rows = (await replayRows(schema)).filter((row) => row.scope === "replay");
  const kept = (key) => rows.find((row) => row.key === replayRow("/agents", key));
  assert.equal(kept("file-1")?.record.answer.body.agent_id, "from-file");
  assert.equal(kept("file-old"), undefined, "past its window");
  assert.equal(kept("file-gone"), undefined, "names an agent a delete forgot");
  assert.equal(kept("file-newer")?.record.answer.body.agent_id, "newer-store", "the store's answer wins");
  assert.equal(kept("purged-later"), undefined, "an answer naming a purged agent is forgotten at the start");
  const b = await replayServer(t, schema, { second: true });
  const replayed = await b.api("POST", "/agents", agent("from-file"), { "idempotency-key": "file-1" });
  assert.deepEqual([replayed.status, replayed.headers.get("idempotent-replayed"), sansPage(replayed.body)], [201, "true", sansPage(fromFile.body)]);
  assert.deepEqual(sansPage((await b.api("POST", "/agents", agent("newer-store"), { "idempotency-key": "file-newer" })).body), sansPage(newer.body));
  assert.equal((await b.api("POST", "/agents", agent("newer-file"), { "idempotency-key": "file-newer" })).body.error?.code, "idempotency_mismatch");

  // The file a rollback reads: every answer this server keeps is in it, in the shape a file-only build reads. The answer
  // does not wait for the file (idempotency.ts keep), but the server's stop does, so the file holds it once p2 is down.
  const made = await p2.api("POST", "/agents", agent("after-import"), { "idempotency-key": "file-2" });
  const before = await replayRows(schema);
  p2.child.kill("SIGTERM");
  await new Promise((resolve) => p2.child.once("exit", resolve));
  const written = JSON.parse(await readFile(join(data, ".idempotency.json"), "utf8"));
  assert.equal(written.version, 1);
  assert.deepEqual(new Map(written.entries).get("/agents\nfile-2")?.answer.body, made.body);

  // A restart on the same data root runs the import again and writes nothing twice.
  await replayServer(t, schema, { data });
  assert.deepEqual(await replayRows(schema), before);
});

test("the store's replay rows: an import cut short keeps the entries it committed and a second writes the rest once, never over a live row but over one whose lease ran out, and two at once in opposite orders both finish; an answer replays through its window's last instant and a pending row through its lease's", { ...postgresOnly("a deployment's Postgres store"), timeout: 60_000 }, async (t) => {
  const schema = await freshSchema();
  endsWith(t, () => dropSchema(schema));
  const T = Date.UTC(2026, 11, 1);
  let clock = T;
  const store = await openPostgresStore({ url: PG_URL, schema, testClock: () => clock });
  endsWith(t, () => store.close());
  const window = { ttlMs: 86_400_000, leaseMs: 30_000 };
  const entry = (i, body = { agent_id: `a${i}` }) => ({ slot: sha256(`/agents\nk${i}`), path: "/agents", fingerprint: `f${i}`, at: T - 1_000, answer: { status: 201, body, headers: {} }, names: [`agent:a${i}`] });
  const entries = Array.from({ length: 120 }, (_, i) => entry(i));
  // Entry 75 fails in its transaction: the 75 before it stay, nothing of it or after it lands.
  const broken = [...entries];
  broken[75] = entry(75, { agent_id: "a75", count: 1n });
  await assert.rejects(store.replays.import(broken, window), TypeError);
  assert.equal((await replayRows(schema)).filter((row) => row.scope === "replay").length, 75);
  // Meanwhile a request takes entry 110's slot: the import leaves it to that request.
  const taken = await store.replays.take(entries[110].slot, { path: "/agents", fingerprint: "other" }, window);
  assert.equal(taken.taken, true);
  assert.deepEqual(await store.replays.import(entries, window), { imported: 44, skipped: 76 });
  assert.deepEqual(await store.replays.import(entries, window), { imported: 0, skipped: 120 });
  const rows = (await replayRows(schema)).filter((row) => row.scope === "replay");
  assert.equal(rows.length, 120);
  assert.equal(rows.find((row) => row.key === entries[110].slot).record.state, "pending");
  assert.deepEqual((await store.replays.read(entries[3].slot, window)).answer.body, { agent_id: "a3" });
  // That request's server stops before its answer reaches the store, but the file kept it: once the lease runs out, the
  // file's answer, the receipt of work done, takes the slot, and a retry replays it instead of doing the work again.
  clock = T + window.leaseMs + 1;
  assert.deepEqual(await store.replays.import(entries, window), { imported: 1, skipped: 119 });
  assert.deepEqual((await store.replays.read(entries[110].slot, window)).answer.body, { agent_id: "a110" });
  assert.equal((await store.replays.take(entries[110].slot, { path: "/agents", fingerprint: "f110" }, window)).taken, false);
  clock = T;
  // Two servers importing at once, in opposite orders and over shared names, both finish, and each entry lands once.
  const raced = Array.from({ length: 20 }, (_, i) => ({ ...entry(200 + i), names: [`agent:a${200 + i}`, "run:shared"] }));
  const both = await Promise.all([store.replays.import(raced, window), store.replays.import([...raced].reverse(), window)]);
  assert.equal(both[0].imported + both[1].imported, 20);

  // Expiry, as the file's: an answer replays while now - at <= its window, and is gone a millisecond later.
  const slot = sha256("/agents\nexpiry");
  const first = await store.replays.take(slot, { path: "/agents", fingerprint: "f" }, window);
  assert.equal(await store.replays.answer(slot, first.owner, { answer: { status: 201, body: { agent_id: "e" }, headers: {} }, names: ["agent:e"] }, window), "kept");
  clock = T + window.ttlMs;
  assert.equal((await store.replays.read(slot, window))?.state, "answered");
  assert.equal((await store.replays.take(slot, { path: "/agents", fingerprint: "f" }, window)).taken, false);
  clock = T + window.ttlMs + 1;
  assert.equal(await store.replays.read(slot, window), undefined);
  const next = await store.replays.take(slot, { path: "/agents", fingerprint: "g" }, window);
  assert.equal(next.taken, true);
  // A pending row holds its slot through its lease's last instant; past it another request takes the slot over, and the
  // first owner's answer is no longer kept.
  clock += window.leaseMs;
  assert.equal((await store.replays.take(slot, { path: "/agents", fingerprint: "g" }, window)).taken, false);
  clock += 1;
  const over = await store.replays.take(slot, { path: "/agents", fingerprint: "g" }, window);
  assert.deepEqual([over.taken, over.first], [true, next.started], "the same body's first start goes on");
  assert.equal(await store.replays.answer(slot, next.owner, { answer: { status: 201, body: {}, headers: {} }, names: [] }, window), "lost");
  assert.equal(await store.replays.answer(slot, over.owner, { answer: { status: 201, body: { agent_id: "g" }, headers: {} }, names: ["agent:g"] }, window), "kept");
  // A deleted trigger's create answers are masked whole in the store too (idempotency.ts cachedMaskedGone), every server's.
  const { createIdempotency } = await import("../dist/idempotency.js");
  const keyed = createIdempotency({
    idempotency: new Map(), keptFile: join(await scratch(t), ".idempotency.json"), fingerprintOf: (text) => sha256(text), settings: store.settings,
    beforeKeep: () => undefined, keyAtWorkAt: () => undefined, linkOrigin: () => "", runOfOrigin: async () => undefined, readRun: async () => undefined,
    replays: { records: store.replays, leaseMs: window.leaseMs },
  });
  const triggerSlot = sha256("/triggers\ncomposio");
  const madeTrigger = await store.replays.take(triggerSlot, { path: "/triggers", fingerprint: "t" }, window);
  const config = { workspace: "synthetic", channel: "general" };
  await store.replays.answer(triggerSlot, madeTrigger.owner, { answer: { status: 201, body: { id: "trg", source: { kind: "composio", config } }, headers: {} }, names: ["trigger:trg"] }, window);
  assert.deepEqual(await keyed.storedTriggers(), ["trg"]);
  assert.equal(await keyed.cachedMaskedGone("trg"), 1);
  assert.deepEqual((await store.replays.read(triggerSlot, window)).answer.body.source, { kind: "composio", config: { workspace: "[sealed]", channel: "[sealed]" }, sealed_config: ["workspace", "channel"] });
  assert.equal(await keyed.cachedMaskedGone("trg"), 0, "nothing left to mask");
  // The sweep removes rows past the window, names and forgotten names with them.
  clock += window.ttlMs + 1;
  assert.ok((await store.replays.sweep(window)) > 0);
  assert.deepEqual(await replayRows(schema), []);
});
