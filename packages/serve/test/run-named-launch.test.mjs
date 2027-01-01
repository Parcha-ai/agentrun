// Exercise named launch over HTTP, including recovery from the stored origin
// without a saved reply. No runner or model is needed. All handed values are synthetic.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { launchBody } from "../dist/run-launch.js";
import { openRunLaunch, openStore } from "../dist/store/index.js";
import { unsealColumn } from "../dist/store/seal.js";
import { agent, call, serve, withEnv } from "./support.mjs";

const hash = (text) => createHash("sha256").update(text).digest("hex");
const sealKey = Buffer.alloc(32, 39);
const marker = "synthetic-named-value-";
const headers = { "x-fixture": marker + "first" };
const runId = "018f7d21-5af1-72ad-8000-000000000010";
const path = "/agents/calc/runs";

function clean(value) {
  const text = JSON.stringify(value);
  assert.ok(!text.includes(marker) && !text.includes(sealKey.toString("base64")), "fixture value disclosed");
}

function fixture(t, day) {
  withEnv(t, { AGENTRUN_SEAL_KEY: sealKey.toString("base64") });
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 6, day) });
  // Fix only UUIDv7 tails. The clock and counter still distinguish the IDs.
  const random = crypto.getRandomValues.bind(crypto);
  t.mock.method(crypto, "getRandomValues", (bytes) => bytes instanceof Uint8Array && bytes.length === 16 ? bytes.fill(39) : random(bytes));
  const logs = [], writes = [];
  async function start({ data, learning = "on" } = {}) {
    const server = await serve(t, {
      ...(data ? { data } : {}), learning, runner: false, log: (line) => logs.push(line),
      openStore: async (options) => {
        const db = await openStore(options);
        const create = db.runs.create.bind(db.runs);
        t.mock.method(db.runs, "create", (row, launch) => {
          writes.push(row.origin);
          return create(row, launch);
        });
        return db;
      },
    });
    if (!data) assert.equal((await server.api("POST", "/agents", agent("calc"))).status, 201);
    return server;
  }

  async function post(server, body, status, digest, { key, replayed = false, at = path } = {}) {
    const reply = await call(new URL(server.baseUrl).port, {
      method: "POST", path: "/v2" + at, body,
      headers: {
        host: "127.0.0.1:7340", authorization: "Bearer " + server.token,
        "content-type": "application/json", "x-request-id": "named-launch", "idempotency-key": key,
      },
    });
    clean([reply.text, reply.headers, reply.json?.warnings]);
    logs.forEach(clean);
    assert.equal(reply.status, status);
    assert.equal(reply.headers["idempotent-replayed"], replayed ? "true" : undefined);
    assert.equal(reply.headers.location, status < 300 ? "/v2/runs/" + reply.json.run_id : undefined);
    assert.equal(hash(reply.text), digest);
    return reply.json;
  }

  t.after(() => {
    assert.ok(logs.length > 0);
    logs.forEach(clean);
  });
  return { start, post, writes };
}

test("named refusal order starts with the agent, then learning, then the firing's key and fixed fields", async (t) => {
  const { start, post, writes } = fixture(t, 2);
  const key = "refused";
  const learning = { learning: {}, trigger_firing: {}, input: { content: "Hello." } };
  const model_key = marker + "model";
  const off = await start({ learning: "off" });
  await post(off, "{", 404, "2361a38314e4163eef0abf524aa9b36ec7647ccd9240c78fca161749c6bab6fd", { at: "/agents/missing/runs", key });
  const disabled = await post(off, learning, 400, "2badb402202bd8258e64dd3c9e277e9311bfad84389ded297572c750c92ddb79", { key });
  assert.equal(disabled.error.code, "learning_off");
  await off.stop();

  const server = await start();
  const noCap = await post(server, { ...learning, model_key }, 400, "f296f0317d51bd8c499e893021df5f4d60266dbb3f4450b6f0435c90f68f601d", { key });
  assert.equal(noCap.error.code, "learning_needs_cap");
  await post(server, { ...learning, max_cost_usd: 0.125 }, 400, "f296f0317d51bd8c499e893021df5f4d60266dbb3f4450b6f0435c90f68f601d", { key });
  const capped = { ...learning, model_key, max_cost_usd: 0.125 };
  const fixed = { ...capped, pane: "codex", run_id: runId, hold_minutes: 1, hold: true, revision: 1 };
  const keyed = await post(server, fixed, 422, "d7fe7af4b9823342ab203f562837e47a7d4be9384390b9a3c64a236fd8e9c03c", { key });
  assert.deepEqual(keyed.error.fields.map((issue) => issue.field), ["trigger_firing"]);
  const fields = await post(server, fixed, 422, "cb82b2ab897c590e67540bab93e92bc0838a8b9d638e88150608bcad1c605184");
  assert.deepEqual(fields.error.fields.map((issue) => issue.field), ["revision", "hold", "hold_minutes", "run_id", "pane"]);
  const refused = await post(server, capped, 422, "3a42f48046866995125225349d7fa9199116fedbc7a0d13669ab58acccd5595e");
  assert.deepEqual(refused.error.fields.map((issue) => issue.field), ["learning"]);
  assert.equal(writes.length, 0);
  assert.deepEqual(await server.store.runs.list({}), []);
  for (const instance of [off, server]) {
    assert.equal(existsSync(join(instance.data, ".idempotency.json")), false);
  }
});

