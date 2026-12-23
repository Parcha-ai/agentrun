// Several servers on one Postgres store at once (AGENTRUN_SHARED_STORE=1, shared-store.ts). Real server processes, each
// with its own data root and nothing else in common but the schema, behind a front that sends each connection to a ready
// one in turn: what one server takes, every other serves. Callers send without a pause while servers are replaced one at a
// time, and while one is killed. A server that holds the store alone (the switch off, as a build from before it) never
// serves beside them, whichever starts first.
import assert from "node:assert/strict";
import { test } from "node:test";
import { client as pgClient, postgresOnly } from "./store-target.mjs";
import { admin, deployment, health, seedInline, sleep, TOKEN, until } from "./fixtures/deployment-pg.mjs";
import { front, load, summary } from "./fixtures/handoff-harness.mjs";

const { sharedStoreProblem } = await import("../dist/shared-store.js");

/** Runs' folders on Archil, where nothing answers: these servers have no runner, so no folder is ever opened. */
const STAND_IN = "stand-in";
const ARCHIL = { AGENTRUN_ARCHIL_REGION: "aws-us-east-1", AGENTRUN_ARCHIL_S3_URL: "https://127.0.0.1:9", ARCHIL_API_KEY: STAND_IN };
const SHARED = { AGENTRUN_SHARED_STORE: "1", AGENTRUN_API_ONLY: "1", AGENTRUN_MIGRATE: "off", AGENTRUN_HANDOFF_LINGER: "1s", ...ARCHIL };
/** The same server with the switch off, as every server was before it. */
const ALONE = { AGENTRUN_SHARED_STORE: "0" };
const json = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
const base = (server) => `http://127.0.0.1:${server.port}/v2`;
const serving = async (server) => (await health(server.port).catch(() => undefined))?.body.status === "ok";
const call = async (server, method, path, body, headers = {}) => {
  const res = await fetch(`${base(server)}${path}`, { method, headers: { ...json, ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
};
/** The servers holding `schema`'s owner lock now, and how. */
const holders = (schema) => admin(`SELECT l.mode, l.pid FROM pg_locks l WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 2
  AND l.classid::bigint = (hashtext($1)::bigint & 4294967295) AND l.objid::bigint = (hashtext('owner')::bigint & 4294967295)`, [schema]);

async function sharing(t, names, env = {}) {
  const d = await deployment(t, { ...SHARED, ...env });
  await d.migrate();
  const servers = [];
  for (const name of names) servers.push(await d.start(name));
  for (const server of servers) await until(`server ${server.name} serving`, () => serving(server));
  return { d, servers };
}

test("two servers serve one store at once: what one takes the other reads, and a key sent to both at the same moment makes one run", { ...postgresOnly("servers sharing a store"), timeout: 180_000 }, async (t) => {
  const { d, servers: [a, b] } = await sharing(t, ["a", "b"]);
  assert.deepEqual((await holders(d.schema)).map((row) => row.mode), ["ShareLock", "ShareLock"], "each holds the store shared");
  const { runId, agentId } = await seedInline(base(a));
  assert.equal((await call(b, "GET", `/runs/${runId}`)).body.run_id, runId);
  for (let n = 0; n < 20; n++) {
    const start = (server) => call(server, "POST", `/agents/${agentId}/runs`, { input: { content: `Once ${n}.` } }, { "idempotency-key": `both-${n}` });
    const answers = await Promise.all([start(a), start(b), start(a), start(b)]);
    // A copy that comes while the first is at work is told so; asked again, it gets the first one's answer.
    for (const answer of answers) assert.ok(answer.status === 202 || answer.body.error.code === "idempotency_in_progress", JSON.stringify(answer));
    const again = await Promise.all([start(a), start(b)]);
    const ids = new Set([...answers.filter((one) => one.status === 202), ...again].map((one) => one.body.run_id));
    assert.equal(ids.size, 1, `key ${n} made one run: ${[...ids]}`);
  }
  const [{ runs }] = await admin(`SELECT count(*)::int AS runs FROM "${d.schema}".runs`);
  assert.equal(runs, 21, "one run a key, and the seeded one");
  const listed = async (server) => (await call(server, "GET", "/runs?limit=100")).body.runs.map((run) => [run.run_id, run.status]).sort();
  assert.equal((await listed(a)).length, 21);
  assert.deepEqual(await listed(b), await listed(a), "both list the same runs");
});

test("servers that share a store are replaced one at a time under load: no request fails and no key makes two runs", { ...postgresOnly("servers sharing a store"), timeout: 240_000 }, async (t) => {
  const { d, servers } = await sharing(t, ["a1", "b1"]);
  const service = await front({ probeMs: 500, propagationMs: 500 });
  t.after(() => service.close());
  for (const server of servers) service.add(server.port);
  await until("both in the rotation", () => service.ready().length === 2);
  const { runId, agentId } = await seedInline(`http://127.0.0.1:${service.port}/v2`);
  const callers = load({ base: `http://127.0.0.1:${service.port}/v2`, token: TOKEN, runId, agentId, mcp: false });
  await sleep(1_000);
  for (const old of servers) {
    const next = await d.start(`${old.name}-next`);
    await until("the new server serving beside both", () => serving(next));
    assert.ok(!next.said(/standing by|waiting up to/), "it waited for no one");
    service.add(next.port);
    await until("the new server in the rotation", () => service.ready().includes(next.port));
    old.child.kill("SIGTERM");
    service.terminating(old.port);
    assert.equal(await old.exited, 0, old.err.join("\n"));
    assert.ok(old.said(/draining: another server serves the store; stopping/), old.err.join("\n"));
    assert.ok(old.said(/every accepted request was answered/), old.err.join("\n"));
  }
  await sleep(1_000);
  const seen = summary(await callers.stop());
  t.diagnostic(`${seen.sent} requests over two replacements; slowest answer ${seen.slowestMs} ms (${seen.slowest?.kind})`);
  assert.deepEqual(seen.failed.map((r) => ({ kind: r.kind, status: r.status, error: r.error, body: r.body })), [], "no request failed");
  assert.deepEqual(seen.doubled, [], "no key answered two runs");
  const [{ runs }] = await admin(`SELECT count(*)::int AS runs FROM "${d.schema}".runs`);
  assert.equal(runs, seen.keys + 1, "one run per key, and the seeded one");
});

test("one server killed under load: the other goes on serving at once, and a caller's retry under its key makes no second run", { ...postgresOnly("servers sharing a store"), timeout: 180_000 }, async (t) => {
  const { d, servers: [a, b] } = await sharing(t, ["a", "b"]);
  const { agentId } = await seedInline(base(a));
  // Each caller sends to one server and, when that one is gone, sends the same key to the other. A key whose request the
  // killed server had begun is answered once that server's hold of it runs out (REPLAY_LEASE_MS), never worked beside it.
  const answered = new Map();
  let slowest = 0;
  let stop = false;
  const caller = async (n) => {
    for (let i = 0; !stop; i++) {
      const key = `kill-${n}-${i}`;
      const from = Date.now();
      for (let tries = 0; ; tries++) {
        const to = (n + i + tries) % 2 === 0 ? a : b;
        const answer = await call(to, "POST", `/agents/${agentId}/runs`, { input: { content: key } }, { "idempotency-key": key }).catch(() => undefined);
        if (answer?.status === 202) {
          answered.set(key, answer.body.run_id);
          break;
        }
        assert.ok(answer === undefined || answer.body.error.retry_after_ms !== undefined || answer.status === 503, JSON.stringify(answer));
        assert.ok(tries < 400, `key ${key} is answered`);
        await sleep(250);
      }
      slowest = Math.max(slowest, Date.now() - from);
    }
  };
  const callers = Array.from({ length: 8 }, (_, n) => caller(n));
  await sleep(1_500);
  a.child.kill("SIGKILL");
  await a.exited;
  assert.ok(await serving(b), "the other server serves on");
  await sleep(3_000);
  stop = true;
  await Promise.all(callers);
  const rows = await admin(`SELECT id FROM "${d.schema}".runs`);
  t.diagnostic(`${answered.size} keys answered; slowest, over its retries, ${slowest} ms`);
  assert.equal(rows.length, answered.size + 1, "one run per key, and the seeded one");
  assert.ok([...answered.values()].every((id) => rows.some((row) => row.id === id)));
  assert.equal((await holders(d.schema)).length, 1, "the dead server's share is gone");
});

test("a server that holds the store alone never serves beside those that share it: it stands by until the last of them stops, and they stand by for it", { ...postgresOnly("servers sharing a store"), timeout: 240_000 }, async (t) => {
  const { d, servers: [a, b] } = await sharing(t, ["a", "b"]);
  const { runId } = await seedInline(base(a));
  // A rollback: the build from before the switch starts while both serve.
  const alone = await d.start("alone", ALONE);
  await until("the server that holds the store alone standing by", async () => (await health(alone.port).catch(() => undefined))?.body.status === "standby");
  a.child.kill("SIGTERM");
  assert.equal(await a.exited, 0, a.err.join("\n"));
  await sleep(2_500);
  assert.equal((await health(alone.port)).body.status, "standby", "one still shares the store");
  assert.ok(await serving(b));
  b.child.kill("SIGTERM");
  assert.equal(await b.exited, 0, b.err.join("\n"));
  await until("it serves once the last has stopped", () => serving(alone));
  assert.deepEqual((await holders(d.schema)).map((row) => row.mode), ["ExclusiveLock"]);
  assert.equal((await call(alone, "GET", `/runs/${runId}`)).body.run_id, runId);
  // And forward again: the ones that share the store wait for it, then serve together.
  const [c, e] = [await d.start("c"), await d.start("e")];
  for (const server of [c, e]) await until(`${server.name} standing by`, async () => (await health(server.port).catch(() => undefined))?.body.status === "standby");
  assert.ok(await serving(alone));
  alone.child.kill("SIGTERM");
  assert.equal(await alone.exited, 0, alone.err.join("\n"));
  for (const server of [c, e]) await until(`${server.name} serving`, () => serving(server));
  assert.deepEqual((await holders(d.schema)).map((row) => row.mode), ["ShareLock", "ShareLock"]);
});

test("a server that loses its lock's connection takes its share back while the others serve", { ...postgresOnly("servers sharing a store"), timeout: 120_000 }, async (t) => {
  const { d, servers: [a, b] } = await sharing(t, ["a", "b"]);
  const { runId } = await seedInline(base(a));
  const [{ pid }] = await holders(d.schema);
  await admin("SELECT pg_terminate_backend($1)", [pid]);
  await until("both holding their share again", async () => (await holders(d.schema)).length === 2);
  for (const server of [a, b]) await until(`${server.name} serving`, async () => (await call(server, "GET", `/runs/${runId}`)).status === 200);
  assert.ok(!(await holders(d.schema)).some((row) => row.pid === pid));
  for (const server of [a, b]) assert.equal(server.child.exitCode, null, `${server.name} never went down`);
});

test("a start that may not share its store is refused in words that say what it needs", { ...postgresOnly("servers sharing a store"), timeout: 60_000 }, async (t) => {
  const d = await deployment(t, SHARED);
  await d.migrate();
  const console_ = await d.start("console", { AGENTRUN_API_ONLY: "0" });
  assert.notEqual(await console_.exited, 0);
  assert.ok(console_.said(/AGENTRUN_SHARED_STORE=1 .* needs AGENTRUN_API_ONLY=1/), console_.err.join("\n"));
  assert.deepEqual(await holders(d.schema), [], "refused before it takes the store");
  const disk = await d.start("disk", { AGENTRUN_ARCHIL_REGION: "", AGENTRUN_ARCHIL_S3_URL: "", ARCHIL_API_KEY: "" });
  assert.notEqual(await disk.exited, 0);
  assert.ok(disk.said(/AGENTRUN_SHARED_STORE=1 .* needs the runs' folders on Archil/), disk.err.join("\n"));
});

test("a draining server leaves its callers to no server that is still starting: it serves on until that one answers, or its wait is over", { ...postgresOnly("servers sharing a store"), timeout: 120_000 }, async (t) => {
  const { d, servers: [a] } = await sharing(t, ["a"], { AGENTRUN_HANDOFF_LINGER: "200ms", AGENTRUN_HANDOFF_STANDBY_WAIT: "3s" });
  // A server that took its share of the store and has not finished its start: its session holds the owner lock alone.
  const starting = await pgClient();
  t.after(() => starting.end());
  await starting.query("SELECT pg_advisory_lock_shared(hashtext($1), hashtext('owner'))", [d.schema]);
  const from = Date.now();
  a.child.kill("SIGTERM");
  await sleep(1_500);
  assert.equal((await call(a, "GET", "/runs")).status, 200, "still serving, past its linger");
  assert.equal(await a.exited, 0, a.err.join("\n"));
  assert.ok(Date.now() - from >= 3_000, `it waited: ${Date.now() - from} ms`);
  assert.ok(a.said(/draining: no other server waited within 3 s; stopping/), a.err.join("\n"));
});

test("sharedStoreProblem: each thing a server would keep to itself, named", () => {
  const fit = { postgres: true, migratesItself: false, apiOnly: true, runnerApart: true, tokenGiven: true, sealKeyGiven: true, pairedDevices: false };
  assert.equal(sharedStoreProblem(fit), undefined);
  assert.match(sharedStoreProblem({ ...fit, postgres: false }), /needs a Postgres store/);
  assert.match(sharedStoreProblem({ ...fit, migratesItself: true }), /AGENTRUN_MIGRATE=off/);
  assert.match(sharedStoreProblem({ ...fit, runnerApart: false }), /--no-runner/);
  assert.match(sharedStoreProblem({ ...fit, sealKeyGiven: false }), /AGENTRUN_SEAL_KEY, the same on each/);
  assert.match(sharedStoreProblem({ ...fit, pairedDevices: true }), /AGENTRUN_EMBEDDED_GRANTS unset/);
  assert.match(sharedStoreProblem({ ...fit, tokenGiven: false, apiOnly: false }), /AGENTRUN_API_ONLY=1.*; and AGENTRUN_TOKEN/);
});
