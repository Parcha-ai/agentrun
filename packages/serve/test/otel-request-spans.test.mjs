// The server's own request spans (otel/request-spans.ts): a server with no runner beside it, as the hosted server role
// runs, traces each API request it answers, named by its route's template, into the DSN's OTLP traces endpoint.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { until } from "./runner-support.mjs";
import { serve, withEnv } from "./support.mjs";

const { openStore } = await import("../dist/store/open.js");
const { LoopWatch } = await import("../dist/liveness.js");
const { fixedOperationsOf, requestSpans, templatesOf, UNTRACED_OPERATIONS } = await import("../dist/otel/request-spans.js");

const KEY = ["dummy", "span", "key", "0000"].join("");
const OTEL_NAMES = ["OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT", "OTEL_EXPORTER_OTLP_HEADERS", "OTEL_EXPORTER_OTLP_TRACES_HEADERS", "OTEL_EXPORTER_OTLP_LOGS_HEADERS", "OTEL_RESOURCE_ATTRIBUTES", "OTEL_SERVICE_NAME", "OTEL_SDK_DISABLED", "OTEL_TRACES_EXPORTER", "OTEL_LOGS_EXPORTER", "OTEL_TRACES_SAMPLER", "OTEL_TRACES_SAMPLER_ARG", "SENTRY_DSN", "SENTRY_ENVIRONMENT", "SENTRY_RELEASE"];
const SERVER = 2; // OTLP's SPAN_KIND_SERVER
const ERROR = 2; // OTLP's STATUS_CODE_ERROR
const attrs = (list = []) => Object.fromEntries(list.map(({ key, value }) => [key, value.stringValue ?? (value.intValue === undefined ? undefined : Number(value.intValue))]));

/** A stand-in for Sentry's OTLP ingest: each traces request, its header and its spans with their resource. */
async function collector() {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      requests.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const close = () => {
    server.closeAllConnections();
    server.close();
  };
  const traces = () => requests.filter(({ url }) => url === "/api/42/integration/otlp/v1/traces");
  const spans = () =>
    traces().flatMap(({ body }) =>
      JSON.parse(body).resourceSpans.flatMap((each) => each.scopeSpans.flatMap((scope) => scope.spans.map((span) => ({ ...span, attrs: attrs(span.attributes), resource: attrs(each.resource.attributes) })))),
    );
  return { traces, spans, close, dsn: `http://${KEY}@127.0.0.1:${server.address().port}/42` };
}

// A process makes its tracing once (tracer.ts), with the DSN it first reads: every test here sends to this one stand-in.
let sentry;
before(async () => (sentry = await collector()));
after(() => sentry.close());

