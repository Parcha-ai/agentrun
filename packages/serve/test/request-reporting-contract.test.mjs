// Run the actual request listener with a controlled response. The tests decide
// when tracing becomes available, when headers go out and when the client leaves.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { registerHooks } from "node:module";
import { Socket } from "node:net";
import { test } from "node:test";
import { format } from "node:util";

// Only replace the process tracer. Keep the server's OpenAPI template lookup
// and the listener's choice of which requests to report.
const moduleOf = (text) => "data:text/javascript," + encodeURIComponent(text);
const shared = moduleOf("export const tracing = {}");
const { tracing } = await import(shared);
const spans = new URL("../dist/otel/request-spans.js", import.meta.url).href;
const hooks = registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    if (resolved.url !== spans || context.parentURL?.startsWith("data:")) return resolved;
    const url = moduleOf([
      "export * from " + JSON.stringify(spans),
      "import { tracing } from " + JSON.stringify(shared),
      "export const requestSpans = () => tracing.start()",
    ].join("\n"));
    return { shortCircuit: true, url };
  },
});
const { ApiError } = await import("../dist/errors.js");
const { LoopWatch } = await import("../dist/liveness.js");
const { call, clientOwnerSession, launchFor, serve, serverLog, withEnv } = await import("./support.mjs");
hooks.deregister();

const start = Date.UTC(2026, 6, 1, 12);
const caller = "/v2/caller";
const tokenBody = '{"kind":"server_token","key":{"id":"default","name":"default"},"workspace":null}';
const bearer = (token) => ({ authorization: "Bearer " + token });

function clock(t) {
  t.mock.timers.enable({ apis: ["Date"], now: start });
  let ms = 40;
  t.mock.method(performance, "now", () => ms);
  return () => {
    ms += 7.6;
    t.mock.timers.tick(13);
  };
}

function checks(t, quiet) {
  const seal = randomBytes(32).toString("base64");
  const query = randomBytes(16).toString("hex");
  withEnv(t, { AGENTRUN_SEAL_KEY: seal, AGENTRUN_LOG: quiet ? "quiet" : "" });
  const messages = [], hidden = [seal, query];
  const stderr = serverLog(t);
  const errors = t.mock.method(ApiError.prototype, "body");
  t.mock.method(console, "warn", (...args) => messages.push(format(...args)));
  const warning = (error) => messages.push(error.message);
  process.on("warning", warning);
  const clean = (text) => assert.ok(!hidden.some((secret) => text.includes(secret)), "private value escaped");
  t.after(() => process.off("warning", warning));
  const checkOutput = () => clean(JSON.stringify([messages, errors.mock.calls.map((c) => c.this.message)]) + stderr.text());
  return { query, hidden, messages, clean, checkOutput };
}

async function fixture(t, { pending, quiet, silent, guard = checks(t, quiet), ...options } = {}) {
  const { query, hidden, messages, clean } = guard;
  const events = [];
  const sink = { served(span) { messages.push(span); events.push(span); } };
  let starts = 0;
  tracing.start = () => {
    starts++;
    return pending ?? Promise.resolve(sink);
  };
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const log = (line) => {
    messages.push(line);
    // Ignore unrelated GET / probes on the listening port. All fixture requests are under /v2 or /r.
    if (line.includes(" event=request ") && !line.includes(" method=GET path=/ ")) events.push(line);
  };
  const server = launchFor(await serve(t, {
    listener, runner: false, shed: false, ...(silent ? {} : { log }), ...options,
  }));
  t.after(guard.checkOutput);
  assert.equal(starts, 1);
  hidden.push(server.token);
  const token = bearer(server.token);

  // A real IncomingMessage and ServerResponse, without a socket writing the
  // response. Hold finish independently of end, as a slow reader can.
  function begin(path, { method = "GET", headers = token, id = "req-1", req = new IncomingMessage(new Socket()) } = {}) {
    req.method = method;
    req.url = path + "?opaque=" + query;
    req.headers = { host: "127.0.0.1:" + server.port, "x-request-id": id, ...headers };
    const res = new ServerResponse(req);
    const sent = Promise.withResolvers();
    res.end = (body) => {
      sent.resolve(body);
      return res;
    };
    const listeners = [];
    res.on("newListener", (name) => {
      if (name === "finish" || name === "close") listeners.push(name);
    });
    listener.emit("request", req, res);
    assert.equal(res.getHeader("x-request-id"), id);
    function close() {
      res.emit("close");
      guard.checkOutput();
    }
    async function finish(status) {
      const body = await sent.promise;
      clean(String(body) + JSON.stringify(res.getHeaders()));
      assert.equal(res.statusCode, status);
      res.emit("finish");
      close();
      return body;
    }
    return { req, res, sent: sent.promise, listeners, finish, close };
  }
  return { server, events, sink, begin, hidden };
}

const span = (operation, route, status, method = "GET", requestId = "req-1") =>
  ({ method, operation, route, status, startedAt: start, endedAt: start, requestId });
const line = (path, status, fields = "", method = "GET") =>
  "at=2026-07-01T12:00:00.000Z event=request method=" + method + " path=" + path + " status=" + status + " ms=0" + fields;

