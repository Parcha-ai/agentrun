// The calls to a phone's provider that the server makes for its runners (phone-calls.ts), with real processes: two servers
// that share one Postgres store, and a runner beside them, as a deployment replaces its servers. The provider and its phones
// are stand-ins behind sockets (fixtures/phone-world.mjs), which keep who made each request. In every case one start is one
// phone, whichever server answers for it, and no phone is left when it is let go.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { deployment, health, TOKEN, until } from "./fixtures/deployment-pg.mjs";
import { freePort } from "./fixtures/ports.mjs";
import { phoneWorld } from "./fixtures/phone-world.mjs";
import { publishedCli } from "./fixtures/published-engine.mjs";
import { postgresOnly } from "./store-target.mjs";

/** Runs' folders on Archil, where nothing answers: a computer started for no agent opens none. */
const ARCHIL = { AGENTRUN_ARCHIL_REGION: "aws-us-east-1", AGENTRUN_ARCHIL_S3_URL: "https://127.0.0.1:9", ARCHIL_API_KEY: "fake-test-key" };
const SHARED = { AGENTRUN_SHARED_STORE: "1", AGENTRUN_API_ONLY: "1", AGENTRUN_MIGRATE: "off", AGENTRUN_HANDOFF_LINGER: "1s", AGENTRUN_TELEMETRY: "0", ...ARCHIL };
const options = { ...postgresOnly("servers sharing a store"), timeout: 170_000 };

