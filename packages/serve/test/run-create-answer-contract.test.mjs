// The four run-create answers go back to the original caller. Exercise both first
// answers and recovery from the committed origin when the saved answer is gone.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { format } from "node:util";
import { ApiError } from "../dist/errors.js";
import { asCaller, callerNow, tokenCaller } from "../dist/run-caller.js";
import { openStore } from "../dist/store/index.js";
import { toolSettingsOverStore } from "../dist/tool-settings-store.js";
import { agent, call, flowAgent, scratch, serve, withEnv } from "./support.mjs";

const marker = "synthetic-answer-value-";
const seal = Buffer.alloc(32, 43).toString("base64");
const deny = { read: { permission: "deny" } };
const input = { content: "Open the attachment." };
const named = "/agents/reader/runs";
const inline = "/runs";
const id = (n) => `018f7d21-5af1-72ad-8000-0000000000${String(n).padStart(2, "0")}`;
const digest = (text) => createHash("sha256").update(text).digest("hex");
const saved = (server) => join(server.data, ".idempotency.json");

function clean(value) {
  const text = JSON.stringify(value);
  assert.ok(!text.includes(marker) && !text.includes(seal), "a private fixture value escaped");
}

function fixture(t, day, harnessTable) {
  withEnv(t, { AGENTRUN_SEAL_KEY: seal });
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 7, day) });
  // Fix only UUIDv7 tails. The counter still distinguishes successive IDs.
  const random = crypto.getRandomValues.bind(crypto);
  t.mock.method(crypto, "getRandomValues", (bytes) => bytes instanceof Uint8Array && bytes.length === 16 ? bytes.fill(43) : random(bytes));

  const logs = [];
  const errors = t.mock.method(ApiError.prototype, "body");
  t.mock.method(console, "warn", (...args) => logs.push(format(...args)));
  const warning = (error) => logs.push(error.message);
  process.on("warning", warning);
  t.after(() => {
    process.off("warning", warning);
    assert.ok(logs.length);
    clean([logs, errors.mock.calls.map((c) => c.this.message)]);
  });

  let store;
  async function start(data) {
    const server = await serve(t, {
      ...(data ? { data } : {}), runner: false, harnessTable, log: (line) => logs.push(line),
      openStore: async (options) => (store = await openStore(options)),
    });
    if (!data) {
      const created = await server.api("POST", "/agents", agent("reader", { tools: ["read"] }));
      assert.equal(created.status, 201);
    }
    return server;
  }

  let trace;
  function observe(overrides) {
    trace = observeReads(t, store, overrides);
    return trace.events;
  }

  async function post(server, path, body, key, replay = false) {
    trace?.begin(tokenCaller(server.tokenIds[0], body.run_id));
    const reply = await call(server.port, {
      method: "POST", path: "/v2" + path, body,
      headers: {
        host: "127.0.0.1:7340", authorization: "Bearer " + server.token,
        "content-type": "application/json", "x-request-id": "create-answer",
        ...(trace && { "agentrun-caller": body.run_id }),
        ...(key ? { "idempotency-key": key } : {}),
      },
    }).catch((error) => {
      clean(error.message);
      throw error;
    });
    clean([reply.headers, reply.text, reply.json?.warnings]);
    assert.equal(reply.status, 202, reply.text);
    assert.equal(reply.headers.location, "/v2/runs/" + body.run_id);
    assert.equal(reply.headers["idempotent-replayed"], replay ? "true" : undefined);
    assert.equal(reply.json.run_id, body.run_id);
    if (key) clean(await readFile(saved(server), "utf8"));
    return reply;
  }

  return { start, post, observe, get store() { return store; } };
}

async function attach(server) {
  const upload = await server.api("POST", "/files", { path: "sample.md", size_bytes: 5 });
  assert.equal(upload.status, 201);
  const ready = await call(server.port, {
    method: "PUT", path: upload.body.upload.url, body: "hello",
    headers: { authorization: "Bearer " + server.token, "content-type": "application/octet-stream" },
  });
  assert.equal(ready.status, 200);
  return [ready.json.file_id];
}

