// The server's check of a run's `model_login` ask against its own records (src/model-login-claim.ts), over the relay a
// separate runner asks through, on the store under test (SQLite, or Postgres with AGENTRUN_TEST_PG_URL): the host is asked
// only for the claim that holds the run, for the connection and generation the run was started on, under the one worker key
// that claim asks with; a runner's restart (a new claim, a new key) gets its login, and the old claim's ask does not. The
// host is a server in this process, its tokens made up.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { stores } from "./runner-support.mjs";
import { hookServer, until } from "./trigger-support.mjs";

const { launchBody } = await import("../dist/run-launch.js");
const { modelAccessOf, modelLoginKeyOf } = await import("../dist/model-access.js");
const { modelLoginCheck } = await import("../dist/model-login-claim.js");
const { newWorkerKeys, sealModelLogin } = await import("../dist/model-login-envelope.js");
const { LEARNING_ASK_PREFIX, modelLoginOf, startLearningRelay, writeLearningJudge } = await import("../dist/learning-judge.js");
const { mintSecret } = await import("../dist/standard-webhooks.js");

const TOKEN = "not-a-secret-model-login-claim";
const ACCESS = { kind: "host_login", provider: "claude", connection_id: "conn-1", generation: 5 };
const KEPT = { meters: null, spend: { usd: 0, basis: "list" }, learning: null };

/** A server's store with its relay (checked as the server's is, unless `loginCheck` says otherwise), a runner's store, a
 *  host that seals TOKEN for whoever asks (after `hold`, when a test sets one), and a run on ACCESS nobody claimed yet. */
async function world(t, options = {}) {
  const { server, runners: [runner], clock } = await stores();
  const sealKey = randomBytes(32);
  const host = { hold: undefined };
  const hook = await hookServer(t, async (res, ask) => {
    await host.hold;
    const expires = new Date(Date.now() + 3_600_000).toISOString();
    const envelope = sealModelLogin(TOKEN, { eventId: ask.event_id, runId: ask.run_id, epoch: ask.epoch, turn: ask.turn, provider: ask.provider, connectionId: ask.connection_id, generation: ask.generation, workerPublicKey: ask.worker_public_key, expiresAt: expires });
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ envelope, expires_at: expires }));
  });
  await writeLearningJudge(server.settings, { judged: false, relay: true });
  const loginCheck = "loginCheck" in options ? options.loginCheck : modelLoginCheck(server);
  const relay = startLearningRelay({ settings: server.settings, hook: { url: hook.url, secret: mintSecret() }, sealKey, pollMs: 10, ...(loginCheck ? { loginCheck } : {}) });
  t.after(() => relay.close());
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: launchBody({ input: { content: "Do the task." }, title: "Do the task.", place: { mode: "runner" }, modelAccess: modelAccessOf(ACCESS) }) });
  const login = modelLoginOf(runner.settings, undefined, { sealKey, pollMs: 10 });
  /** `claim`'s ask under `keys`, as its runner makes it. */
  const ask = (claim, keys, over = {}) => login({ kind: "model_login", run_id: claim.runId, epoch: claim.epoch, turn: 0, provider: "claude", connection_id: "conn-1", generation: 5, worker_public_key: keys.publicKey, ...over });
  const claimed = (name) => runner.claim("run-1", name, { leaseMs: 60_000 });
  return { server, runner, clock, host, hook, ask, claimed };
}
const given = (answer) => assert.ok(answer.login, JSON.stringify(answer));
const refused = (answer, words) => {
  assert.equal(answer.login, undefined);
  assert.equal(answer.code, "model_login_unanswered", JSON.stringify(answer));
  assert.match(answer.words, words);
};

test("the claim that holds the run gets its login, and again under the same worker key; a second key in that claim is refused and the host is not asked", async (t) => {
  const { ask, claimed, hook } = await world(t);
  const claim = await claimed("runner-a");
  const keys = newWorkerKeys();
  given(await ask(claim, keys));
  given(await ask(claim, keys, { refused_fingerprint: `sha256:${"0".repeat(64)}` }));
  assert.equal(hook.got.length, 2);
  refused(await ask(claim, newWorkerKeys()), /did not ask it: this claim of the run already asked with another worker key/);
  assert.equal(hook.got.length, 2, "the host never heard of the second key");
  given(await ask(claim, keys));
});