const call = async (server, method, path, body, headers = {}) => {
  const res = await fetch(`http://127.0.0.1:${server.port}/v2${path}`, { method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
};
const start = (server, key) => call(server, "POST", "/computers/held", { kind: "phone", provider: "phone-harness", limits: { max_seconds: 120 } }, { "idempotency-key": key });
const release = (server, id) => call(server, "DELETE", `/computers/held/${id}`);

/** A build from before the server made these calls: its runner makes its own, with the key it holds. */
const EARLIER = ["0.1.0-beta.1564", "sha512-fqjYey5YE+0yIjgSsHlewZsaZB0dyR3yODbdjFI6kcmFSRlpAiAVA1i33rCAXF3Q+kP4DeJwTNVXBSdN13aorg==", "2026-12-29T04:03:00Z"];

/** Servers a and b on one store, each making the phones' calls, and a runner r1 that holds no key of the provider's;
 *  `earlier`, the CLI of an earlier build, whose runner r1 is, with that key or (`key` false) without. */
async function world(t, { onAnswer, earlier, key = false } = {}) {
  const phones = await phoneWorld(t, { onAnswer });
  const d = await deployment(t, SHARED);
  await d.migrate();
  const server = async (name) => {
    const env = { ...(await phones.env(name)), AGENTRUN_PHONE_CALLS: "1" };
    const port = await freePort();
    return d.spawned(name, port, ["--data", join(d.root, name), "--port", String(port), "--no-runner"], env);
  };
  const [a, b] = [await server("a"), await server("b")];
  for (const one of [a, b]) await until(`server ${one.name} serving`, async () => (await health(one.port).catch(() => undefined))?.body.status === "ok", { server: one });
  const run = async (name, holds, cli) => {
    const made = d.spawned(name, undefined, ["runner", "--data", join(d.root, name), "--name", name], await phones.env(name, { key: holds }), cli);
    await until(`runner ${name} ready`, () => made.said(new RegExp(`^Runner ${name} ready: `)), { server: made });
    return made;
  };
  const r1 = await run("r1", key, earlier);
  const gone = async () => {
    await until("no phone up", () => phones.up().length === 0, 30_000);
    assert.deepEqual(phones.calls().filter((one) => /^r/.test(one.who)), [], "no runner made a call of its own");
  };
  return { phones, a, b, r1, run, gone };
}
const CREATE = ["POST", /^\/sessions$/];
const END = ["DELETE", /^\/sessions\/[^/]+$/];
const by = (calls) => calls.map((one) => one.who);

test("one start sent to two servers at the same moment makes one phone, and a release sent to both ends it once for all", options, async (t) => {
  const { phones, a, b, gone } = await world(t);
  const answers = await Promise.all([start(a, "both"), start(b, "both"), start(a, "both"), start(b, "both")]);
  for (const one of answers) assert.ok(one.status === 201 || one.body.error.code === "idempotency_in_progress", JSON.stringify(one));
  // Asked again once the first is answered, both servers name the same phone.
  const again = await Promise.all([start(a, "both"), start(b, "both")]);
  assert.deepEqual(again.map((one) => one.status), [201, 201], JSON.stringify(again));
  const ids = new Set([...answers, ...again].filter((one) => one.status === 201).map((one) => one.body.id));
  assert.equal(ids.size, 1, "one computer");
  assert.equal(phones.calls(...CREATE).length, 1, "one create at the provider");
  assert.equal(phones.up().length, 1, "one phone up");
  const [id] = ids;
  for (const one of await Promise.all([release(a, id), release(b, id)])) assert.equal(one.status, 200, JSON.stringify(one));
  await gone();
  assert.equal(phones.calls(...CREATE).length, 1, "and none was made after");
});

test("a phone one server started is ended by the other, both of them up", options, async (t) => {
  const { phones, a, b, gone } = await world(t);
  // A server that is held still takes no ask, so which one makes a call is this test's to say.
  b.child.kill("SIGSTOP");
  const started = await start(a, "one");
  assert.equal(started.status, 201, JSON.stringify(started));
  b.child.kill("SIGCONT");
  a.child.kill("SIGSTOP");
  const used = await call(b, "POST", `/computers/held/${started.body.id}/call`, { method: "apps.list", params: {} });
  assert.equal(used.status, 200, JSON.stringify(used));
  assert.equal((await release(b, started.body.id)).status, 200);
  await gone();
  a.child.kill("SIGCONT");
  assert.deepEqual([by(phones.calls(...CREATE)), [...new Set(by(phones.calls(...END)))]], [["a"], ["b"]]);
  assert.equal((await call(a, "GET", `/computers/held/${started.body.id}`)).body.state, "ended", "the first server reads it ended");
});

test("the server that started a phone is killed: the other serves the phone and ends it", options, async (t) => {
  const { phones, a, b, gone } = await world(t);
  b.child.kill("SIGSTOP");
  const started = await start(a, "one");
  assert.equal(started.status, 201, JSON.stringify(started));
  b.child.kill("SIGCONT");
  a.child.kill("SIGKILL");
  await a.exited;
  const used = await call(b, "POST", `/computers/held/${started.body.id}/call`, { method: "apps.list", params: {} });
  assert.equal(used.status, 200, JSON.stringify(used));
  assert.equal(phones.up().length, 1, "the phone stayed up");
  assert.equal((await release(b, started.body.id)).status, 200);
  await gone();
  assert.deepEqual([by(phones.calls(...CREATE)), [...new Set(by(phones.calls(...END)))]], [["a"], ["b"]]);
});

test("a server killed after the provider made the phone and before it heard so: no second phone is made, and none is left", options, async (t) => {
  let a, b;
  const killed = Promise.withResolvers();
  const w = await world(t, { onAnswer: async (one) => {
    if (one.who !== "a" || one.method !== "POST" || one.path !== "/sessions") return;
    b.child.kill("SIGCONT");
    a.child.kill("SIGKILL");
    killed.resolve();
  } });
  ({ a, b } = w);
  b.child.kill("SIGSTOP");
  const lost = start(a, "one").then(() => assert.fail("the killed server answered"), () => undefined);
  await killed.promise;
  await lost;
  // The caller asks the other server under the same key, as a client does whose connection broke.
  let again;
  await until("the other server's answer", async () => {
    again = await start(b, "one");
    return again.body?.error?.code !== "idempotency_in_progress";
  }, 90_000);
  assert.ok(w.phones.up().length <= 1, "never two phones up");
  t.diagnostic(`the retry was answered ${again.status} ${again.body.error?.code ?? "up"}; creates: ${by(w.phones.calls(...CREATE))}`);
  for (const one of (await call(b, "GET", "/computers/held")).body.computers) assert.equal((await release(b, one.id)).status, 200);
  await w.gone();
  assert.equal(new Set(w.phones.calls(...CREATE).map((one) => one.key)).size, 1, "every create carried one key");
});

test("a runner of an earlier build beside servers that make the calls: with a key it makes its phone's calls itself, start to end; without one it starts none and says why", { ...options, timeout: 175_000 }, async (t) => {
  const earlier = await publishedCli(t, ...EARLIER);
  await t.test("with the key", async (t) => {
    const { phones, a, b, r1, run } = await world(t, { earlier, key: true });
    const answers = await Promise.all([start(a, "one"), start(b, "one")]);
    for (const one of answers) assert.ok(one.status === 201 || one.body.error.code === "idempotency_in_progress", JSON.stringify(one));
    const { id } = (await start(b, "one")).body;
    assert.deepEqual(by(phones.calls(...CREATE)), ["r1"], "one phone, made by the runner as before; the servers made none");
    // Replaced as a deployment does: told to stop beside a runner of this build, which holds no key.
    await run("r2", false);
    r1.child.kill("SIGTERM");
    const used = await call(b, "POST", `/computers/held/${id}/call`, { method: "apps.list", params: {} });
    t.diagnostic(`a call while the earlier runner stops: ${used.status} ${used.body.error?.code ?? "answered"}`);
    assert.equal((await release(b, id)).status, 200);
    await until("no phone up", () => phones.up().length === 0, 40_000);
    assert.equal(phones.calls(...CREATE).length, 1, "and no second phone was made for it");
  });
  await t.test("without the key", async (t) => {
    const { phones, a } = await world(t, { earlier });
    const refused = await start(a, "one");
    assert.equal(refused.status, 409, JSON.stringify(refused));
    assert.equal(refused.body.error.code, "computer_unavailable");
    assert.match(refused.body.error.message, /needs its key PHONE_HARNESS_API_KEY/);
    assert.deepEqual(phones.calls(...CREATE), [], "no phone was made");
  });
});

test("a runner of an earlier build killed while its phone is up: the servers end only phones they made, and no second one is made", options, async (t) => {
  const { phones, a, b, r1, run } = await world(t, { earlier: await publishedCli(t, ...EARLIER), key: true });
  const { id } = (await start(a, "one")).body;
  r1.child.kill("SIGKILL");
  await r1.exited;
  await run("r2", false);
  assert.equal((await release(b, id)).status, 200);
  await until("the computer read as ended", async () => (await call(b, "GET", `/computers/held/${id}`)).body.state === "ended", 120_000);
  // Why the calls are given to the server only once no runner of an earlier build is left (phone-calls.ts).
  assert.equal(phones.up().length, 1);
  assert.deepEqual(phones.calls(...END), []);
  assert.ok([...phones.fake.sessions.values()][0].timeout_seconds <= 30 * 60, "the provider ends it within half an hour");
  assert.equal(phones.calls(...CREATE).length, 1);
});
