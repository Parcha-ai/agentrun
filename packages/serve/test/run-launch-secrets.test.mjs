// No runner or model requests. Change the saved gateway while a request is inside
// each of the two reads preceding a seal. All keys and headers here are synthetic.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { openRunLaunch, openStore } from "../dist/store/index.js";
import { unsealColumn } from "../dist/store/seal.js";
import { call, serve, withEnv } from "./support.mjs";

const sealKey = Buffer.alloc(32, 23);
const fake = (name) => "not-a-secret-fixture-" + name;
const first = fake("one"), second = fake("two"), bad = fake("invalid value");
const keys = { PARALLEL_API_KEY: fake("tool") };
const headers = { "x-fixture": fake("mcp") };
const run = "018f7d21-5af1-72ad-8000-000000000001";
const path = "/agents/unit/runs";
const messages = `/runs/${run}/messages`;
const origin = (port) => `http://127.0.0.1:${port}`;
const body = {
  input: { content: "Hello." }, run_id: run, revision: "rev-unit",
  mcp_auth: { fixture: { headers } }, model_key: first, keys,
};

function clean(value) {
  const text = JSON.stringify(value);
  assert.ok(!text.includes(fake("")) && !text.includes(sealKey.toString("base64")), "fixture value disclosed");
}

test("a start and a message each seal for the gateway in force after their awaited reads", async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: sealKey.toString("base64") }, [
    "AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST",
    "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "AGENTRUN_SERVE_GRADE_MODEL", "ANTHROPIC_API_KEY",
    "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "PARALLEL_API_KEY",
  ]);
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 6, 1) });
  let db;
  const logs = [];
  const server = await serve(t, {
    runner: false, faux: undefined, log: (line) => logs.push(line),
    openStore: async (options) => (db = await openStore(options)),
  });
  t.after(() => logs.forEach(clean));
  const { api, store } = server;
  const creates = t.mock.method(db.runs, "create");
  async function gateway(port) {
    const saved = await api("PUT", "/settings/model-gateway", {
      base_url: origin(port) + "/v1", api_key: null, models: { default: "gpt-6.1-sol" },
    });
    clean(saved.body);
    assert.equal(saved.status, 200);
    assert.equal(saved.body.base_url, origin(port) + "/v1");
  }
  async function post(route, data, status, digest, key, replay = false) {
    const reply = await call(new URL(server.baseUrl).port, {
      method: "POST", path: "/v2" + route, body: data,
      headers: {
        host: "127.0.0.1:7340", authorization: "Bearer " + server.token,
        "content-type": "application/json", "x-request-id": "custody-1", ...(key && { "idempotency-key": key }),
      },
    });
    clean(reply.text);
    if (reply.json?.error) clean(reply.json.error);
    logs.forEach(clean);
    assert.equal(reply.status, status);
    assert.equal(reply.headers["idempotent-replayed"], replay ? "true" : undefined);
    if (digest) assert.equal(createHash("sha256").update(reply.text).digest("hex"), digest);
    else {
      const [command] = await store.commands(run, 0);
      const message_id = command.body.message_id;
      assert.ok(message_id);
      assert.equal(reply.text, JSON.stringify({ run_id: run, message_id, mode: "steer", status: "queued", state: "working", poll_after_ms: 1000 }));
    }
  }
  async function checkSeal(expected) {
    const { sealed, body } = await store.runs.launch(run);
    clean(body);
    const decoded = openRunLaunch(sealKey, run, sealed);
    assert.ok(decoded?.model?.key === expected.model.key, "model.key");
    assert.ok(decoded.model.origin === expected.model.origin, "model.origin");
    assert.ok(decoded.model.fromMessage === expected.model.fromMessage, "model.fromMessage");
    assert.ok(openRunLaunch(sealKey, "another-run", sealed) === undefined);
    const bytes = unsealColumn(sealKey, { table: "run_launch", row: run, column: "sealed" }, sealed);
    assert.ok(bytes.equals(Buffer.from(JSON.stringify(expected))), "launch fields and order");
    return sealed;
  }

  await gateway(41231);
  await store.agents.create({ id: "unit", name: "unit" }, {
    id: "rev-unit", kind: "agentic", body: { instructions: "Answer.", tools: ["web_search"] },
  });
  await store.mcp.put({ name: "fixture", url: "https://example.invalid/mcp", auth: "per_run", tools: [], sealed: null });
  const invalid = "86152c64afe754dd2e64a2703bf0425fc7e836f5ce2a4ecd6e903a96c561bdb9";
  await post(path, { ...body, model_key: bad }, 422, invalid);
  await post(path, { ...body, mcp_auth: { absent: { headers: { "X-Key": first } } } }, 422,
    "47e65c376aecf8dd536ad17052e3bfeb846ef7aae32d5ef2f6309144d7f97b54");
  assert.equal(creates.mock.callCount(), 0);

  // The agent read precedes handed(). The explicit pin reads its revisions
  // again after handed() and startSeal(), before the deferred seal executes.
  const revisions = db.agents.revisions.bind(db.agents);
  const reads = t.mock.method(db.agents, "revisions");
  reads.mock.mockImplementationOnce(async (...args) => {
    await gateway(41232);
    return revisions(...args);
  }, 1);
  const started = "cdb755b4da5e5f0af2ce3a392cc853f1d503037a108d9dac6b5b84c1d47a88d3";
  await post(path, body, 202, started, "start");
  const mcp = { fixture: { headers, origin: "https://example.invalid" } };
  const original = { mcp, model: { key: first, origin: origin(41232) }, keys };
  const before = await checkSeal(original);
  await post(path, { ...body, model_key: bad }, 202, started, "start", true);
  assert.equal(creates.mock.callCount(), 1);
  assert.deepEqual(await checkSeal(original), before);

  // Inside messageSeal, a message with tool keys reads the revision after
  // checking the model and before reading the gateway origin for the new key.
  const revision = db.agents.revision.bind(db.agents);
  t.mock.method(db.agents, "revision", async (...args) => {
    await gateway(41233);
    return revision(...args);
  }, { times: 1 });
  await post(messages, { content: "Change", model_key: second, keys }, 202, null, "msg");
  const model = { key: second, origin: origin(41233), fromMessage: true };
  const updated = { mcp, model, keys, retired: [first] };
  const after = await checkSeal(updated);
  await post(messages, { content: "Change", model_key: bad }, 202, null, "msg", true);
  await post(messages, { content: "More", model_key: bad }, 422, invalid);
  await post(messages, { content: "More", model_key: second, keys: { OPENAI_API_KEY: keys.PARALLEL_API_KEY } }, 422,
    "26cb5b3ce5f2353704763a45267c1d37789d05bfed4fdbf81890200f068dee6a");
  assert.deepEqual(await checkSeal(updated), after);
  const commands = await store.commands(run, 0);
  clean(commands);
  assert.deepEqual(commands.map((command) => command.kind), ["steer"]);
  assert.ok(logs.length > 0);
});
