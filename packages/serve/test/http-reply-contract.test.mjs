// Watch the response at the HTTP boundary and read it back over loopback. A client
// parsing JSON alone cannot distinguish a kept Buffer from a re-encoded answer.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ServerResponse } from "node:http";
import { beforeEach, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { ApiError } from "../dist/errors.js";
import { KeptAnswers } from "../dist/kept-answers.js";
import { SignInLimit } from "../dist/owner.js";
import { call, cookieOf, scratch, serve } from "./support.mjs";

const started = Date.UTC(2026, 6, 1);
const requestId = "reply-test";
const defaults = [
  ["content-type", "application/json"],
  ["cache-control", "no-store"],
  ["x-content-type-options", "nosniff"],
];

beforeEach((t) => t.mock.timers.enable({ apis: ["Date"], now: started + 10_000 }));

async function fixture(t, options = {}) {
  const messages = [];
  const record = (line) => messages.push(String(line));
  const errors = t.mock.method(ApiError.prototype, "body");
  process.on("warning", record);
  t.after(() => process.off("warning", record));
  const token = randomUUID();
  const server = await serve(t, {
    runner: false, log: record, tokens: [{ id: "reader", token }], ...options,
  });
  const writes = [];
  const prototype = ServerResponse.prototype;
  const { writeHead, end } = prototype;
  t.mock.method(prototype, "writeHead", function (status, headers) {
    if (this.req.headers["x-request-id"] === requestId) {
      writes.push(["head", status, Object.entries(headers)]);
    }
    return writeHead.apply(this, arguments);
  });
  t.mock.method(prototype, "end", function (body) {
    if (this.req.headers["x-request-id"] === requestId) writes.push(["end", body]);
    return end.apply(this, arguments);
  });

  const secrets = [token];
  t.after(() => {
    const text = JSON.stringify([messages, errors.mock.calls.map((c) => c.this.message)]);
    for (const secret of secrets) assert.ok(!text.includes(secret), "private value in diagnostics");
  });
  async function request(path, { headers, ...rest } = {}) {
    writes.length = 0;
    const reply = await call(server.port, {
      path: "/v2" + path, ...rest,
      headers: {
        host: "127.0.0.1:7340", "x-request-id": requestId,
        ...(path.startsWith("/runs/") && { authorization: "Bearer " + token }),
        ...headers,
      },
    });
    assert.equal(reply.headers["x-request-id"], requestId);
    for (const secret of secrets) {
      assert.ok(!reply.text.includes(secret), "private value in body");
      assert.ok(!JSON.stringify(reply.headers).includes(secret), "private value in headers");
    }
    assert.deepEqual(writes.map(([event]) => event), ["head", "end"]);
    const [[, status, fields], [, payload]] = writes;
    assert.equal(reply.status, status);
    assert.equal(reply.text, payload === undefined ? "" : payload.toString("utf8"));
    return { ...reply, fields, payload };
  }
  return { ...server, request, secrets };
}

function json(reply, status, extra = []) {
  assert.equal(reply.status, status);
  assert.deepEqual(reply.fields, [...defaults, ...extra]);
  for (const [name, value] of reply.fields) assert.deepEqual(reply.headers[name], value);
  assert.equal(reply.text, JSON.stringify(reply.json));
}

async function seed(store) {
  const agentId = "agent-reply";
  const revisionId = "revision-reply";
  await store.agents.create({ id: agentId, name: "Café" }, {
    id: revisionId, kind: "agentic", body: { instructions: "Answer." },
  });
  await store.runs.create({ id: "reply", agentId, revisionId, startedAt: started }, {
    body: { input: { message: "Line one.\nLine two." }, place: { mode: "runner" } },
  });
}

async function finish(store) {
  const claim = await store.claim("reply", "local", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const conversation = await journal.mintId();
  const entry = async (conversationId, kind, data) => ({
    type: "entry", value: { id: await journal.mintId(), conversationId, kind, data },
  });
  await commitWrites(journal, [
    { type: "conversation", value: { id: 1 } },
    { type: "conversation", value: { id: conversation } },
    await entry(1, "agentrun.session.key", { key: "harness", conversation }),
    await entry(conversation, "runner.request", { turn: 1, model: "claude-sonnet-5-5" }),
    await entry(conversation, "runner.turn", {
      turn: 1, usd: 0.012345, bookedUsd: 0.012345, tableUsd: 0.012345, rule: "answered",
      usage: { input: 20, output: 4 },
    }),
  ], BACKGROUND_CONTEXT);
  await store.runs.update(claim, {
    state: "ended", outcome: "completed", summary: "Café.", costUsd: 0.012345, endedAt: started + 2000,
  });
}

const paths = ["/runs/reply", "/runs/reply/usage", "/runs/reply/timeline"];

test("live JSON is written once as a string, including the pending receipt", async (t) => {
  const { request, store } = await fixture(t);
  await seed(store);
  for (const path of paths) {
    const reply = await request(path);
    json(reply, 200);
    assert.equal(typeof reply.payload, "string");
    if (path.endsWith("usage")) {
      assert.equal(reply.json.reason, "running");
      assert.equal(reply.json.total, null);
    } else {
      assert.equal(reply.json.run_id, "reply");
      assert.ok(reply.json.poll_after_ms > 0);
    }
  }
});

test("ended run, receipt and timeline deliver the very buffers returned by the cache", async (t) => {
  const { request, store } = await fixture(t);
  await seed(store);
  await finish(store);
  const read = KeptAnswers.prototype.read;
  const buffers = [];
  t.mock.method(KeptAnswers.prototype, "read", async function (...args) {
    const bytes = await read.apply(this, args);
    buffers.push(bytes);
    return bytes;
  });
  for (const path of paths) {
    const first = await request(path);
    const again = await request(path);
    for (const reply of [first, again]) {
      json(reply, 200);
      assert.ok(Buffer.isBuffer(reply.payload));
      assert.equal(reply.payload, buffers.shift());
      assert.equal(reply.text, first.text);
    }
    if (path.endsWith("usage")) assert.equal(first.json.total.usd, 0.012345);
    if (path.endsWith("timeline")) assert.equal(first.json.final, true);
  }
  assert.equal(buffers.length, 0);
});

test("kept JSON preserves whitespace, escapes, key order and number spelling", async (t) => {
  const { request, store } = await fixture(t);
  await seed(store);
  await finish(store);
  const body = Buffer.from(' { "z":0.00, "a":[null, "é", "\\u00e9"] }\n');
  t.mock.method(KeptAnswers.prototype, "read", async () => body);
  for (const path of paths) {
    const reply = await request(path);
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.fields, defaults);
    assert.equal(reply.text, body.toString());
    assert.equal(reply.payload, body);
  }
});

test("export sends the prepared string with its UTF-8 byte length last", async (t) => {
  const { request, store } = await fixture(t);
  await seed(store);
  await finish(store);
  const reply = await request("/runs/reply/export");
  const length = Buffer.byteLength(reply.text);
  assert.ok(length > reply.text.length);
  json(reply, 200, [["content-length", String(length)]]);
  assert.equal(typeof reply.payload, "string");
  assert.equal(reply.json.format, "agentrun.share/1");
  assert.equal(reply.json.agent.name, "Café");
  assert.equal((await request("/runs/reply/export")).text, reply.text);
});

test("export refusals distinguish the JSON 413 from an empty, uncached 500", async (t) => {
  let overBudget = true;
  const { request, store } = await fixture(t, {
    shareScrub: async () => ({ ok: false, counts: {}, overBudget }),
  });
  await seed(store);
  await finish(store);
  const large = await request("/runs/reply/export");
  json(large, 413);
  assert.equal(large.json.error.code, "export_too_large");
  overBudget = false;
  const failed = await request("/runs/reply/export");
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.fields, [["cache-control", "no-store"], ["content-length", "0"]]);
  assert.equal(failed.headers["content-type"], undefined);
  assert.equal(failed.payload, undefined);
  assert.equal(failed.text, "");
});

