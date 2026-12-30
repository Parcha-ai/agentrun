import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";
import { waitEndedWriter } from "../dist/browser-wait-ended.js";
import { storeCall } from "../dist/runner/run-child-host.js";
import { openStore } from "../dist/store/index.js";
import { sendCommand } from "../dist/runner/commands.js";
import { atTestEnd, client, dropSchema, freshSchema, PG_URL, postgresOnly, raw } from "./store-target.mjs";
import { agent, builtConsole, call, cookieOf, serve, withEnv } from "./support.mjs";

const oldText = '{"why": "Waiting ended", "at": "2026-11-25T01:00:00.000Z", "epoch": 1.0}';

async function screenWorld(t, options = {}) {
  const schema = PG_URL ? await freshSchema() : undefined;
  if (schema) {
    withEnv(t, { AGENTRUN_STORE_URL: PG_URL, AGENTRUN_STORE_SCHEMA: schema });
    atTestEnd(() => dropSchema(schema));
  }
  withEnv(t, { BROWSERBASE_API_KEY: "fake-test-key", BROWSERBASE_PROJECT_ID: "fake-project" });
  const { api, data, port, store } = await serve(t, { runner: false, accounts: true, openSetup: true, console: await builtConsole(t), ...options });
  const origin = `http://127.0.0.1:${port}`;
  const made = await call(port, { method: "POST", path: "/v2/setup", headers: { "content-type": "application/json", origin }, body: { password: randomBytes(18).toString("base64url") } });
  assert.equal(made.status, 201, made.text);
  const cookie = cookieOf(made);
  assert.equal((await api("POST", "/agents", agent("watch", { tools: ["browser"] }))).status, 201);
  const db = await raw(schema ? `pg:${schema}` : join(data, "store.sqlite"));
  t.after(() => db.close());
  const start = async () => {
    const response = await api("POST", "/agents/watch/runs", { input: { content: "Look." } });
    assert.equal(response.status, 202, JSON.stringify(response.body));
    const id = response.body.run_id;
    const claim = await store.claim(id, "test-runner");
    assert.ok(claim);
    return { id, claim, key: `browser_wait_ended:${id}` };
  };
  const computer = (id) => call(port, { path: `/v2/runs/${id}/computer`, headers: { cookie } });
  const text = async (key) => (await db.get("SELECT value FROM settings WHERE key = ?", key))?.value;
  const seed = (key) => db.run("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)", key, oldText, 1);
  return { api, schema, store, db, start, computer, text, seed };
}

test("Screen base eligibility by stored run state", { timeout: 25_000 }, async (t) => {
  const w = await screenWorld(t);
  for (const [name, patch, status, keep] of [
    ["completed", { state: "ended", outcome: "completed" }, "completed", false],
    ["failed", { state: "failed" }, "failed", false],
    ["plain stopped", { state: "stopped", outcome: "stopped" }, "input_required", true],
    ["durable cancel", { state: "stopped", outcome: "cancelled" }, "cancelled", false],
    ["finishing-only cancel", undefined, "cancelled", false],
    ["parked", { state: "parked" }, "queued", true],
  ]) {
    const { id, claim, key } = await w.start();
    if (patch) {
      await w.store.runs.update(claim, patch);
      await w.store.release(claim, {});
    } else {
      await sendCommand(w.store, id, { kind: "cancel", body: {} });
    }
    await w.seed(key);
    assert.equal(await w.text(key), oldText);
    const view = await w.api("GET", `/runs/${id}`);
    const screen = await w.computer(id);
    assert.equal(screen.status, 200);
    assert.equal(view.body.status, status, name);
    assert.deepEqual(screen.json.ended, keep ? { at: "2026-11-25T01:00:00.000Z", why: "Waiting ended" } : undefined, name);
    assert.equal(await w.text(key), keep ? oldText : undefined, name);
  }
});


for (const claimed of [false, true]) {
  test(claimed ? "a terminal Screen request leaves the reopened claim's wait intact" : "a same-epoch reopen defeats terminal Screen cleanup", { timeout: 25_000 }, async (t) => {
    const { w, entered, resume, terminalScreen } = await gatedScreen(t);
    const { id, claim, key } = await w.start();
    await w.store.runs.update(claim, { state: "ended", outcome: "completed" });
    await w.store.release(claim, {});
    const ended = await w.store.runs.get(id);
    await w.seed(key);
    const reading = terminalScreen(id);
    let expected = oldText;
    try {
      await Promise.race([entered.promise, reading.then((reply) => assert.fail(`Screen returned ${reply.status} before the gate`))]);
      await w.store.runs.reopen(id, { kind: "steer", body: { text: "Go on." } });
      assert.equal((await w.store.runs.get(id)).epoch, ended.epoch);
      if (claimed) {
        const next = await w.store.claim(id, "next-runner");
        assert.ok(next.epoch > ended.epoch);
        expected = JSON.stringify({ at: "2026-11-25T02:00:00.000Z", why: "The next wait ended", epoch: next.epoch });
        await w.db.run("UPDATE settings SET value = ? WHERE key = ?", expected, key);
      }
    } finally {
      resume.resolve();
    }
    const stale = await reading;
    assert.equal(stale.status, 200);
    assert.equal(stale.json.ended, undefined, "the old response still projects its terminal snapshot");
    assert.equal(await w.text(key), expected, "Screen must keep the current wait's exact bytes");
    const { at, why } = JSON.parse(expected);
    assert.deepEqual((await w.computer(id)).json.ended, { at, why });
  });
}