const warning = [{
  field: "file_ids",
  reason: "no_file_tool",
  message: "These files are attached, but this agent has no tool that reads files (read, bash): its model is told their names and can't open them.",
  fix: "Add read to the agent's tools (or bash where its place has a shell), then start the run again.",
}];

const external = { source: "fixture", kind: "expert", id: "reader", version: 1 };
const definition = { name: "Reader", instructions: "Answer.", tools: [] };

for (const [path, day, hash] of [
  [named, 1, "9bf6a08f1f23504a0217411e73391b9466f00960e0067f3a6ba8b68617ae8340"],
  [inline, 2, "d5ed2d4708011a9ad0267f76883526d136678e8e8ca74c567ea2c409e520b1f2"],
]) {
  test(`${path} keeps the full 202 across replay and recovery, including cost, input and warning`, async (t) => {
    const f = fixture(t, day);
    let server = await f.start();
    const body = {
      ...(path === inline ? { external, definition } : { tool_settings: deny }),
      run_id: id(day), input, max_cost_usd: 0.125, file_ids: await attach(server),
    };
    const key = "one-answer";
    const first = await f.post(server, path, body, key);
    assert.equal(digest(first.text), hash, "full 202 bytes");
    assert.deepEqual(first.json.input, input);
    assert.deepEqual(first.json.warnings, warning);
    assert.deepEqual(first.json.cost, { usd: 0, basis: "unpriced", charge_state: null, cap_usd: 0.125, cap_spent_usd: 0, cap_spent_can_fall: false });
    assert.equal((await f.post(server, path, body, key, true)).text, first.text);

    const data = server.data;
    await server.stop();
    await rm(saved(server));
    server = await f.start(data);
    const recovered = await f.post(server, path, body, key, true);
    assert.equal(recovered.text, first.text);
    assert.deepEqual((await server.store.runs.list({})).map((row) => row.id), [body.run_id]);
  });
}

for (const [path, day, hash] of [
  [named, 3, "9a1b83edd8e2106a7156e01f4888ea76ee27d16bb38d0fd6ca88e3a5c99a71fd"],
  [inline, 4, "44a57a1394d317d724e6787811802bb77d0bde691686f03e65f0d8c29f327862"],
]) {
  test(`${path} withholds all of an input changed by the cut, including on retry`, async (t) => {
    const f = fixture(t, day);
    const server = await f.start();
    await server.store.mcp.put({ name: "fixture", url: "https://example.invalid/mcp", auth: "per_run", tools: [], sealed: null });
    const value = marker + "one";
    const body = {
      ...(path === inline ? { external, definition } : {}),
      run_id: id(day), input: { content: "Keep this private " + value },
      mcp_auth: { fixture: { headers: { "x-fixture": value } } },
    };
    const first = await f.post(server, path, body, "private");
    assert.equal(digest(first.text), hash, "full 202 bytes with withheld input");
    assert.equal(first.json.input, null);
    assert.equal((await f.post(server, path, body, "private", true)).text, first.text);
    const read = await server.api("GET", "/runs/" + body.run_id);
    clean(read.body);
    assert.equal(read.status, 200);
  });
}

// The lister reads the same store before and after the response. Record and
// override only this POST's reads, including across awaits in the handler.
function observeReads(t, store, overrides = {}) {
  const events = [];
  let caller;
  const ours = () => caller !== undefined && callerNow() === caller;
  const settings = Object.getPrototypeOf(toolSettingsOverStore(store));
  const get = settings.get;
  t.mock.method(settings, "get", function () {
    const result = get.call(this);
    if (ours()) events.push(result.read?.permission === "deny" ? "deny" : "settings");
    return result;
  });
  for (const [receiver, method] of [[store.runs, "get"], [store.agents, "revision"], [store.runs, "launch"]]) {
    const original = receiver[method];
    t.mock.method(receiver, method, function (...args) {
      if (!ours()) return original.apply(this, args);
      events.push(method);
      return (overrides[method] ?? original).apply(this, args);
    });
  }
  return {
    events,
    begin(tag) {
      caller = tag;
      events.length = 0;
    },
  };
}

// The run view has earlier reads of its own. The warning looks up the run
// immediately before its revision, then the input reads its own launch.
function warningReads(trace) {
  const revision = trace.indexOf("revision");
  assert.ok(revision > 0);
  return trace.slice(revision - 1);
}

