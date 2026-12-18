// A rolling deploy on Postgres with AGENTRUN_HANDOFF=1 (handoff.ts): the new server stands by beside the old one, the old
// one drains on SIGTERM and lets the store go, and the new one takes it over and answers what it held. Two real server
// processes, each with its own data root, on one schema, behind a front that routes as a platform's service address
// does (fixtures/handoff-harness.mjs). Callers sending a run read, a keyed run create and an MCP call every 100 ms see no
// failed request, and each key makes one run. An old server that hangs in its drain is taken over within the takeover
// bound; a new server that dies mid-takeover leaves the old one serving until the next one stands by.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { agent, FAUX, scratch } from "./support.mjs";
import { client as pgClient, connectionsLeft, dropSchema, freshSchema, PG_URL, postgresOnly } from "./store-target.mjs";
import { front, freePort, healthStatus, load, summary } from "./fixtures/handoff-harness.mjs";
import { schemaProblems } from "./schema-support.mjs";
const { openapiDocument } = await import("../dist/openapi.js");

const { handoffSettingsOf, HANDOFF_DEFAULTS } = await import("../dist/handoff.js");

const CLI = new URL("../dist/cli.js", import.meta.url).pathname;
const TOKEN = `ar_test_${"h".repeat(40)}`;
const SEAL = Buffer.alloc(32, 9).toString("base64");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until `check()` is true, asked every 50 ms, for at most `ms`; fails naming `what`. */
async function until(what, check, ms = 60_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (await check()) return;
  assert.fail(`timed out waiting for ${what}`);
}

/** GET /v2/health on `port`: its status and body. */
async function health(port) {
  const res = await fetch(`http://127.0.0.1:${port}/v2/health`);
  return { status: res.status, body: await res.json() };
}

/** Where a health answer (`health`) differs from GET /v2/health's schema for its status. */
function healthProblems({ status, body }) {
  const doc = openapiDocument(() => undefined);
  const path = Object.keys(doc.paths).find((p) => /(^|\/)health$/.test(p));
  return schemaProblems(doc, doc.paths[path].get.responses[String(status)].content["application/json"].schema, body);
}

/** A deployment on one schema: `start(name)` starts a server on a data root and a port of its own, with AGENTRUN_HANDOFF
 *  and the bounds `bounds` gives; its stderr lines are kept. Every server is stopped, and the schema dropped, after the
 *  test. */
async function deployment(t, bounds) {
  const schema = await freshSchema();
  const root = await scratch(t);
  const servers = [];
  t.after(async () => {
    for (const s of [...servers].reverse()) {
      if (s.child.exitCode !== null || s.child.signalCode !== null) continue;
      s.child.kill("SIGCONT");
      s.child.kill("SIGKILL");
      await s.exited;
    }
    assert.deepEqual(await connectionsLeft([schema]), [], "every server has let its connections go");
    await dropSchema(schema);
  });
  const env = {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: root, XDG_CONFIG_HOME: join(root, "config"), TMPDIR: process.env.TMPDIR ?? root,
    AGENTRUN_ACCOUNTS: "0", AGENTRUN_TOKEN: TOKEN, AGENTRUN_SEAL_KEY: SEAL, AGENTRUN_STORE_URL: PG_URL, AGENTRUN_STORE_SCHEMA: schema,
    AGENTRUN_HANDOFF: "1", ...bounds,
  };
  return {
    schema,
    async start(name, more = {}) {
      const port = await freePort();
      mkdirSync(join(root, name), { recursive: true });
      const child = spawn(process.execPath, [CLI, "--data", join(root, name), "--port", String(port), "--faux", FAUX, "--no-runner"], { env: { ...env, ...more }, stdio: ["ignore", "ignore", "pipe"] });
      const err = [];
      createInterface({ input: child.stderr }).on("line", (line) => err.push(line));
      const exited = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
      const server = { name, port, child, err, exited, said: (pattern) => err.some((line) => pattern.test(line)) };
      servers.push(server);
      return server;
    },
  };
}