async function gatedScreen(t) {
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  t.after(resume.resolve);
  let pause;
  const w = await screenWorld(t, {
    openStore: async (options) => {
      const store = await openStore(options);
      const of = store.liveViewers.of.bind(store.liveViewers);
      store.liveViewers.of = async (id) => {
        if (pause === id) {
          pause = undefined;
          entered.resolve();
          await resume.promise;
        }
        return of(id);
      };
      return store;
    },
  });
  return { w, entered, resume, terminalScreen: (id) => (pause = id, w.computer(id)) };
}

test("terminal Screen cleanup waits for a non-key reopen update", { ...postgresOnly("row locks"), timeout: 20_000 }, async (t) => {
  const { w, entered, resume, terminalScreen } = await gatedScreen(t);
  const { id, claim, key } = await w.start();
  await w.store.runs.update(claim, { state: "ended", outcome: "completed" });
  await w.store.release(claim, {});
  await w.seed(key);
  const reopening = await client(w.schema);
  const observer = await client(w.schema);
  t.after(() => Promise.all([observer.end(), reopening.end()]));
  const reading = terminalScreen(id);
  try {
    await entered.promise;
    await reopening.query("BEGIN");
    await reopening.query("UPDATE runs SET state = 'running', outcome = NULL, ended_at = NULL WHERE id = $1", [id]);
    const { rows: [{ pid }] } = await reopening.query("SELECT pg_backend_pid() AS pid");
    resume.resolve();
    const sawLock = async (signal) => {
      while (!signal.aborted) {
        const { rows } = await observer.query("SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) AND query LIKE '%FROM runs WHERE id =%'", [pid]);
        if (rows.length) return true;
      }
      throw signal.reason;
    };
    assert.equal(await Promise.race([sawLock(AbortSignal.timeout(5_000)), reading.then(() => false)]), true, "cleanup must wait on the run row");
  } finally {
    await reopening.query("COMMIT");
    resume.resolve();
  }
  assert.equal((await reading).json.ended, undefined);
  assert.equal(await w.text(key), oldText);
});

test("the old child calls cannot write an ended wait, and a reclaimed mark is refused", { timeout: 20_000 }, async (t) => {
  const w = await screenWorld(t);
  const { id, claim, key } = await w.start();
  const bound = { claim, agentId: "watch" };
  const ended = { at: "2026-11-25T01:00:00.000Z", why: "Waiting ended" };
  for (const method of ["settings.put", "settings.remove"]) {
    await assert.rejects(storeCall(w.store, method, [key, { ...ended, epoch: claim.epoch }], bound, () => {}), /must use its browser wait binding/);
  }
  const old = waitEndedWriter(w.store.settings, claim);
  await w.store.release(claim, {});
  const next = await w.store.claim(id, "next-runner");
  assert.ok(next.epoch > claim.epoch);
  await old.mark(ended);
  assert.equal(await w.text(key), undefined, "a reclaimed mark cannot write into absence");
});

test("an uncertain mark keeps its receipt and an older binding cannot clear identical replacement bytes", { timeout: 20_000 }, async (t) => {
  const w = await screenWorld(t);
  const { claim, key } = await w.start();
  const ended = { at: "2026-11-25T01:00:00.000Z", why: "Waiting ended" };
  const settings = w.store.settings;
  const uncertain = waitEndedWriter({
    ...settings,
    async moveBrowserWait(id, event) {
      const wrote = await settings.moveBrowserWait(id, event);
      if (event.kind === "mark") throw new Error("acknowledgement lost");
      return wrote;
    },
  }, claim);
  await assert.rejects(uncertain.mark(ended), /acknowledgement lost/);
  const text = await w.text(key);
  assert.deepEqual(JSON.parse(text), { ...ended, epoch: claim.epoch });
  await uncertain.clear();
  assert.equal(await w.text(key), undefined);
  await assert.rejects(uncertain.mark(ended), /acknowledgement lost/);
  await w.db.run("UPDATE settings SET value = ? WHERE key = ?", oldText, key);
  await uncertain.clear();
  assert.equal(await w.text(key), oldText, "an uncertain write cannot select a replacement during clear");
  const replacement = waitEndedWriter(settings, claim);
  await replacement.mark(ended);
  assert.equal(await w.text(key), text);
  await uncertain.clear();
  assert.equal(await w.text(key), text);
  await replacement.clear();
  assert.equal(await w.text(key), undefined);
});

test("terminal Screen cleanup only deletes the row it observed", { timeout: 20_000 }, async (t) => {
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  t.after(resume.resolve);
  const w = await screenWorld(t, {
    openStore: async (options) => {
      const store = await openStore(options);
      const move = store.settings.moveBrowserWait;
      store.settings.moveBrowserWait = async (id, event) => {
        if (event.kind === "screen") {
          entered.resolve();
          await resume.promise;
        }
        return move(id, event);
      };
      return store;
    },
  });
  const { id, claim, key } = await w.start();
  await w.store.runs.update(claim, { state: "ended", outcome: "completed" });
  await w.store.release(claim, {});
  await w.seed(key);
  const reading = w.computer(id);
  const replacement = oldText.replace("Waiting ended", "A replacement");
  try {
    await Promise.race([entered.promise, reading.then((reply) => assert.fail(`Screen returned ${reply.status} before the compare`))]);
    await w.db.run("UPDATE settings SET value = ? WHERE key = ?", replacement, key);
  } finally {
    resume.resolve();
  }
  assert.equal((await reading).json.ended, undefined);
  assert.equal(await w.text(key), replacement);
});