test("a runner's restart gets its login: the new claim asks with a new key, and the old claim's ask is refused, under its own key or the new one", async (t) => {
  const { runner, ask, claimed, hook } = await world(t);
  const old = await claimed("runner-a");
  const oldKeys = newWorkerKeys();
  given(await ask(old, oldKeys));
  await runner.release(old, { state: "queued" });
  const next = await claimed("runner-b");
  const nextKeys = newWorkerKeys();
  refused(await ask(old, oldKeys), /did not ask it: the claim that asked no longer holds the run/);
  given(await ask(next, nextKeys));
  assert.equal(hook.got.length, 2);
  refused(await ask(old, oldKeys), /no longer holds the run/);
  refused(await ask(old, nextKeys), /no longer holds the run/);
  assert.equal(hook.got.length, 2, "the host was asked for the live claim alone");
  given(await ask(next, nextKeys));
});

test("an ask in flight when its claim is lost has the host's answer dropped", async (t) => {
  const { runner, ask, claimed, hook, host } = await world(t);
  const old = await claimed("runner-a");
  let go;
  host.hold = new Promise((resolve) => (go = resolve));
  const asked = ask(old, newWorkerKeys());
  await until(() => hook.got.length === 1, "the host was asked");
  await runner.release(old, { state: "queued" });
  const next = await claimed("runner-b");
  go();
  refused(await asked, /dropped its answer: the claim that asked no longer holds the run/);
  given(await ask(next, newWorkerKeys()));
});

test("a run that ended, and a claim whose lease ran out, get no login", async (t) => {
  const { runner, clock, ask, claimed, hook } = await world(t);
  const lapsed = await runner.claim("run-1", "runner-a", { leaseMs: 1_500 });
  await until(async () => (await runner.settings.putIfAbsent("probe", 1, undefined, lapsed).then(() => false, () => true)) || (clock.skewMs += 500, false), "the lease ran out");
  refused(await ask(lapsed, newWorkerKeys()), /no longer holds the run/);
  const claim = await claimed("runner-b");
  await runner.runs.update(claim, { state: "stopped", outcome: "cancelled", summary: "stopped by a person" });
  refused(await ask(claim, newWorkerKeys()), /no longer holds the run/);
  assert.equal(hook.got.length, 0);
});

test("an ask for another connection or generation than the run was started on, or for a run on no such login, is refused", async (t) => {
  const { server, runner, ask, claimed, hook } = await world(t);
  const claim = await claimed("runner-a");
  const keys = newWorkerKeys();
  refused(await ask(claim, keys, { connection_id: "conn-2" }), /did not ask it: the run is not on that model login/);
  refused(await ask(claim, keys, { generation: 6 }), /not on that model login/);
  await server.runs.create({ id: "run-2", agentId: "agent-1", revisionId: "rev-1" }, { body: launchBody({ input: { content: "Hello." }, title: "Hello.", place: { mode: "runner" } }) });
  refused(await ask(await runner.claim("run-2", "runner-a", { leaseMs: 60_000 }), keys), /not on that model login/);
  refused(await ask({ runId: "run-none", epoch: 1 }, keys), /did not ask it/);
  assert.equal(hook.got.length, 0);
});

test("a relay with no check, or one whose store can't be read, asks the host for no login", async (t) => {
  const none = await world(t, { loginCheck: undefined });
  refused(await none.ask(await none.claimed("runner-a"), newWorkerKeys()), /did not ask it: this server can't check the claim that asked/);
  assert.equal(none.hook.got.length, 0);
  const down = async () => { throw new Error("the store is down"); };
  const unread = await world(t, { loginCheck: modelLoginCheck({ settings: { get: down, putIfAbsent: down, replaceIf: down }, runs: { launch: down } }) });
  refused(await unread.ask(await unread.claimed("runner-a"), newWorkerKeys()), /did not ask it: the claim that asked could not be checked/);
  assert.equal(unread.hook.got.length, 0);
});

test("what the check keeps is the claim's public key alone, gone with the run's purge", async (t) => {
  const { server, runner, ask, claimed } = await world(t);
  const claim = await claimed("runner-a");
  const keys = newWorkerKeys();
  given(await ask(claim, keys));
  assert.deepEqual(await server.settings.get(modelLoginKeyOf("run-1")), { v: 1, epoch: claim.epoch, key: keys.publicKey });
  assert.deepEqual(await server.settings.all({ prefix: LEARNING_ASK_PREFIX }), []);
  await runner.runs.update(claim, { state: "stopped", outcome: "cancelled", summary: "stopped by a person" });
  await server.runs.purge("run-1", KEPT);
  assert.equal(await server.settings.get(modelLoginKeyOf("run-1")), undefined);
});