test("the warning reads the revision and launch before settings, then the input reads its own launch", async (t) => {
  const f = fixture(t, 5);
  const server = await f.start();
  const file_ids = await attach(server);
  const trace = f.observe();
  for (const [n, files] of [[5, file_ids], [6, []], [7, undefined]]) {
    const out = await f.post(server, named, { run_id: id(n), file_ids: files, input });
    if (files?.length) {
      assert.deepEqual(warningReads(trace), ["get", "revision", "launch", "settings", "launch"]);
    } else {
      assert.ok(!trace.includes("revision"));
      assert.equal(trace.at(-1), "launch");
    }
    assert.equal(out.json.warnings, undefined);
    assert.deepEqual(out.json.input, input);
  }
});

test("the settings read still happens when the warning cannot find the revision", async (t) => {
  const f = fixture(t, 8);
  const server = await f.start();
  const file_ids = await attach(server);
  // Exercise the lister's two reads without a caller, both during the
  // missing revision lookup and after the response, on the same handle.
  async function backgroundReads() {
    await f.store.runs.get(id(10));
    await f.store.runs.launch(id(10));
  }
  const trace = f.observe({ revision: () => asCaller(() => undefined, backgroundReads) });
  const out = await f.post(server, named, { run_id: id(10), input, file_ids });
  await backgroundReads();
  assert.deepEqual(warningReads(trace), ["get", "revision", "settings", "launch"]);
  assert.equal(out.json.warnings, undefined);
  assert.deepEqual(out.json.input, input);
});

test("a settings change while the revision read is pending affects this warning", async (t) => {
  const f = fixture(t, 9);
  const server = await f.start();
  const file_ids = await attach(server);
  const original = f.store.agents.revision;
  const trace = f.observe({
    async revision(key) {
      const row = await original.call(this, key);
      // Hold the result until the replacement snapshot has been published.
      const write = await server.api("PUT", "/settings/tools", deny);
      assert.equal(write.status, 200);
      trace.push("published");
      return row;
    },
  });
  const out = await f.post(server, named, { run_id: id(11), input, file_ids });
  assert.deepEqual(warningReads(trace), ["get", "revision", "published", "launch", "deny", "launch"]);
  assert.deepEqual(out.json.warnings, warning);
  assert.deepEqual(out.json.input, input);
});

test("an unreadable input launch withholds the input even if the warning read succeeded", async (t) => {
  const f = fixture(t, 10);
  const server = await f.start();
  const file_ids = await attach(server);
  const original = f.store.runs.launch;
  const trace = f.observe({
    launch(key) {
      // The second projection starts just after the settings read.
      if (trace.at(-2) === "settings") return Promise.reject(new Error("missing input launch"));
      return original.call(this, key);
    },
  });
  const out = await f.post(server, named, { run_id: id(12), input, file_ids });
  assert.deepEqual(warningReads(trace), ["get", "revision", "launch", "settings", "launch"]);
  assert.equal(out.json.warnings, undefined);
  assert.equal(out.json.input, null);
});

test("a workflow with attachments uses its own tools", async (t) => {
  const f = fixture(t, 6);
  const server = await f.start();
  const file_ids = await attach(server);
  const workflow = flowAgent("flow");
  assert.equal((await server.api("POST", "/agents", workflow)).status, 201);
  const flow = await f.post(server, "/agents/flow/runs", { run_id: id(8), input: { question: "What?" }, file_ids });
  assert.equal(flow.json.warnings, undefined);
  assert.deepEqual(flow.json.input, { question: "What?" });
});

test("a permission harness can read attached files without an agent read grant", async (t) => {
  // Only override the harness promise. No adapter or runner starts.
  const table = join(await scratch(t), "permission.mjs");
  await writeFile(table, `export const entries = () => ({
    pi: { promises: { resume: "load", tool_gate: "permission", billing: "proxy" } }
  });\n`);
  const f = fixture(t, 7, table);
  const server = await f.start();
  const file_ids = await attach(server);
  const body = { run_id: id(9), external, definition, file_ids, input };
  const out = await f.post(server, inline, body);
  assert.equal(out.json.warnings, undefined);
  assert.deepEqual(out.json.input, input);
});
