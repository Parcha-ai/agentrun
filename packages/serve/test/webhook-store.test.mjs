// The outbound webhook in the one store, on SQLite and on Postgres (AGENTRUN_TEST_PG_URL, `npm run test:pg`): the webhook,
// its sealed signing secret and its outbox are store rows, so a webhook saved before a restart is still set after it,
// signs with the same secret, and tells each moment once across restarts.
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openPostgresStore, openSqliteStore } from "../dist/store/index.js";
import { shownUrl, WEBHOOK_CHANNEL, Webhooks } from "../dist/webhooks.js";
import { dropSchema, freshSchema, onPostgres, PG_URL } from "./store-target.mjs";
import { stranger } from "./fixtures/stranger.mjs";

/** A place for one store, opened and closed by the test as a server's starts and stops would: a schema of its own on
 *  Postgres, a data directory of its own on SQLite; removed after the test. */
async function place(t) {
  if (onPostgres) {
    const schema = await freshSchema();
    t.after(() => dropSchema(schema));
    return () => openPostgresStore({ url: PG_URL, schema });
  }
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "webhook-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return () => openSqliteStore({ dataDir: dir });
}

/** A server's start on the store `open` opens: the store, and the webhook over it, its secret sealed in the store under
 *  seal key `key`. Its receiver is on this machine, so the operator's switch for private targets is on. `stop()` stops the
 *  webhook, then closes the store. */
async function start(open, key) {
  const store = await open();
  const webhooks = new Webhooks(store, key, () => undefined, { retryMs: [], privateTargets: true });
  await webhooks.load();
  return { store, webhooks, stop: async () => (await webhooks.close(), await store.close()) };
}

