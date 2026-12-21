import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Agent, createServer, IncomingMessage, request } from "node:http";
import { once } from "node:events";
import { Readable } from "node:stream";
import { test } from "node:test";
import { format } from "node:util";
import { ApiError } from "../dist/errors.js";
import { textBody } from "../dist/learning-routes.js";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { answerFlow, call, serve, serverLog, withEnv } from "./support.mjs";

const limit = 1 << 20;
const validate = "/v2/workflows/validate";
const corrections = "/v2/agents/keeper/learning/corrections";
const json = "application/json";
const requestId = "body-1";
const headers = (server, type) => ({
  authorization: "Bearer " + server.token, "x-request-id": requestId, "content-type": type,
});
const refusal = (code, message, extra = {}) => JSON.stringify({
  error: { code, message, retryable: false, request_id: requestId, ...extra },
});
const malformed = refusal("bad_request", "the body is not JSON");
const notObject = refusal("bad_request", "the body is not a JSON object");
const over = (max) => refusal("payload_too_large", "the body is over " + max + " bytes", {
  details: { limit: "max_body_bytes" },
});
const invalid = (fields) => refusal("input_invalid", fields[0].message, { fields });
const missing = invalid([{ field: "workflow", reason: "missing", message: "workflow is the workflow definition, an object" }]);

async function post(server, type, body, status, expected) {
  const reply = await call(server.port, { path: validate, method: "POST", headers: headers(server, type), body });
  assert.equal(reply.status, status);
  assert.equal(reply.text, expected);
  assert.equal(reply.headers["cache-control"], "no-store");
  assert.equal(reply.headers["x-request-id"], requestId);
}

test("the JSON media check precedes decoding and accepts the current prefix variants", async (t) => {
  const server = await serve(t, { runner: false });
  for (const type of [undefined, "application/octet-stream", "text/plain"]) {
    await post(server, type, "{", 415, refusal("unsupported_media_type", "the body must be application/json"));
  }
  for (const type of [json, "Application/JSON; charset=utf-8", "application/json-extra"]) {
    await post(server, type, "{}", 422, missing);
  }
});

test("empty input and JSON scalars differ from broken JSON, and object fields keep their order", async (t) => {
  const server = await serve(t, { runner: false });
  for (const body of ["", "null", "false", "0", '""', "[]"]) await post(server, json, body, 400, notObject);
  for (const body of [" ", "{", "{}x"]) await post(server, json, body, 400, malformed);
  await post(server, json, '{"extra":true,"more":2}', 422, invalid([
    { field: "extra", reason: "not_allowed", message: "The body keeps no field extra." },
    { field: "more", reason: "not_allowed", message: "The body keeps no field more." },
  ]));
  await post(server, json, { workflow: answerFlow() }, 200, '{"ok":true,"issues":[],"warnings":[]}');
});

test("the default limit counts UTF-8 bytes, including the last byte, before parsing", async (t) => {
  const server = await serve(t, { runner: false });
  const value = JSON.stringify({ workflow: answerFlow() });
  const exact = value + " ".repeat(limit - Buffer.byteLength(value));
  await post(server, json, exact, 200, '{"ok":true,"issues":[],"warnings":[]}');
  await post(server, json, exact + " ", 413, over(limit));
  const tooMany = JSON.stringify({ text: "é".repeat(limit / 2) });
  assert.ok(tooMany.length < limit && Buffer.byteLength(tooMany) > limit);
  await post(server, json, tooMany, 413, over(limit));
});

// Exercise textBody with explicit stream boundaries, including inside a UTF-8 code point.
function readText(type, chunks, max = 128) {
  const req = Readable.from(chunks.map((chunk) => Buffer.from(chunk)));
  req.headers = { "content-type": type };
  return textBody(req, max);
}

async function rejects(read, status, expected) {
  await assert.rejects(read, (error) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, status);
    assert.equal(JSON.stringify(error.body(requestId)), expected);
    return true;
  });
}

test("text uploads require an exact media type and decode JSON objects with the same refusals", async () => {
  const wrong = refusal("unsupported_media_type", "the body is the file's whole text: text/markdown or text/plain, or application/json {text}");
  await rejects(readText("application/json-extra", ["{}"], 1), 415, wrong);
  await rejects(readText(json, ["{"]), 400, malformed);
  for (const body of ["", "null", "42", "[]"]) await rejects(readText(json, [body]), 400, notObject);
  await rejects(readText(json, ['{"other":0}']), 422, invalid([
    { field: "other", reason: "not_allowed", message: "The body keeps no field other." },
    { field: "text", reason: "missing", message: "text is the file's whole text" },
  ]));
  assert.equal(await readText("Application/JSON; charset=utf-8", ['{"te', 'xt":"ok"}']), "ok");
});

test("plain text keeps its UTF-8 check and JSON text refuses a lone surrogate", async () => {
  const bytes = Buffer.from("a☀b");
  const parts = [bytes.subarray(0, 2), bytes.subarray(2, 4), bytes.subarray(4)];
  for (const type of ["text/plain", "text/markdown; charset=utf-8"]) {
    assert.equal(await readText(type, parts, 5), "a☀b");
    await rejects(readText(type, parts, 4), 413, over(4));
    await rejects(readText(type, [bytes.subarray(0, 2)]), 422, invalid([
      { field: "text", reason: "wrong_type", message: "the body is not UTF-8 text" },
    ]));
  }
  await rejects(readText(json, ['{"text":"\\ud800"}']), 422, invalid([
    { field: "text", reason: "wrong_type", message: "text is the file's whole text" },
  ]));
});