async function owner(t) {
  const password = randomUUID();
  const { port, request, secrets } = await fixture(t, {
    accounts: true, openSetup: true, sessionsHome: { home: await scratch(t) },
  });
  secrets.push(password);
  const post = (path, body, cookie) => request(path, {
    method: "POST", body, headers: {
      host: "127.0.0.1:" + port, origin: "http://127.0.0.1:" + port,
      "content-type": "application/json", ...(cookie && { cookie }),
    },
  });
  const made = await post("/setup", { password });
  assert.equal(made.status, 201);
  assert.equal(made.text, '{"signed_in":true}');
  const cookie = cookieOf(made);
  assert.ok(cookie);
  secrets.push(cookie.split("=")[1]);
  return { post, password, port, cookie };
}

test("refusals retain the status, request id and Retry-After header", async (t) => {
  const { post, password } = await owner(t);
  t.mock.method(SignInLimit.prototype, "allow", () => ({ ok: false, by: "address", retryAfterMs: 1001 }));
  const reply = await post("/auth/sign-in", { password });
  json(reply, 429, [["retry-after", "2"]]);
  assert.deepEqual(reply.json.error, {
    code: "rate_limited", message: "too many sign-ins from this address; try again in 2 s",
    retryable: true, request_id: requestId, retry_after_ms: 1001,
  });
});

test("sign-out preserves the ordered cookie array after the default headers", async (t) => {
  const { post, port, cookie } = await owner(t);
  const other = port === 7340 ? 7341 : 7340;
  const also = cookie.replace("-" + port + "-", "-" + other + "-");
  const reply = await post("/auth/sign-out", {}, also + "; " + cookie);
  const clear = (p) => "agentrun-" + p + "-session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0";
  json(reply, 200, [["set-cookie", [clear(port), clear(other)]]]);
  assert.equal(reply.text, '{"signed_out":true}');
});
