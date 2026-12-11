import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { openStore } from "../dist/store/index.js";
import { sendCommand } from "../dist/runner/commands.js";
import { atTestEnd, dropSchema, freshSchema, PG_URL, raw } from "./store-target.mjs";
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
  const made = await call(port, { method: "POST", path: "/v2/setup", headers: { "content-type": "application/json", origin }, body: { password: "test-owner-password" } });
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
  return { api, store, db, start, computer, text, seed };
}

test("Screen base eligibility by stored run state", { timeout: 25_000 }, async (t) => {
  const w = await screenWorld(t);
  for (const [name, patch, status, keep] of [
    ["completed", { state: "ended", outcome: "completed" }, "completed", false],
    ["failed", { state: "failed" }, "failed", false],
    ["plain stopped", { state: "stopped", outcome: "stopped" }, "queued", true],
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
    const { id, claim, key } = await w.start();
    await w.store.runs.update(claim, { state: "ended", outcome: "completed" });
    await w.store.release(claim, {});
    const ended = await w.store.runs.get(id);
    await w.seed(key);
    pause = id;
    const reading = w.computer(id);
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