test("a server alone traces each API request it answers: one server span per request, named by its route's template, a 5xx an error, a probe none", { timeout: 90_000 }, async (t) => {
  withEnv(t, { SENTRY_DSN: sentry.dsn, SENTRY_ENVIRONMENT: "development", OTEL_SERVICE_NAME: "agentrun-server" }, OTEL_NAMES);
  let now = 0;
  const loopWatch = new LoopWatch({ now: () => now });
  // The server's own store, whose run read throws for one id: a fault no ApiError answers, a 500.
  const broken = async (options) => {
    const real = await openStore(options);
    const runs = new Proxy(real.runs, {
      get(target, key) {
        const inner = Reflect.get(target, key);
        if (key === "get") return (id, ...rest) => {
          if (id !== "run-boom") return inner.call(target, id, ...rest);
          now = 3_000;
          loopWatch.tick();
          return Promise.reject(new Error("the store broke reading run-boom"));
        };
        return typeof inner === "function" ? inner.bind(target) : inner;
      },
    });
    return new Proxy(real, {
      get(target, key) {
        if (key === "runs") return runs;
        const inner = Reflect.get(target, key, target);
        return typeof inner === "function" ? inner.bind(target) : inner;
      },
    });
  };
  const server = await serve(t, { runner: false, openStore: broken, loopWatch });
  // Tracing loads in the background at the server's start: a request before it has loaded makes no span.
  await until(async () => {
    assert.equal((await server.api("GET", "/agents")).status, 200);
    return sentry.spans().some((span) => span.name === "GET /v2/agents") || undefined;
  }, "the first request span reached the DSN's OTLP traces endpoint", 30_000);

  assert.equal((await server.api("GET", "/runs/run-nope")).status, 404);
  // Probe while the loop is healthy. The fault below deliberately records a stall; /live must report that stall until
  // its window ends, so asserting 200 after the fault would test machine timing instead of request-span behavior.
  assert.equal((await server.api("GET", "/live")).status, 200);
  assert.equal((await server.api("GET", "/runs/run-boom")).status, 500);
  assert.equal((await server.api("GET", "/health")).status, 200);
  // The MCP endpoint, answered before the route table: its span too, by its documented operation.
  assert.equal((await server.api("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, { accept: "application/json, text/event-stream" })).status, 200);
  const mcp = await until(() => sentry.spans().find((span) => span.name === "POST /v2/mcp"), "the MCP call's span", 30_000);
  assert.equal(mcp.attrs["agentrun.operation"], "callMcp");
  assert.equal(mcp.attrs["http.route"], "/v2/mcp");
  const runs = await until(() => {
    const found = sentry.spans().filter((span) => span.attrs["http.route"] === "/v2/runs/{run_id}");
    return found.length >= 2 ? found : undefined;
  }, "both run reads' spans", 30_000);

  assert.equal(sentry.traces()[0].headers["x-sentry-auth"], `sentry sentry_key=${KEY}`);
  const all = sentry.spans();
  for (const span of all) {
    assert.equal(span.kind, SERVER, span.name);
    assert.equal(span.parentSpanId || undefined, undefined, `${span.name} is a root`);
    assert.equal(span.resource["service.name"], "agentrun-server");
    assert.equal(span.resource["deployment.environment.name"], "development");
    assert.ok(!/run-(nope|boom)/.test(JSON.stringify(span.name) + JSON.stringify(span.attrs)), `no id in ${span.name}`);
    assert.ok(!UNTRACED_OPERATIONS.has(span.attrs["agentrun.operation"]), `no probe's span (${span.attrs["agentrun.operation"]})`);
    assert.match(span.attrs["agentrun.request_id"], /\S/);
  }
  const failed = runs.find((span) => span.attrs["http.response.status_code"] === 500);
  const missing = runs.find((span) => span.attrs["http.response.status_code"] === 404);
  assert.ok(failed && missing, JSON.stringify(runs.map((span) => span.attrs)));
  assert.equal(failed.name, "GET /v2/runs/{run_id}");
  assert.equal(failed.attrs["http.request.method"], "GET");
  assert.equal(failed.attrs["agentrun.operation"], "getRun");
  assert.equal(failed.attrs["error.type"], "500");
  assert.equal(failed.status?.code, ERROR);
  assert.equal(missing.attrs["error.type"], undefined, "a 4xx is no error of the server's");
  assert.notEqual(missing.status?.code, ERROR);
  assert.ok(Number(failed.endTimeUnixNano) >= Number(failed.startTimeUnixNano));
});

test("the owner's session read and a share host's API, answered before the route table, trace too; the share host's probe and pages make none", { timeout: 90_000 }, async (t) => {
  withEnv(t, { SENTRY_DSN: sentry.dsn, OTEL_SERVICE_NAME: "agentrun-server" }, OTEL_NAMES);
  const call = (port, path, { method = "GET", token, body } = {}) =>
    fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }).then(async (res) => (await res.arrayBuffer(), res.status));
  const named = (name) => sentry.spans().find((span) => span.name === name);

  // With accounts on, GET /v2/auth/session is the owner's route (pre-routes.ts), not the route table's.
  const accounts = await serve(t, { runner: false, accounts: true, openSetup: true });
  const session = await until(async () => {
    assert.equal(await call(accounts.port, "/v2/auth/session"), 200);
    return named("GET /v2/auth/session");
  }, "the session read's span", 30_000);
  assert.equal(session.attrs["agentrun.operation"], "getAuthSession");
  assert.equal(session.attrs["http.route"], "/v2/auth/session");

  // A share host answers everything before the route table: its API by its own four routes (share-host.ts).
  const alice = { id: "alice", token: ["share", "spans", "alice", "0123456789abcdef"].join("-") };
  const host = await serve(t, { runner: false, shareHost: true, tokens: [alice], publicUrl: "https://share.example.test" });
  const share = "abcdefghijklmnopqrstuvwxyz";
  assert.equal(await call(host.port, "/r/v2/health"), 200);
  assert.notEqual(await call(host.port, `/r/${share}`), 500);
  assert.equal(await call(host.port, "/r/v2/shares", { method: "POST", body: {} }), 401);
  assert.equal(await call(host.port, "/r/v2/shares", { token: alice.token }), 200);
  assert.equal(await call(host.port, `/r/v2/shares/${share}`, { method: "DELETE", token: alice.token }), 404);
  const listed = await until(() => named("GET /r/v2/shares"), "the share list's span", 30_000);
  assert.equal(listed.attrs["agentrun.operation"], "listShares");
  assert.equal(listed.attrs["http.route"], "/r/v2/shares");
  assert.equal(named("POST /r/v2/shares")?.attrs["http.response.status_code"], 401);
  assert.equal(named("DELETE /r/v2/shares/{id}")?.attrs["agentrun.operation"], "deleteShare");
  const all = sentry.spans();
  assert.ok(!all.some((span) => span.attrs["agentrun.operation"] === "getShareHealth"), "no span for the share host's probe");
  assert.ok(!JSON.stringify(all).includes(share), "no share id in any span");
  assert.deepEqual(all.filter((span) => span.name.includes(" /r/")).map((span) => span.name).sort(), ["DELETE /r/v2/shares/{id}", "GET /r/v2/shares", "POST /r/v2/shares"]);
});

test("with tracing off (no endpoint, no DSN, or the SDK disabled) there are no request spans", async () => {
  assert.equal(await requestSpans({}), undefined);
  assert.equal(await requestSpans({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:1", OTEL_SDK_DISABLED: "true" }), undefined);
});

test("an operation's template is its OpenAPI path as served, the first that names it; a path with no parameter names its operations by method", () => {
  const paths = { "/runs/{run_id}": { get: { operationId: "getRun" }, parameters: [] }, "/agents": { get: { operationId: "listAgents" }, post: { operationId: "createAgent" } }, "/odd": null };
  assert.deepEqual([...templatesOf(paths)], [["getRun", "/v2/runs/{run_id}"], ["listAgents", "/v2/agents"], ["createAgent", "/v2/agents"]]);
  assert.deepEqual([...fixedOperationsOf(paths)], [["GET /v2/agents", "listAgents"], ["POST /v2/agents", "createAgent"]]);
});
