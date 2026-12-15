// Exercise the same startup, schema completion and DELETE paths that write a
// trigger's kept answers. Supply the schema result without a live upstream.
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import fs from "node:fs/promises";
import { ServerResponse } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { format } from "node:util";
import { ComposioTriggers } from "../dist/composio-triggers.js";
import { ApiError } from "../dist/errors.js";
import { openStore } from "../dist/store/index.js";
import { agent, call, scratch, serve, serverLog, withEnv } from "./support.mjs";

const now = Date.UTC(2026, 6, 1);
const seal = Buffer.alloc(32, 37);
const privateValue = "synthetic-form-value";
const mask = "[sealed]";
const id = "trg_form";
const input = { name: "form" };
const fingerprintKey = createHmac("sha256", seal).update("agentrun-serve idempotency fingerprint").digest();
const fingerprint = createHmac("sha256", fingerprintKey).update(JSON.stringify(input)).digest("hex");
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const fileBytes = (entries) => JSON.stringify({ version: 1, entries });

// The field name alone does not tell a reader that the value is private.
// Keep a key on each side of config so changing the spread order is observable.
function record(key, config, sealed, { trigger = id, prior = fingerprint } = {}) {
  const source = { kind: "composio", config, event: "form" };
  if (sealed !== undefined) source.sealed_config = sealed;
  const body = { id: trigger, source, name: "form" };
  const headers = { location: "/v2/triggers/" + trigger };
  const slot = key === "scoped" ? "org:example|/triggers\nfirst" : "/triggers\n" + key;
  return [slot, { at: now, answer: { status: 201, body, headers }, fingerprint: prior }];
}

const original = { region: "eu", hub_value: privateValue, enabled: false };
const partial = { region: "eu", hub_value: mask, enabled: false };
const gone = { region: mask, hub_value: mask, enabled: mask };
const all = ["region", "hub_value", "enabled"];
const marked = ["missing", "hub_value", "hub_value"];
const source = (fields) => ({ kind: "composio", server: "fake", event: "form", config: {}, sealed_config: fields });

