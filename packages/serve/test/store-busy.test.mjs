// The agent store held by another connection never stalls the server: every read and write of it waits with an
// async backoff, so the event loop goes on answering.
import assert from "node:assert/strict";
import { request } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test as nodeTest } from "node:test";
import { sqliteAdapterTests } from "./store-target.mjs";

// Postgres's busy wait (lock_timeout, StoreBusy): store-postgres.test.mjs.
const test = sqliteAdapterTests(nodeTest, "the store file held by another connection");
import { raw } from "./store-target.mjs";
import { agent, answerFlow, flowAgent, follow, serve, startRun } from "./support.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** `method path` on a connection of its own, with how long its answer took. */
function timed(port, token, method, path, body) {
  const from = Date.now();
  return new Promise((resolve, reject) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const headers = { authorization: `Bearer ${token}`, ...(text === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(text) }) };
    const req = request({ host: "127.0.0.1", port, method, path: `/v2${path}`, agent: false, headers }, (res) => {
      let out = "";
      res.setEncoding("utf8").on("data", (chunk) => (out += chunk)).on("end", () => resolve({ status: res.statusCode, body: out ? JSON.parse(out) : null, took: Date.now() - from }));
    });
    req.once("error", reject).end(text);
  });
}

/** GET /capabilities one after another until `until` settles: the slowest answer. */
async function slowestWhile(port, token, until) {
  let done = false;
  until.finally(() => (done = true)).catch(() => {});
  let slowest = 0;
  for (let i = 0; !done || i === 0; i++) slowest = Math.max(slowest, (await timed(port, token, "GET", "/capabilities")).took);
  return slowest;
}

/** Another connection holding store.sqlite (`IMMEDIATE`: no other writer; `EXCLUSIVE`: no reader either; `READ`: a
 *  reader's shared lock, which a writer's commit waits for). */
async function hold(t, data, mode = "IMMEDIATE") {
  // Through raw(): the hold waits its turn for the lock on a worker, never on this thread, which the server commits from.
  const store = await raw(join(data, "store.sqlite"), { timeout: 15_000 });
  let released;
  const release = () => (released ??= (async () => {
    try {
      await store.exec("ROLLBACK").catch(() => {});
    } finally {
      await store.close();
    }
  })());
  t.after(release);
  await store.exec(`BEGIN ${mode === "READ" ? "" : mode}`);
  if (mode === "READ") await store.get("SELECT count(*) FROM agents");
  return release;
}

test("a read while the agent store is held exclusively waits, then answers once it is free", async (t) => {
  const { api, data, port, token } = await serve(t);
  assert.equal((await api("POST", "/agents", agent("read"))).status, 201);
  const release = await hold(t, data, "EXCLUSIVE");
  const read = timed(port, token, "GET", "/agents/read");
  const slowest = await slowestWhile(port, token, sleep(500));
  await release();
  const answer = await read;
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.ok(slowest < 200, `GET /capabilities took ${slowest} ms while the read waited`);
});

test("a follow-up to a stopped run, sent while another connection holds the agent store, is refused home_busy and not kept; sent again once the store is free, it runs once", { timeout: 120_000 }, async (t) => {
  const { api, data, store } = await serve(t);
  const { run_id } = await startRun(api, "slow", "Take your time.");
  await follow(api, run_id, ["working"], { done: (_, page) => page.state === "working" });
  assert.equal((await api("POST", `/runs/${run_id}/stop`)).body.stopped, true);
  await follow(api, run_id, ["input_required"]);
  const messages = async () => (await store.commands(run_id, 0)).filter((command) => command.kind === "steer").length;
  const send = () => api("POST", `/runs/${run_id}/messages`, { content: "Go on." });
  // No reader gets through: the message waits about 2 s for the store, then is refused.
  const release = await hold(t, data, "EXCLUSIVE");
  const refused = await send();
  await release();
  assert.deepEqual([refused.status, refused.body.error?.code, refused.body.error?.retryable], [409, "home_busy", true], JSON.stringify(refused.body));
  // A refusal for a message the run took anyway would invite a retry that sends it twice.
  assert.equal(await messages(), 0);
  const { status, state } = (await api("GET", `/runs/${run_id}`)).body;
  assert.deepEqual([status, state], ["input_required", "idle"]);
  const sent = await send();
  assert.deepEqual([sent.status, sent.body.mode], [202, "follow_up"], JSON.stringify(sent.body));
  const { rows } = await follow(api, run_id, ["completed"]);
  assert.deepEqual(rows.filter((row) => row.kind === "user_message").map((row) => row.summary), ["You: Take your time.", "You: Go on."]);
  assert.equal(await messages(), 1);
});

test("a run's start is answered 202 even when the agent store turns busy right after the run is written; taken or refused, never both", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t);
  assert.equal((await api("POST", "/agents", agent("starter"))).status, 201);
  // In this process the agent store reads and writes through node:sqlite. From the moment the run's row is written, the
  // store's read of one run (readRun) finds it busy for 3 s, longer than a request waits (about 2 s), as a store another
  // connection took right then would be. Everything before that goes through, the run's own writes among it.
  const prepare = DatabaseSync.prototype.prepare;
  let busyUntil = 0;
  DatabaseSync.prototype.prepare = function (sql, ...rest) {
    if (/^INSERT INTO runs /.test(sql)) busyUntil = Date.now() + 3_000;
    if (Date.now() < busyUntil && /FROM runs r JOIN agents a /.test(sql) && /WHERE r\.id = :id/.test(sql)) throw Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
    return prepare.call(this, sql, ...rest);
  };
  t.after(() => (DatabaseSync.prototype.prepare = prepare));
  const started = await api("POST", "/agents/starter/runs", { input: { content: "What is six times seven?" } });
  while (Date.now() < busyUntil) await sleep(100);
  DatabaseSync.prototype.prepare = prepare;
  // Taken or refused, never both: a refusal for a run that started anyway invites a retry that starts a second one.
  const runs = (await api("GET", "/agents/starter/runs")).body.runs;
  assert.equal(runs.length === 1, started.status === 202, `answered ${started.status} ${started.body.error?.code ?? ""}, and ${runs.length} run(s) started: taken or refused, never both`);
  assert.equal(started.status, 202, JSON.stringify(started.body));
  assert.equal(runs.length, 1, "one run");
  await follow(api, started.body.run_id, ["completed"]);
});