test("a text upload drains every chunk and reports the byte limit before a malformed body", async () => {
  const read = [];
  const req = {
    headers: { "content-type": json },
    async *[Symbol.asyncIterator]() {
      for (const piece of ["abcd", "e", "tail"]) {
        read.push(piece);
        yield Buffer.from(piece);
      }
      read.push("end");
    },
  };
  await rejects(textBody(req, 4), 413, over(4));
  assert.deepEqual(read, ["abcd", "e", "tail", "end"]);
});

// Instrument only requests to this listener. Other servers and the client use the original iterator.
async function observedServer(t, path, observe, options) {
  class Observed extends IncomingMessage {
    [Symbol.asyncIterator]() {
      const chunks = super[Symbol.asyncIterator]();
      return this.url === path ? observe(chunks) : chunks;
    }
  }
  const listener = createServer({ IncomingMessage: Observed });
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  t.after(() => { if (listener.listening) listener.close(); });
  return serve(t, { runner: false, listener, ...options });
}

// Keep the tail back until the server has consumed more than the limit and asked for more.
// Waiting for that read instead of a timer distinguishes a full drain from an early 413.
function watchOverflow() {
  const waiting = Promise.withResolvers();
  const observed = { bytes: 0, ended: false };
  async function* observe(chunks) {
    for await (const chunk of chunks) {
      observed.bytes += chunk.length;
      yield chunk;
      if (observed.bytes > limit) waiting.resolve();
    }
    observed.ended = true;
  }
  return { waiting: waiting.promise, observed, observe };
}

function exchange(server, agent, method, path, type) {
  const ready = Promise.withResolvers();
  const req = request({
    host: "127.0.0.1", port: server.port, agent, method, path, headers: headers(server, type),
  }, (res) => {
    const chunks = [];
    res.on("data", (chunk) => chunks.push(chunk));
    res.once("error", ready.reject);
    res.once("end", () => ready.resolve({
      status: res.statusCode, text: Buffer.concat(chunks).toString(), headers: res.headers,
    }));
  });
  req.once("error", ready.reject);
  return { req, answer: ready.promise };
}

for (const [method, path, type] of [["POST", validate, json], ["PUT", corrections, "text/plain"]]) {
  test(method + " " + path + " drains past the limit and serves the next request on the same socket", async (t) => {
    const { waiting, observed, observe } = watchOverflow();
    const server = await observedServer(t, path, observe, { learning: "on" });
    if (path === corrections) {
      await server.store.agents.create({ id: "keeper", name: "Keeper" }, {
        id: "rev-1", kind: "agentic", body: { instructions: "Answer.", tools: [], learning: true },
      });
    }
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const { req, answer } = exchange(server, agent, method, path, type);
    try {
      req.write(Buffer.alloc(limit, 32));
      req.write("x");
      await Promise.race([waiting, answer.then(() => assert.fail("answered before the tail"))]);
      assert.equal(observed.bytes, limit + 1);
      assert.equal(observed.ended, false);
      const socket = req.socket;
      req.end("tail");
      const reply = await answer;
      assert.deepEqual(observed, { bytes: limit + 5, ended: true });
      assert.equal(reply.status, 413);
      assert.equal(reply.text, over(limit));
      assert.equal(reply.headers["cache-control"], "no-store");
      const follow = exchange(server, agent, "GET", "/v2/caller", json);
      follow.req.end();
      const next = await follow.answer;
      assert.ok(socket && follow.req.socket === socket);
      assert.equal(next.status, 200);
      assert.equal(next.text, '{"kind":"server_token","key":{"id":"default","name":"default"},"workspace":null}');
    } finally {
      agent.destroy();
    }
  });
}

test("the secret check and handler read one body, with a new decision on the next request", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-01-01T00:00:00Z") });
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const log = serverLog(t);
  const messages = [];
  const errors = t.mock.method(ApiError.prototype, "body");
  t.mock.method(console, "warn", (...args) => messages.push(format(...args)));
  const warning = (error) => messages.push(error.message);
  process.on("warning", warning);
  t.after(() => process.off("warning", warning));
  const path = "/v2/settings/mcp-servers/fixture";
  let reads = 0;
  const server = await observedServer(t, path, (chunks) => {
    reads++;
    return chunks;
  }, {
    accounts: true, openSetup: true, log: (line) => messages.push(line),
  });
  const fake = await startFakeMcp();
  t.after(() => fake.close());
  const value = "synthetic-private-body-value";
  const clean = (text) => {
    for (const word of [server.token, value]) assert.ok(!text.includes(word), "private value escaped");
  };
  const put = async (body, status) => {
    const reply = await call(server.port, { method: "PUT", path, headers: headers(server, json), body });
    clean(reply.text + JSON.stringify(reply.headers));
    assert.equal(reply.status, status);
    return reply;
  };
  const saved = await put({ url: fake.url }, 200);
  assert.equal(saved.json.updated_at, "2026-01-01T00:00:00.000Z");
  assert.equal(reads, 1);
  const refused = await put({ url: fake.url, auth: { type: "bearer", token: value } }, 403);
  assert.equal(refused.json.error.code, "forbidden");
  assert.equal(reads, 2);
  const again = await put({ url: fake.url }, 200);
  // A second save in the same millisecond advances the row's timestamp by one.
  assert.equal(again.text, JSON.stringify({ ...saved.json, updated_at: "2026-01-01T00:00:00.001Z" }));
  assert.equal(reads, 3);
  clean(log.text() + messages.join("\n") + errors.mock.calls.map((entry) => entry.this.message).join("\n"));
});