/** A receiver on the loopback interface: every request it gets, each answered 200; `when(n)` once it holds `n`. */
async function receiver(t) {
  const got = [];
  const waiting = [];
  const server = createServer((req, res) => {
    if (stranger(req, res)) return;
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      got.push({ headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
      for (const w of [...waiting]) if (got.length >= w.n) (waiting.splice(waiting.indexOf(w), 1), w.resolve());
      res.writeHead(200).end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => (server.close(resolve), server.closeAllConnections())));
  const when = (n) => (got.length >= n ? Promise.resolve() : new Promise((resolve) => waiting.push({ n, resolve })));
  return { url: `http://127.0.0.1:${server.address().port}/hook`, got, when };
}

/** The Standard Webhooks signature of a request under `secret`, as a receiver checks it. */
const signs = (secret, { headers, body }) => {
  const expected = createHmac("sha256", Buffer.from(secret.slice("whsec_".length), "base64")).update(`${headers["webhook-id"]}.${headers["webhook-timestamp"]}.${body}`).digest("base64");
  return String(headers["webhook-signature"]).split(" ").includes(`v1,${expected}`);
};

test(`a webhook saved before a restart is still set after it, signs with the secret it was saved with, and tells a run's end once across restarts (${onPostgres ? "Postgres" : "SQLite"})`, async (t) => {
  const open = await place(t);
  const key = randomBytes(32);
  const hook = await receiver(t);
  // Saved, then the server stops.
  const first = await start(open, key);
  const saved = await first.webhooks.save({ url: hook.url });
  assert.equal(saved.created, true);
  assert.match(saved.secret, /^whsec_/);
  await first.stop();

  // Restarted: the webhook is still set, its secret still opens, and a run's end is sent once, signed with it.
  const second = await start(open, key);
  const view = second.webhooks.view();
  assert.deepEqual([view.configured, view.url, view.signing, view.disabled], [true, shownUrl(hook.url), "sealed", null], "the webhook survives the restart");
  // The run its notice names, in the store (a message and its ledger row name their run).
  await second.store.agents.create({ id: "agent-1", name: "agent-1" }, { id: "rev-1", kind: "agentic", body: {} });
  await second.store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const run = { run_id: "run-1", agent_id: "agent-1", status: "completed", title: "t" };
  const ended = new Date().toISOString();
  assert.equal(await second.webhooks.emit("run.ended", run, ended), "queued");
  assert.equal(await second.webhooks.emit("run.ended", run, ended), "queued", "the same end again: already queued");
  await hook.when(1);
  // Received is not answered: the try is in the log once its answer is read, and the stop then waits for its write (a
  // stop before it would cut the try, and the next start would send it again, as it should).
  while ((await second.webhooks.attemptsView()).attempts.length === 0) await new Promise((resolve) => setImmediate(resolve));
  await second.stop();
  assert.equal(hook.got.length, 1, "sent once");
  assert.ok(signs(saved.secret, hook.got[0]), "signed with the secret the first PUT showed");
  assert.equal(JSON.parse(hook.got[0].body).data.run_id, "run-1");

  // Restarted again: the ledger kept that end, so the same end queues nothing, and nothing is pending to send.
  const third = await start(open, key);
  t.after(() => third.stop());
  assert.equal(await third.webhooks.emit("run.ended", run, ended), "queued", "already queued, in the store's ledger");
  assert.deepEqual((await third.webhooks.attemptsView()).attempts.map((a) => [a.webhook_id, a.status_code]), [[hook.got[0].headers["webhook-id"], 200]], "the delivery log survives too");
  assert.equal(hook.got.length, 1, "never sent twice");
});

/** Two servers on one store: each its own webhook over it, `open(options)` the next, stopped after the test. */
async function shared(t) {
  const open = await place(t);
  const store = await open();
  const key = randomBytes(32);
  const servers = [];
  t.after(async () => {
    for (const server of servers) await server.close();
    await store.close();
  });
  await store.agents.create({ id: "agent-1", name: "agent-1" }, { id: "rev-1", kind: "agentic", body: {} });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const server = async (options = {}) => {
    const webhooks = new Webhooks(store, key, () => undefined, { retryMs: [], privateTargets: true, ...options });
    await webhooks.load();
    servers.push(webhooks);
    return webhooks;
  };
  return { store, server };
}
/** A receiver that holds its first answer until `answer()`, and counts what it was sent. */
async function slowReceiver(t) {
  const got = [];
  let answer;
  const held = new Promise((resolve) => (answer = resolve));
  let arrived;
  const first = new Promise((resolve) => (arrived = resolve));
  const server = createServer((req, res) => {
    if (stranger(req, res)) return;
    req.resume().on("end", async () => {
      got.push(req.headers["webhook-id"]);
      arrived();
      if (got.length === 1) await held;
      res.writeHead(200).end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => (answer(), server.close(resolve), server.closeAllConnections())));
  return { url: `http://127.0.0.1:${server.address().port}/hook`, got, first, answer };
}
const until = async (what) => {
  for (let i = 0; i < 500; i++) {
    if (await what()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("never came");
};
const ended = () => new Date().toISOString();
const notice = { run_id: "run-1", agent_id: "agent-1", status: "completed", title: "t" };

test("a server that starts while another is sending a message leaves it to that server, and it is sent once", async (t) => {
  const { store, server } = await shared(t);
  const hook = await slowReceiver(t);
  const one = await server();
  await one.save({ url: hook.url });
  await one.emit("run.ended", notice, ended());
  await hook.first;
  const [post] = await store.channels.queued(WEBHOOK_CHANNEL);
  await server({ rescanMs: 10 });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(hook.got, [post.id], "the second server sent nothing");
  assert.equal((await store.channels.get(post.id)).claim, post.claim, "the first server's try still holds it");
  hook.answer();
  await until(async () => (await one.attemptsView()).attempts.length === 1);
  assert.equal((await store.channels.get(post.id)).state, "sent");
  assert.deepEqual(hook.got, [post.id]);
});

test("a message cut by its server's stop is sent by the next server at once, not when its claim runs out", async (t) => {
  const { store, server } = await shared(t);
  const hook = await slowReceiver(t);
  const one = await server();
  await one.save({ url: hook.url });
  await one.emit("run.ended", notice, ended());
  await hook.first;
  const [{ id }] = await store.channels.queued(WEBHOOK_CHANNEL);
  await one.close();
  assert.equal((await store.channels.get(id)).state, "queued");
  await server();
  await until(async () => (await store.channels.get(id)).state === "sent");
  assert.deepEqual(hook.got, [id, id], "under the same id");
});

test("a message whose server went down is taken up by one still running, unless its webhook is off here", async (t) => {
  const { store, server } = await shared(t);
  const hook = await slowReceiver(t);
  hook.answer();
  const off = await server({ rescanMs: 10 });
  const left = { id: "msg_left", channel: WEBHOOK_CHANNEL, runId: "run-1", moment: "run.ended", body: "{}", nextAt: Date.now() };
  await store.channels.post(left);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal((await store.channels.get(left.id)).state, "queued", "a server with no webhook leaves it, never drops it");
  await off.save({ url: hook.url });
  await until(async () => (await store.channels.get(left.id)).state === "sent");
  assert.deepEqual(hook.got, [left.id]);
});

test("a webhook one server changes is the one the others send to: a new receiver under its new secret, and nothing once it is removed", async (t) => {
  const { store, server } = await shared(t);
  const [before, now] = [await receiver(t), await receiver(t)];
  const one = await server();
  await one.save({ url: before.url });
  const two = await server({ rescanMs: 10 });
  const { secret } = await one.save({ url: now.url });
  assert.equal(await two.emit("run.ended", notice, ended()), "queued");
  await now.when(1);
  assert.ok(signs(secret, now.got[0]), "signed with the new receiver's secret");
  assert.equal(before.got.length, 0, "nothing goes to the old receiver");

  await one.remove();
  await until(() => !two.view().configured);
  assert.equal(await two.emit("run.ended", notice, new Date(Date.now() + 1000).toISOString()), "off");
  await one.save({ url: now.url });
  await until(() => two.view().configured && two.view().signing === "sealed");
});

test("a message queued before a server starts with no webhook is left in the queue", async (t) => {
  const { store, server } = await shared(t);
  await store.channels.post({ id: "msg_kept", channel: WEBHOOK_CHANNEL, runId: "run-1", moment: "run.ended", body: "{}", nextAt: Date.now() });
  await server({ rescanMs: 10 });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal((await store.channels.get("msg_kept")).state, "queued");
});

/** The next webhook setting written reaches the store, and the write that makes it durable fails. */
function failsAfterPut(t, store) {
  const put = store.settings.put.bind(store.settings);
  t.mock.method(store.settings, "put", async (...args) => {
    await put(...args);
    t.mock.method(store, "flush", async () => { throw new Error("the store is down"); }, { times: 1 });
  }, { times: 1 });
}

test("a new receiver whose save failed after its setting was written is taken back: every server still sends to the one set before", { timeout: 15_000 }, async (t) => {
  const { store, server } = await shared(t);
  const [before, refused] = [await receiver(t), await receiver(t)];
  const one = await server({ rescanMs: 10 });
  const { secret } = await one.save({ url: before.url });
  const two = await server({ rescanMs: 10 });
  failsAfterPut(t, store);
  await assert.rejects(one.save({ url: refused.url }), /the store is down/);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(await one.emit("run.ended", notice, ended()), "queued");
  await before.when(1);
  assert.equal(await two.emit("run.ended", notice, new Date(Date.now() + 1000).toISOString()), "queued");
  await before.when(2);
  assert.ok(before.got.every((request) => signs(secret, request)));
  assert.equal(refused.got.length, 0);
});

test("a first webhook whose save failed after its setting was written is not set, on any server", async (t) => {
  const { store, server } = await shared(t);
  const hook = await receiver(t);
  const one = await server({ rescanMs: 10 });
  const two = await server({ rescanMs: 10 });
  failsAfterPut(t, store);
  await assert.rejects(one.save({ url: hook.url }), /the store is down/);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual([one.view().configured, two.view().configured], [false, false]);
});

test("a webhook a 410 turned off stays off when turning it on again failed after its setting was written", async (t) => {
  const { store, server } = await shared(t);
  const gone = createServer((_req, res) => res.writeHead(410).end());
  await new Promise((resolve) => gone.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => (gone.close(resolve), gone.closeAllConnections())));
  const url = `http://127.0.0.1:${gone.address().port}/hook`;
  const one = await server({ rescanMs: 10 });
  await one.save({ url });
  await one.emit("run.ended", notice, ended());
  await until(() => one.view().disabled !== null);
  failsAfterPut(t, store);
  await assert.rejects(one.save({ url }), /the store is down/);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.notEqual(one.view().disabled, null);
});

test("a message's claim runs from when it is taken, not from before a wait for a change being made", async (t) => {
  const { store, server } = await shared(t);
  const hook = await receiver(t);
  const one = await server();
  await one.save({ url: hook.url });
  let change = 300;
  const get = store.settings.get.bind(store.settings);
  t.mock.method(store.settings, "get", async (...args) => {
    const wait = change;
    change = 0;
    await new Promise((resolve) => setTimeout(resolve, wait));
    return get(...args);
  });
  const claim = t.mock.method(store.channels, "claim");
  const sentAt = Date.now();
  await one.emit("run.ended", notice, ended());
  await hook.when(1);
  assert.ok(claim.mock.calls[0].arguments[1] - sentAt >= 290, "the claim's time is read after the wait");
});