async function fixture(t, entries, { fields = [], missing = false, unreadable = false } = {}) {
  t.mock.timers.enable({ apis: ["Date"], now });
  withEnv(t, { AGENTRUN_SEAL_KEY: seal.toString("base64") });
  const data = await scratch(t);
  const path = join(data, ".idempotency.json");
  const lines = [];
  const stderr = serverLog(t);
  const errors = t.mock.method(ApiError.prototype, "body");
  const warning = (error) => lines.push(error.message);
  process.on("warning", warning);
  t.after(() => process.off("warning", warning));
  t.mock.method(console, "warn", (...args) => lines.push(format(...args)));
  function clean(value) {
    const text = JSON.stringify(value);
    for (const secret of [privateValue, seal.toString("base64")]) {
      assert.ok(!text.includes(secret), "a private fixture value escaped");
    }
  }

  // The schema service can finish after the server has already started.
  // Deliver its result directly into the real compare-and-set and save callback.
  let applySchema;
  t.mock.method(ComposioTriggers.prototype, "sealMarked", async (rewrite) => {
    applySchema = rewrite;
  });
  t.mock.method(ComposioTriggers.prototype, "removed", async () => undefined);
  const options = { data, runner: false, log: (line) => lines.push(line) };
  if (!missing) {
    const first = await serve(t, options);
    assert.equal((await first.api("POST", "/agents", agent("forms"))).status, 201);
    await first.store.triggers.create({
      id, agentId: "forms", name: "form", enabled: false, source: source(fields),
      target: { kind: "start_run", agent_id: "forms" }, nextAt: null, catchupWindowS: 3600,
    });
    await first.stop();
  }
  await fs.writeFile(path, fileBytes(entries), { mode: 0o600 });

  // Count even byte-identical saves. A failed rename leaves the previous
  // file intact while the server must already replay from the masked map.
  const writes = [];
  const order = [];
  let fail = false;
  const rename = fs.rename;
  const publish = t.mock.method(fs, "rename", async (from, to) => {
    if (to === path) {
      assert.equal(from, path + ".partial");
      assert.equal((await fs.stat(from)).mode & 0o777, 0o600);
      writes.push(hash(await fs.readFile(from)));
      if (fail) throw Object.assign(new Error(privateValue), { code: "EIO" });
    }
    await rename(from, to);
    if (to === path) order.push("published");
  });
  syncBuiltinESMExports();
  t.after(() => {
    publish.mock.restore();
    syncBuiltinESMExports();
  });

  let server;
  async function start() {
    server = await serve(t, {
      ...options,
      openStore: async (config) => {
        const store = await openStore(config);
        if (unreadable) {
          const get = store.triggers.get.bind(store.triggers);
          t.mock.method(store.triggers, "get", async (key) => {
            if (key === id) throw new Error("fixture read failed");
            return get(key);
          });
        }
        return store;
      },
    });
  }
  await start();
  t.after(() => clean([lines, stderr.text(), errors.mock.calls.map((c) => c.this.message)]));

  async function schema(names, refuseSave = false) {
    const row = await server.store.triggers.get(id);
    fail = refuseSave;
    try {
      assert.equal(await applySchema(id, source(names), row.updatedAt, row.source), true);
    } finally {
      fail = false;
    }
  }

  async function disk(expected) {
    const bytes = await fs.readFile(path);
    assert.equal(hash(bytes), hash(fileBytes(expected)));
    assert.equal((await fs.stat(path)).mode & 0o777, 0o600);
  }

  async function request(method, key) {
    const reply = await call(new URL(server.baseUrl).port, {
      method, path: "/v2/triggers" + (method === "DELETE" ? "/" + id : ""),
      headers: {
        authorization: "Bearer " + server.token, "x-request-id": "trigger-replay",
        ...(key ? { "idempotency-key": key, "content-type": "application/json" } : {}),
      },
      body: key ? input : undefined,
    });
    clean([reply.headers, reply.text]);
    assert.equal(reply.headers["x-request-id"], "trigger-replay");
    assert.equal(reply.headers["cache-control"], "no-store");
    return reply;
  }

  async function replay(entry) {
    const reply = await request("POST", entry[0].split("\n")[1]);
    assert.equal(reply.status, 201);
    assert.equal(reply.headers.location, "/v2/triggers/" + id);
    assert.equal(reply.headers["idempotent-replayed"], "true");
    assert.equal(hash(reply.text), hash(JSON.stringify(entry[1].answer.body)));
  }

  async function remove() {
    const originalHead = ServerResponse.prototype.writeHead;
    const watch = t.mock.method(ServerResponse.prototype, "writeHead", function (...args) {
      if (this.req.method === "DELETE" && this.req.url === "/v2/triggers/" + id) order.push("answered");
      return originalHead.apply(this, args);
    });
    order.length = 0;
    const reply = await request("DELETE").finally(() => watch.mock.restore());
    assert.deepEqual(order, ["published", "answered"]);
    assert.equal(reply.status, 204);
    assert.equal(reply.text, "");
  }

  async function restart() {
    await server.stop();
    await start();
  }

  const counts = () => lines.filter((line) => line.includes("idempotency_records_scrubbed"))
    .map((line) => Number(/count=(\d+)/.exec(line)[1]));
  return { schema, disk, replay, remove, restart, writes, counts, lines };
}

