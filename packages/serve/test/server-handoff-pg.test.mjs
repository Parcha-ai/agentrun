// A rolling deploy on Postgres with AGENTRUN_HANDOFF=1 (handoff.ts): the new server stands by beside the old one, the old
// one drains on SIGTERM and lets the store go, and the new one takes it over and answers what it held. Two real server
// processes, each with its own data root, on one schema, behind a front that routes as a platform's service address
// does (fixtures/handoff-harness.mjs). Callers sending a run read, a keyed run create and an MCP call every 100 ms see no
// failed request, and each key makes one run. An old server that hangs in its drain is taken over within the takeover
// bound; a new server that dies mid-takeover leaves the old one serving until the next one stands by.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { connect } from "node:net";
import { test } from "node:test";
import { client as pgClient, postgresOnly } from "./store-target.mjs";
import { admin, deployment, health, seed, sleep, TOKEN, until } from "./fixtures/deployment-pg.mjs";
import { front, healthStatus, load, summary } from "./fixtures/handoff-harness.mjs";
import { schemaProblems } from "./schema-support.mjs";
const { openapiDocument } = await import("../dist/openapi.js");

const { handoffSettingsOf, HANDOFF_DEFAULTS, HttpDrain } = await import("../dist/handoff.js");

/** Where a health answer (`health`) differs from GET /v2/health's schema for its status. */
function healthProblems({ status, body }) {
  const doc = openapiDocument(() => undefined);
  const path = Object.keys(doc.paths).find((p) => /(^|\/)health$/.test(p));
  return schemaProblems(doc, doc.paths[path].get.responses[String(status)].content["application/json"].schema, body);
}

test("a rolling deploy with AGENTRUN_HANDOFF: callers through the service address see no failed request while the old server hands the store to the new one, and each Idempotency-Key makes one run", { ...postgresOnly("a deployment's Postgres store"), timeout: 180_000 }, async (t) => {
  const d = await deployment(t, { AGENTRUN_HANDOFF_LINGER: "1s" });
  const service = await front({ probeMs: 500, propagationMs: 500 });
  t.after(() => service.close());
  const base = `http://127.0.0.1:${service.port}/v2`;
  const old = await d.start("old");
  service.add(old.port);
  await until("the old server in the rotation", () => service.ready().includes(old.port), { server: old });
  const runId = await seed(base);
  const callers = load({ base, token: TOKEN, runId, agentId: "guide" });
  await sleep(1_000);
  // The new server stands by: ready to be routed to, holding what it gets, while the old one serves.
  const next = await d.start("new");
  service.add(next.port);
  await until("the new server standing by", () => service.ready().includes(next.port), { server: next });
  const standby = await health(next.port);
  assert.deepEqual(standby, { status: 200, body: { status: "standby", checks: { store: "standby", disk: "ok" } } });
  assert.deepEqual(healthProblems(standby), [], "the standby's health is the contract's");
  assert.equal((await health(old.port)).body.status, "ok", "the old server still serves the store");
  // The platform stops the old one once the new one reads ready.
  const stopAt = Date.now();
  old.child.kill("SIGTERM");
  service.terminating(old.port);
  await until("the old server draining", () => old.said(/draining: serving/), { server: old });
  const draining = await health(old.port);
  assert.deepEqual(draining, { status: 503, body: { status: "draining", checks: { store: "draining", disk: "ok" } } }, "out of the rotation while it drains");
  assert.deepEqual(healthProblems(draining), [], "the draining health is the contract's");
  await until("the new server serving the store", async () => (await health(next.port)).body.status === "ok", { server: next });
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
  await until("the old server serving", async () => (await healthStatus(old.port)) === 200, { server: old });
  const runId = await seed(`http://127.0.0.1:${old.port}/v2`);
  const next = await d.start("new");
  await until("the new server standing by", async () => (await healthStatus(next.port)) === 200, { server: next });
  old.child.kill("SIGTERM");
  await until("the old server saying it drains", () => old.said(/draining: serving/), { server: old });
  // Hung: it said it drains, and does nothing more.
  old.child.kill("SIGSTOP");
  const hungAt = Date.now();
  // A request sent to the standby now is held until it serves.
  const held = fetch(`http://127.0.0.1:${next.port}/v2/runs/${runId}`, { headers: { authorization: `Bearer ${TOKEN}` } });
  await until("the new server serving the store", async () => (await health(next.port)).body.status === "ok", { ms: 60_000, server: next });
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
  await until("the old server serving", async () => (await healthStatus(old.port)) === 200, { server: old });
  const oldBase = `http://127.0.0.1:${old.port}/v2`;
  await seed(oldBase);
  const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "idempotency-key": "before-handoff" };
  const create = (base) => fetch(`${base}/agents/guide/runs`, { method: "POST", headers, body: JSON.stringify({ input: { content: "Once." } }) }).then(async (res) => ({ status: res.status, body: await res.json() }));
  const first = await create(oldBase);
  assert.equal(first.status, 202);
  const dying = await d.start("dying");
  await until("the first new server standing by", async () => (await healthStatus(dying.port)) === 200, { server: dying });
  old.child.kill("SIGTERM");
  await until("the old server saying it drains", () => old.said(/draining: serving/), { server: old });
  dying.child.kill("SIGKILL");
  await dying.exited;
  // No standby waits now: past its linger the old server still answers what reaches it.
  await sleep(1_500);
  const read = await fetch(`${oldBase}/runs/${first.body.run_id}`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(read.status, 200, "the old server keeps serving while no standby waits");
  assert.equal(read.headers.get("connection"), "close", "each answer closes its connection while it drains");
  const next = await d.start("next");
  await until("the next server serving the store", async () => (await healthStatus(next.port)) === 200 && (await health(next.port)).body.status === "ok", { ms: 90_000, server: next });
  assert.equal(await old.exited, 0, old.err.join("\n"));
  assert.ok(old.said(/draining: a standby waits; handing over/), old.err.join("\n"));
  const replay = await create(`http://127.0.0.1:${next.port}/v2`);
  assert.equal(replay.status, 202);
  assert.equal(replay.body.run_id, first.body.run_id, "the key made one run across the three servers");
});