test("tracing is sampled at admission and identity at finish, with separate clocks", async (t) => {
  const advance = clock(t);
  const ready = Promise.withResolvers();
  const { events, sink, begin } = await fixture(t, { pending: ready.promise });
  const early = begin(caller);
  assert.deepEqual(early.listeners, ["close", "finish", "close"]);
  ready.resolve(sink);
  await ready.promise;
  assert.equal(await early.finish(200), tokenBody);
  assert.deepEqual(events.splice(0), [line(caller, 200, " token=default")]);

  const next = begin(caller);
  assert.deepEqual(next.listeners, ["close", "finish", "finish", "close"]);
  await next.sent;
  assert.deepEqual(events, []);
  advance();
  assert.equal(await next.finish(200), tokenBody);
  assert.deepEqual(events, [
    { ...span("getCaller", caller, 200), endedAt: start + 13 },
    "at=2026-07-01T12:00:00.013Z event=request method=GET path=/v2/caller status=200 ms=8 token=default",
  ]);
});

test("table GET and HEAD keep their template and unanswered routes get no span", async (t) => {
  clock(t);
  const { events, begin } = await fixture(t);
  const path = "/v2/agents/gone";
  const get = begin(path);
  const head = begin(path, { method: "HEAD", id: "second" });
  await head.finish(404);
  const body = await get.finish(404);
  assert.equal(body, '{"error":{"code":"not_found","message":"no agent gone","retryable":false,"request_id":"req-1"}}');
  assert.deepEqual(events.splice(0), [
    span("getAgent", "/v2/agents/{agent_id}", 404, "HEAD", "second"),
    line(path, 404, " token=default", "HEAD"),
    span("getAgent", "/v2/agents/{agent_id}", 404),
    line(path, 404, " token=default"),
  ]);
  await begin("/v2/missing").finish(404);
  await begin(caller, { method: "PATCH" }).finish(405);
  assert.deepEqual(events, [line("/v2/missing", 404), line(caller, 405, "", "PATCH")]);
});

test("fixed and share routes publish to separate servers even with overlapping requests", async (t) => {
  clock(t);
  const guard = checks(t);
  const first = await fixture(t, { guard, accounts: true, openSetup: true });
  const second = await fixture(t, {
    guard, shareHost: true, publicUrl: "https://share.example.test",
    tokens: [{ id: "alice", token: randomBytes(32).toString("hex") }],
  });
  const read = first.begin("/v2/auth/session", { headers: {} });
  // Deliberately reuse the WeakMap key after the first answer is ready but
  // before its finish event. A process-wide route map would overwrite it.
  await read.sent;
  const share = second.begin("/r/v2/shares", { req: read.req });
  await share.finish(200);
  await read.finish(200);
  assert.deepEqual(first.events, [
    span("getAuthSession", "/v2/auth/session", 200),
    line("/v2/auth/session", 200),
  ]);
  assert.deepEqual(second.events, [
    span("listShares", "/r/v2/shares", 200),
    line("/r/v2/shares", 200, " token=alice"),
  ]);
});

for (const [kind, options] of [["owner", { accounts: true, openSetup: true }], ["console", {}]]) {
  test(kind + " session precedes the token, a key logs only its ID", async (t) => {
    clock(t);
    const { server, events, begin, hidden } = await fixture(t, options);
    const session = await clientOwnerSession(server);
    hidden.push(session.cookie);
    const made = await call(server.port, {
      method: "POST", path: "/v2/settings/api-keys",
      headers: { ...session, "content-type": "application/json" }, body: { name: "example" },
    });
    assert.equal(made.status, 201);
    const { id, api_key } = made.json;
    hidden.push(api_key);
    events.length = 0;
    assert.equal(await begin(caller, { headers: session }).finish(200), '{"kind":"session","key":null,"workspace":null}');
    await begin(caller, { headers: bearer(api_key) }).finish(200);
    await begin(caller, { headers: {} }).finish(401);
    assert.deepEqual(events, [
      span("getCaller", caller, 200), line(caller, 200, " session=" + kind),
      span("getCaller", caller, 200), line(caller, 200, " api_key=" + id),
      span("getCaller", caller, 401), line(caller, 401),
    ]);
  });
}

for (const mode of ["quiet", "silent"]) {
  test(mode + " suppresses only access lines and keeps the span", async (t) => {
    clock(t);
    const { events, begin } = await fixture(t, { [mode]: true });
    const request = begin(caller);
    assert.deepEqual(request.listeners, ["close", "finish"]);
    await request.finish(200);
    assert.deepEqual(events, [span("getCaller", caller, 200)]);
  });
}

test("a rejected tracing setup still logs the final status and level", async (t) => {
  clock(t);
  const ready = Promise.withResolvers();
  const loopWatch = new LoopWatch();
  t.mock.method(loopWatch, "answer", () => ({ status: "behind" }));
  const { events, begin } = await fixture(t, { pending: ready.promise, loopWatch });
  ready.reject(new Error("no tracer"));
  await ready.promise.catch(() => undefined);
  assert.equal(await begin("/v2/live").finish(503), '{"status":"behind"}');
  assert.deepEqual(events, [line("/v2/live", 503, " level=warn")]);
});

test("close before headers logs once, after headers or during shutdown it logs nothing", async (t) => {
  const advance = clock(t);
  const { server, events, begin } = await fixture(t);
  const sent = begin(caller);
  await sent.sent;
  assert.equal(sent.res.headersSent, true);
  sent.close();
  assert.deepEqual(events, []);

  const path = "/v2/workflows/validate";
  const pending = () => begin(path, { method: "POST", headers: { ...bearer(server.token), "content-type": "application/json" } });
  const early = pending();
  assert.equal(early.res.headersSent, false);
  advance();
  early.close();
  early.close();
  early.req.push(null);
  await early.sent;
  assert.deepEqual(events.splice(0), [
    "at=2026-07-01T12:00:00.013Z event=request method=POST path=/v2/workflows/validate closed=client ms=8",
  ]);
  const last = pending();
  const stopping = server.close();
  last.close();
  last.req.push(null);
  await last.sent;
  await stopping;
  assert.deepEqual(events, []);
});