test("a stored list masks every matching slot and counts each once across both startup passes", async (t) => {
  // A slot for a second trigger with the same config shape must stay put.
  const other = record("other", { hub_value: "public" }, undefined, { trigger: "trg_other" });
  other[0] = "org:other|/triggers\nother";
  const untouched = [
    other,
    record("bad", "not an object"),
    record("already", { hub_value: mask }, ["old"]),
    record("no-hit", { region: "west" }),
  ];
  const initial = [
    record("first", original, undefined, { prior: JSON.stringify(input) }),
    ...untouched,
    record("scoped", original),
  ];
  const expected = [record("first", partial, marked), ...untouched, record("scoped", partial, marked)];
  const f = await fixture(t, initial, { fields: ["missing", false, "hub_value", 7, "hub_value"] });
  await f.disk(expected);
  assert.deepEqual(f.counts(), [2]);
  await f.replay(expected[0]);
  await f.restart();
  await f.disk(expected);
  assert.deepEqual(f.counts(), [2]);
  assert.deepEqual(f.writes, [hash(fileBytes(expected))]);
  await f.replay(expected[0]);
});

for (const why of ["missing", "unreadable"]) {
  test(why + " trigger masks every own field in key order before the first replay", async (t) => {
    const same = [
      record("empty", {}),
      record("already", { region: mask, hub_value: mask }, ["old"]),
      record("bad", ["not", "config"]),
    ];
    const expected = [record("first", gone, all), ...same];
    const f = await fixture(t, [record("first", original), ...same], { [why]: true });
    await f.disk(expected);
    assert.deepEqual(f.counts(), [1]);
    await f.replay(expected[0]);
    assert.deepEqual(f.writes, [hash(fileBytes(expected))]);
  });
}

test("a late schema result saves only on a hit, preserving all the marked names", async (t) => {
  const initial = [record("first", original)];
  const expected = [record("first", partial, marked)];
  const f = await fixture(t, initial);
  await f.disk(initial);
  await f.schema(["missing"]);
  assert.deepEqual(f.writes, []);
  await f.schema(marked);
  await f.disk(expected);
  await f.replay(expected[0]);
  await f.schema(marked);
  assert.deepEqual(f.writes, [hash(fileBytes(expected))]);
});

test("a failed save leaves the replay masked, logs only the code and retries on the next save", async (t) => {
  const initial = [record("first", original), record("next", { location: "west" })];
  const one = record("first", partial, marked);
  const two = record("next", { location: mask }, ["location"]);
  const f = await fixture(t, initial);
  await f.schema(marked, true);
  await f.disk(initial);
  await f.replay(one);
  const failures = f.lines.filter((line) => line.includes("idempotency_not_saved"));
  assert.equal(failures.length, 1);
  assert.ok(/trigger=trg_form error=EIO level=error$/.test(failures[0]));
  await f.schema(["location"]);
  await f.disk([one, two]);
  assert.deepEqual(f.writes, [hash(fileBytes([one, initial[1]])), hash(fileBytes([one, two]))]);
  await f.replay(one);
  await f.replay(two);
});

test("a restart repairs a failed masked save from the stored trigger before serving", async (t) => {
  const initial = [record("first", original)];
  const expected = [record("first", partial, marked)];
  const f = await fixture(t, initial);
  await f.schema(marked, true);
  await f.disk(initial);
  await f.restart();
  await f.disk(expected);
  await f.replay(expected[0]);
  assert.deepEqual(f.counts(), [1]);
  assert.deepEqual(f.writes, [hash(fileBytes(expected)), hash(fileBytes(expected))]);
});

test("DELETE saves every field masked before it answers and a restart has no work", async (t) => {
  const initial = [record("first", original), record("second", { tag: 0 })];
  const expected = [record("first", gone, all), record("second", { tag: mask }, ["tag"])];
  const f = await fixture(t, initial);
  await f.disk(initial);
  await f.remove();
  await f.disk(expected);
  await f.replay(expected[0]);
  await f.replay(expected[1]);
  await f.restart();
  await f.disk(expected);
  assert.deepEqual(f.counts(), []);
  assert.deepEqual(f.writes, [hash(fileBytes(expected))]);
  await f.replay(expected[0]);
});