/** `text` on the test database as its own user. */
async function admin(text, params = []) {
  const c = await pgClient();
  try {
    return (await c.query(text, params)).rows;
  } finally {
    await c.end();
  }
}

/** An agent and one run on the server behind `base`, for the callers to read. */
async function seed(base) {
  const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
  const made = await fetch(`${base}/agents`, { method: "POST", headers, body: JSON.stringify(agent("guide")) });
  assert.equal(made.status, 201, await made.text());
  const started = await fetch(`${base}/agents/guide/runs`, { method: "POST", headers, body: JSON.stringify({ input: { content: "Read." } }) });
  assert.equal(started.status, 202);
  return (await started.json()).run_id;
}

test("a rolling deploy with AGENTRUN_HANDOFF: callers through the service address see no failed request while the old server hands the store to the new one, and each Idempotency-Key makes one run", { ...postgresOnly("a deployment's Postgres store"), timeout: 180_000 }, async (t) => {
  const d = await deployment(t, { AGENTRUN_HANDOFF_LINGER: "1s" });
  const service = await front({ probeMs: 500, propagationMs: 500 });
  t.after(() => service.close());
  const base = `http://127.0.0.1:${service.port}/v2`;
  const old = await d.start("old");
  service.add(old.port);
  await until("the old server in the rotation", () => service.ready().includes(old.port));
  const runId = await seed(base);
  const callers = load({ base, token: TOKEN, runId, agentId: "guide" });
  await sleep(1_000);
  // The new server stands by: ready to be routed to, holding what it gets, while the old one serves.
  const next = await d.start("new");
  service.add(next.port);
  await until("the new server standing by", () => service.ready().includes(next.port));
  const standby = await health(next.port);
  assert.deepEqual(standby, { status: 200, body: { status: "standby", checks: { store: "standby", disk: "ok" } } });
  assert.deepEqual(healthProblems(standby), [], "the standby's health is the contract's");
  assert.equal((await health(old.port)).body.status, "ok", "the old server still serves the store");
  // The platform stops the old one once the new one reads ready.
  const stopAt = Date.now();
  old.child.kill("SIGTERM");
  service.terminating(old.port);
  await until("the old server draining", () => old.said(/draining: serving/));
  const draining = await health(old.port);
  assert.deepEqual(draining, { status: 503, body: { status: "draining", checks: { store: "draining", disk: "ok" } } }, "out of the rotation while it drains");
  assert.deepEqual(healthProblems(draining), [], "the draining health is the contract's");
  await until("the new server serving the store", async () => (await health(next.port)).body.status === "ok");
  const servedAt = Date.now();
  assert.equal(await old.exited, 0, old.err.join("\n"));
  assert.ok(old.said(/draining: a standby waits; handing over/), old.err.join("\n"));
  await sleep(1_000);
  const results = await callers.stop();
  const seen = summary(results);
  t.diagnostic(`${seen.sent} requests; SIGTERM to the new server serving ${servedAt - stopAt} ms; slowest answer ${seen.slowestMs} ms (${seen.slowest?.kind})`);
  assert.deepEqual(seen.failed.map((r) => ({ kind: r.kind, status: r.status, error: r.error, body: r.body })), [], "no request failed");
  assert.deepEqual(seen.doubled, [], "no key answered two runs");
  const [{ runs }] = await admin(`SELECT count(*)::int AS runs FROM "${d.schema}".runs`);
  assert.equal(runs, seen.keys + 1, "one run per key, and the seeded one");
});