test("named replay recovers the original launch before reading newly handed values", async (t) => {
  const { start, post, writes } = fixture(t, 3);
  let server = await start();
  await server.store.mcp.put({ name: "fixture", url: "https://example.invalid/mcp", auth: "per_run", tools: [], sealed: null });
  const upload = await server.api("POST", "/files", { path: "sample.md", size_bytes: 5 });
  assert.equal(upload.status, 201);
  const ready = await call(new URL(server.baseUrl).port, {
    method: "PUT", path: upload.body.upload.url, body: "hello",
    headers: { authorization: "Bearer " + server.token, "content-type": "application/octet-stream" },
  });
  assert.equal(ready.status, 200);
  const key = "first";
  const body = {
    input: { content: "Answer." }, run_id: runId, file_ids: [ready.json.file_id],
    max_cost_usd: 0.125, mcp_auth: { fixture: { headers } },
  };
  // The retry names a missing MCP server. A fresh launch would refuse it.
  const retry = { ...body, mcp_auth: { absent: { headers: { "x-fixture": marker + "retry" } } } };
  const started = "028575dd26907d082e426bb7975c32c362eae840b68eee6f2c3440d36776c090";
  const answer = await post(server, body, 202, started, { key });
  assert.equal(answer.run_id, runId);
  assert.deepEqual(answer.input, body.input);
  assert.deepEqual(answer.warnings.map((warning) => warning.reason), ["no_file_tool"]);
  assert.equal(answer.cost.cap_usd, 0.125);
  const origin = "idk_" + hash(path + "\n" + key).slice(0, 32);
  assert.equal(writes[0].key, origin);
  const launch = await server.store.runs.launch(runId);
  clean(launch.body);
  const bytes = unsealColumn(sealKey, { table: "run_launch", row: runId, column: "sealed" }, launch.sealed);
  const expected = { mcp: { fixture: { headers, origin: "https://example.invalid" } } };
  assert.ok(bytes.equals(Buffer.from(JSON.stringify(expected))), "launch fields and order");
  assert.ok(openRunLaunch(sealKey, "another-run", launch.sealed) === undefined);
  await post(server, retry, 202, started, { key, replayed: true });
  await server.stop();

  // Lose just the saved answer. Only the origin in the run's own insert survives.
  await rm(join(server.data, ".idempotency.json"));
  server = await start({ data: server.data });
  await post(server, { ...retry, input: { content: "Changed." } }, 409, "a32989ebc76f687928121099d5284d9629a542788a9df8bb7a580b6b23961fd9", { key });
  await post(server, retry, 202, started, { key, replayed: true });
  assert.deepEqual(await server.store.runOfOrigin(origin), { runId, fingerprint: writes[0].fingerprint });
  assert.deepEqual((await server.store.runs.launch(runId)).sealed, launch.sealed);
  assert.deepEqual((await server.store.runs.list({})).map(({ id }) => id), [runId]);
  assert.equal(writes.length, 1);
});

test("named launch never echoes input containing a handed value", async (t) => {
  const { start, post } = fixture(t, 4);
  const server = await start();
  await server.store.mcp.put({ name: "fixture", url: "https://example.invalid/mcp", auth: "per_run", tools: [], sealed: null });
  const body = { input: { content: "Private " + headers["x-fixture"] }, run_id: runId, mcp_auth: { fixture: { headers } } };
  const answer = await post(server, body, 202, "09691d832b9d6e29ba6ac40c91f34a256eec121bbfc611c6e7a2e179d9032bc9");
  assert.equal(answer.input, null);
  clean((await server.store.runs.launch(runId)).body);
});

test("named start joins an existing pane without inserting the caller's input", async (t) => {
  const { start, post, writes } = fixture(t, 5);
  withEnv(t, { AGENTRUN_EXPERIMENTAL_CODEX_TUI: "1" });
  const server = await start();
  const revisionId = (await server.store.agents.get("calc")).currentRevision;
  await server.store.runs.create({ id: runId, agentId: "calc", revisionId, pane: true }, { body: launchBody({ input: {}, title: "Codex session", place: { mode: "runner" }, pane: "codex" }) });
  const answer = await post(server, { input: { content: "A different input." }, pane: "codex", max_cost_usd: 0.125 }, 200, "448bc27ad728ae1bc05010cdf1b3a95a147e0e696e716a95f0ca0f984d307ad7");
  assert.equal(answer.existing, true);
  assert.equal(answer.pane, "codex");
  assert.equal(answer.title, "Codex session");
  assert.deepEqual(answer.input, {}, "the live pane keeps its own input");
  assert.equal(answer.run_id, runId);
  // The test seeded the pane on a separate handle. The server inserts nothing.
  assert.equal(writes.length, 0);
  assert.deepEqual((await server.store.runs.list({})).map(({ id }) => id), [runId]);
});
