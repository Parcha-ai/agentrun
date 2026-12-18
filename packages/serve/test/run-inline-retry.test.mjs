// Exercise a saved reply and a restart after the store insert but before
// saving the reply. The runner stays off. All handed values are synthetic.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { openRunLaunch, openStore } from "../dist/store/index.js";
import { unsealColumn } from "../dist/store/seal.js";
import { call, serve, withEnv } from "./support.mjs";

const sha = (text) => createHash("sha256").update(text).digest("hex");
const sealKey = Buffer.alloc(32, 24);
const marker = "synthetic-inline-value-";
const headers = { "x-fixture": marker + "original" };
const run = (n) => `018f7d21-5af1-72ad-8000-00000000000${n}`;
const external = { source: "fixture", kind: "expert", id: "answer", version: 7 };
const definition = { name: "Seven", instructions: "Answer.", tools: [] };
const body = {
  external, definition, input: { content: "Hello." }, run_id: run(1),
  max_cost_usd: 0.125, tool_quotas: [{ tools: ["web_search"], most: 2 }],
  mcp_auth: { fixture: { headers } },
};
// A new start would refuse this server name. A replay needs no new credentials.
const retry = { ...body, mcp_auth: { absent: { headers: { "x-fixture": marker + "retry" } } } };

function clean(value) {
  const text = JSON.stringify(value);
  assert.ok(!text.includes(marker) && !text.includes(sealKey.toString("base64")), "fixture value disclosed");
}