test("an old server that hangs in its drain is taken over by the standby within AGENTRUN_HANDOFF_TAKEOVER, and ends without taking the store back once it runs again", { ...postgresOnly("a deployment's Postgres store"), timeout: 180_000 }, async (t) => {
  const d = await deployment(t, { AGENTRUN_HANDOFF_LINGER: "1s", AGENTRUN_HANDOFF_STANDBY_WAIT: "1s", AGENTRUN_HANDOFF_DRAIN: "2s", AGENTRUN_HANDOFF_TAKEOVER: "5s" });
  const old = await d.start("old");
  await until("the old server serving", async () => (await healthStatus(old.port)) === 200);
  const runId = await seed(`http://127.0.0.1:${old.port}/v2`);
  const next = await d.start("new");
  await until("the new server standing by", async () => (await healthStatus(next.port)) === 200);
  old.child.kill("SIGTERM");
  await until("the old server saying it drains", () => old.said(/draining: serving/));
  // Hung: it said it drains, and does nothing more.
  old.child.kill("SIGSTOP");
  const hungAt = Date.now();
  // A request sent to the standby now is held until it serves.
  const held = fetch(`http://127.0.0.1:${next.port}/v2/runs/${runId}`, { headers: { authorization: `Bearer ${TOKEN}` } });
  await until("the new server serving the store", async () => (await health(next.port)).body.status === "ok", 60_000);
  t.diagnostic(`hung to serving: ${Date.now() - hungAt} ms`);
  assert.ok(next.said(/still held it 5 s after it said it drains: its owner lock's session was ended, and this server takes the store over/), next.err.join("\n"));
  const answered = await held;
  assert.equal(answered.status, 200, "the held read is answered by the new owner");
  assert.equal((await answered.json()).run_id, runId);
  // Running again, the old server ends: it finishes its drain, or finds its lock taken (exit 1), whichever it reaches
  // first. It never takes the store back: the new server still serves it.
  old.child.kill("SIGCONT");
  assert.ok([0, 1].includes(await old.exited), old.err.join("\n"));
  assert.equal((await health(next.port)).body.status, "ok", "the new server still serves the store");
  const [{ holder }] = await admin(`SELECT a.application_name AS holder FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
    WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 2 AND l.classid::bigint = (hashtext($1)::bigint & 4294967295)
      AND l.objid::bigint = (hashtext('owner')::bigint & 4294967295)`, [d.schema]);
  assert.equal(holder, `agentrun-store-owner:${d.schema}`, "the owner lock is held, by the one server left");
});

test("a new server that dies mid-takeover leaves the old one serving until the next one stands by, which takes the store and replays its keys", { ...postgresOnly("a deployment's Postgres store"), timeout: 180_000 }, async (t) => {
  const d = await deployment(t, { AGENTRUN_HANDOFF_LINGER: "1s", AGENTRUN_HANDOFF_STANDBY_WAIT: "60s", AGENTRUN_HANDOFF_DRAIN: "2s", AGENTRUN_HANDOFF_TAKEOVER: "90s" });
  const old = await d.start("old");
  await until("the old server serving", async () => (await healthStatus(old.port)) === 200);
  const oldBase = `http://127.0.0.1:${old.port}/v2`;
  await seed(oldBase);
  const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "idempotency-key": "before-handoff" };
  const create = (base) => fetch(`${base}/agents/guide/runs`, { method: "POST", headers, body: JSON.stringify({ input: { content: "Once." } }) }).then(async (res) => ({ status: res.status, body: await res.json() }));
  const first = await create(oldBase);
  assert.equal(first.status, 202);
  const dying = await d.start("dying");
  await until("the first new server standing by", async () => (await healthStatus(dying.port)) === 200);
  old.child.kill("SIGTERM");
  await until("the old server saying it drains", () => old.said(/draining: serving/));
  dying.child.kill("SIGKILL");
  await dying.exited;
  // No standby waits now: past its linger the old server still answers what reaches it.
  await sleep(1_500);
  const read = await fetch(`${oldBase}/runs/${first.body.run_id}`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(read.status, 200, "the old server keeps serving while no standby waits");
  assert.equal(read.headers.get("connection"), "close", "each answer closes its connection while it drains");
  const next = await d.start("next");
  await until("the next server serving the store", async () => (await healthStatus(next.port)) === 200 && (await health(next.port)).body.status === "ok", 90_000);
  assert.equal(await old.exited, 0, old.err.join("\n"));
  assert.ok(old.said(/draining: a standby waits; handing over/), old.err.join("\n"));
  const replay = await create(`http://127.0.0.1:${next.port}/v2`);
  assert.equal(replay.status, 202);
  assert.equal(replay.body.run_id, first.body.run_id, "the key made one run across the three servers");
});

test("a new server whose schema awaits a migration fails its start before it stands by, so the old server is never asked to hand over", { ...postgresOnly("a deployment's Postgres store"), timeout: 120_000 }, async (t) => {
  const d = await deployment(t, {});
  const old = await d.start("old");
  await until("the old server serving", async () => (await healthStatus(old.port)) === 200);
  // The schema one migration behind the build: the new server, with AGENTRUN_MIGRATE=off, may not serve it.
  await admin(`DELETE FROM ${d.schema}.schema_migrations WHERE version = (SELECT max(version) FROM ${d.schema}.schema_migrations)`);
  const behind = await d.start("behind", { AGENTRUN_MIGRATE: "off" });
  assert.notEqual(await behind.exited, 0, behind.err.join("\n"));
  assert.ok(behind.said(/this build knows/), behind.err.join("\n"));
  assert.ok(!behind.said(/standing by/), "it never stood by, so it never answered ready");
  assert.equal((await health(old.port)).body.status, "ok", "the old server still serves the store");
});

test("a new server whose schema check waits behind a table lock fails its start within the check's bound, never standing by, and the old server keeps the store", { ...postgresOnly("a deployment's Postgres store"), timeout: 120_000 }, async (t) => {
  const d = await deployment(t, {});
  const old = await d.start("old");
  await until("the old server serving", async () => (await healthStatus(old.port)) === 200);
  const locker = await pgClient();
  let stuck;
  try {
    await locker.query(`BEGIN; LOCK TABLE ${d.schema}.schema_migrations IN ACCESS EXCLUSIVE MODE`);
    stuck = await d.start("stuck", { AGENTRUN_MIGRATE: "off" });
    await until("the new server's end", () => stuck.child.exitCode !== null, 45_000);
  } finally {
    await locker.end();
  }
  assert.notEqual(stuck.child.exitCode, 0, stuck.err.join("\n"));
  assert.ok(stuck.said(/the standby's check of the schema/), stuck.err.join("\n"));
  assert.ok(!stuck.said(/standing by/), "it never stood by, so it never answered ready");
  assert.equal((await health(old.port)).body.status, "ok", "the old server still serves the store");
});

test("AGENTRUN_HANDOFF's settings: off unless set to 1, each bound a duration, and a takeover bound longer than a whole drain", () => {
  assert.equal(handoffSettingsOf({}), undefined);
  assert.equal(handoffSettingsOf({ AGENTRUN_HANDOFF: "0" }), undefined);
  assert.deepEqual(handoffSettingsOf({ AGENTRUN_HANDOFF: "1" }), HANDOFF_DEFAULTS);
  assert.equal(handoffSettingsOf({ AGENTRUN_HANDOFF: "1", AGENTRUN_HANDOFF_HOLD: "2.5s" }).holdMs, 2_500);
  assert.throws(() => handoffSettingsOf({ AGENTRUN_HANDOFF: "yes" }), /AGENTRUN_HANDOFF is 1 .* or 0 .*, not "yes"/);
  assert.throws(() => handoffSettingsOf({ AGENTRUN_HANDOFF: "1", AGENTRUN_HANDOFF_DRAIN: "10" }), /AGENTRUN_HANDOFF_DRAIN is a duration such as 10s, 500ms or 1m, not "10"/);
  assert.throws(() => handoffSettingsOf({ AGENTRUN_HANDOFF: "1", AGENTRUN_HANDOFF_TAKEOVER: "20s" }), /AGENTRUN_HANDOFF_TAKEOVER \(20000 ms\) must be longer than a whole drain: .* \(22000 ms\)/);
});