test("a new server whose schema awaits a migration fails its start before it stands by, so the old server is never asked to hand over", { ...postgresOnly("a deployment's Postgres store"), timeout: 120_000 }, async (t) => {
  const d = await deployment(t, {});
  const old = await d.start("old");
  await until("the old server serving", async () => (await healthStatus(old.port)) === 200, { server: old });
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
  await until("the old server serving", async () => (await healthStatus(old.port)) === 200, { server: old });
  const locker = await pgClient();
  let stuck;
  try {
    await locker.query(`BEGIN; LOCK TABLE ${d.schema}.schema_migrations IN ACCESS EXCLUSIVE MODE`);
    stuck = await d.start("stuck", { AGENTRUN_MIGRATE: "off" });
    await until("the new server's end", () => stuck.child.exitCode !== null, { ms: 45_000, server: stuck });
  } finally {
    await locker.end();
  }
  assert.notEqual(stuck.child.exitCode, 0, stuck.err.join("\n"));
  assert.ok(stuck.said(/the standby's check of the schema/), stuck.err.join("\n"));
  assert.ok(!stuck.said(/standing by/), "it never stood by, so it never answered ready");
  assert.equal((await health(old.port)).body.status, "ok", "the old server still serves the store");
});

test("a request a closing drain did not start is answered as a restart's: 503, to be sent again", async (t) => {
  const drain = new HttpDrain(async () => "ok");
  const server = createServer(drain.request((_req, res) => res.end()));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  // The drain closes a stand-in, so this server still takes the request a real one would get on an open connection.
  await drain.drain({ server: { close() {}, closeIdleConnections() {} }, store: undefined, settings: { ...HANDOFF_DEFAULTS, lingerMs: 0, standbyWaitMs: 0, drainMs: 0 }, say: () => {} });
  const res = await fetch(`http://127.0.0.1:${server.address().port}/v2/agents`);
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("retry-after"), "1");
  const { error } = await res.json();
  assert.equal(error.code, "unavailable");
  assert.equal(error.message, "This AgentRun server is handing over to a new one, and did not start the request. Send it again in 1 s.");
  assert.equal(error.retryable, true);
  assert.equal(error.details?.reason, "server_unavailable");
});

for (const shared of [false, true]) test(`a request sent on a kept connection as the drain goes on to close is served, not dropped (${shared ? "beside other servers" : "handing the store over"})`, async (t) => {
  const HEAD = "GET /v2/agents HTTP/1.1\r\nhost: a\r\n\r\n";
  const drain = new HttpDrain(async () => "ok");
  const server = createServer(drain.request((_req, res) => res.end("served")));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const connection = async () => {
    const socket = connect(server.address().port, "127.0.0.1");
    const caller = { said: "", ask: () => { caller.said = ""; socket.write(HEAD); }, closed: new Promise((resolve) => socket.on("close", resolve)) };
    socket.on("data", (bytes) => { caller.said += bytes; }).on("error", () => {});
    caller.ask();
    await until("the first answer", () => caller.said.endsWith("served"));
    return caller;
  };
  const [asks, quiet] = [await connection(), await connection()];
  const store = { markDraining: async () => {}, standbyWaiting: async () => true };
  // Its last line before it closes: the request is on its way, and this process has not read it yet.
  await drain.drain({ server, store, shared, settings: { ...HANDOFF_DEFAULTS, lingerMs: 50 }, say: (line) => { if (/ waits; handing over$|serves the store; stopping$/.test(line)) asks.ask(); } });
  await Promise.all([asks.closed, quiet.closed]);
  assert.match(asks.said, /^HTTP\/1\.1 200 OK\r\n[^]*connection: close\r\n[^]*served$/i);
  assert.ok(quiet.said.endsWith("served"), "a quiet one is closed at once, as before");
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