test("inline creates recover one launch per key and replay before checking handed values", async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: sealKey.toString("base64") });
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 6, 1) });
  // Fix UUIDv7 tails only. The timestamp and counter distinguish successive IDs.
  const random = crypto.getRandomValues.bind(crypto);
  t.mock.method(crypto, "getRandomValues", (bytes) => bytes instanceof Uint8Array && bytes.length === 16 ? bytes.fill(24) : random(bytes));
  const logs = [], writes = [];
  const start = (data) => serve(t, {
    ...(data ? { data } : {}), runner: false, log: (line) => logs.push(line),
    openStore: async (options) => {
      const db = await openStore(options);
      const insert = db.runs.createInline.bind(db.runs);
      t.mock.method(db.runs, "createInline", (args) => {
        writes.push(args.run.origin);
        return insert(args);
      });
      return db;
    },
  });
  let server = await start();
  const upload = await server.api("POST", "/files", { path: "sample.md", size_bytes: 5 });
  clean([upload.body, upload.headers.get("location")]);
  assert.equal(upload.status, 201);
  const ready = await call(new URL(server.baseUrl).port, {
    method: "PUT", path: upload.body.upload.url, body: "hello",
    headers: { authorization: "Bearer " + server.token, "content-type": "application/octet-stream" },
  });
  clean([ready.text, ready.headers.location]);
  assert.equal(ready.status, 200);
  const attached = { ...body, file_ids: [ready.json.file_id] };
  const reattached = { ...retry, file_ids: attached.file_ids };
  await server.store.mcp.put({ name: "fixture", url: "https://example.invalid/mcp", auth: "per_run", tools: [], sealed: null });

  async function post(key, data, status, digest, { replayed = false, read = false, path = "/runs" } = {}) {
    const reply = await call(new URL(server.baseUrl).port, {
      method: "POST", path: "/v2" + path, body: data,
      headers: {
        host: "127.0.0.1:7340", authorization: "Bearer " + server.token,
        "content-type": "application/json", "x-request-id": "inline-retry", "idempotency-key": key,
        ...(read ? { "agentrun-replay-only": "true" } : {}),
      },
    });
    clean([reply.text, reply.headers.location, reply.json?.warnings]);
    logs.forEach(clean);
    assert.equal(reply.status, status);
    assert.equal(reply.headers["idempotent-replayed"], replayed ? "true" : undefined);
    assert.equal(reply.headers.location, status === 202 ? `/v2/runs/${reply.json.run_id}` : undefined);
    assert.equal(sha(reply.text), digest, `${key} response bytes`);
    return reply.json;
  }

  async function checkSeal() {
    const { sealed, body: launch } = await server.store.runs.launch(run(1));
    clean(launch);
    const expected = { mcp: { fixture: { headers, origin: "https://example.invalid" } } };
    const bytes = unsealColumn(sealKey, { table: "run_launch", row: run(1), column: "sealed" }, sealed);
    assert.ok(bytes.equals(Buffer.from(JSON.stringify(expected))), "launch fields and order");
    assert.ok(openRunLaunch(sealKey, run(2), sealed) === undefined);
    return sealed;
  }

  const missing = "0fd770ab2a00564d4cb85f08197bd71573f36a7bdf6bc6f48518b0ee7e287e60";
  const started = "60f28eadc7deb50ead1e40b79e291301e5f3ee216390aabd056620b5195c1696";
  await post("one", attached, 404, missing, { read: true });
  await post("bad", { ...body, ceiling_usd: 0.1 }, 422, "222bc3d5489f58ae8a9bdffbb31b0e732b1919e94f2a9db09b6cd2afa86dce16");
  await post("bad", { ...body, tool_quotas: "invalid" }, 422, "08e27a5ac6ff14fabbb4436a259af6a597485732f5ad2c7aa5c2cd0de944e3fd");
  await post("bad", retry, 422, "ee68fc5dfd512ca82889e5b5c359e6bf156580fe4f9ba0c3835b9ba27ed0d5d6");
  assert.equal(writes.length, 0);
  const first = await post("one", attached, 202, started);
  assert.equal(first.run_id, run(1));
  assert.deepEqual(first.warnings.map((w) => w.reason), ["no_file_tool"]);
  assert.equal(first.cost.cap_usd, 0.125);
  const sealed = await checkSeal();
  await post("one", reattached, 202, started, { replayed: true });
  const named = `/agents/${first.agent_id}/runs`;
  await post("one", {}, 404, missing, { read: true, path: named });
  await server.stop();

  server = await start(server.data);
  await post("one", reattached, 202, started, { replayed: true });
  assert.equal((await post("one", {}, 202, "579a11b98fae290d21bb3ddf6a4ebbcc4381c93c226b6f19ee975ac931374d38", { replayed: true, read: true })).input, null);
  await server.stop();

  // Leave only the durable run origin, as after a crash before the reply was saved.
  await rm(join(server.data, ".idempotency.json"));
  server = await start(server.data);
  await post("one", { ...reattached, input: { content: "Changed." } }, 409, "1a1428426ad003206f2352b3b21361679b148799c66b523257212028c0a79e50");
  await post("one", reattached, 202, started, { replayed: true });
  assert.deepEqual(await checkSeal(), sealed);
  assert.equal(writes.length, 1);

  const changed = { ...body, run_id: run(2), definition: { ...definition, name: "Eight", instructions: "Explain." } };
  await post("two", changed, 409, "ddd2d9dcb1a35ff385b86877c89088eb4fc6712108fc0aca4575ad5a47ad71bc");
  assert.equal(writes.length, 1);
  const next = await post("two", { ...changed, external: { ...external, version: 8 } }, 202, "80e8e023dea3b8b04aeabbd191ecf39335c986e5c0e8f9f9d387a6563bee6088");
  const reused = await post("three", { ...body, run_id: run(3) }, 202, "44f3ab0b8ddb10859f599449477178f9d8233a39673bd099e8d2c3536f968c1a");
  assert.notEqual(next.revision, first.revision);
  assert.equal(reused.revision, first.revision);
  assert.equal(reused.agent_id, first.agent_id);
  assert.equal((await server.store.agents.revisions(first.agent_id)).length, 2);
  assert.equal(writes.length, 3);
  for (const [i, key] of ["one", "two", "three"].entries()) {
    const origin = writes[i];
    assert.equal(origin.key, "idk_" + sha("/runs\n" + key).slice(0, 32));
    assert.deepEqual(await server.store.runOfOrigin(origin.key), { runId: run(i + 1), fingerprint: origin.fingerprint });
    assert.ok(await server.store.runs.launch(run(i + 1)));
  }
  assert.deepEqual((await server.store.runs.list({})).map((row) => row.id).sort(), [run(1), run(2), run(3)]);
  await server.stop();
  assert.ok(logs.length > 0);
  logs.forEach(clean);
});
