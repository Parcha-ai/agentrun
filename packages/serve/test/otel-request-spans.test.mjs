// The server's own request spans (otel/request-spans.ts): a server with no runner beside it, as the hosted server role
// runs, traces each API request it answers, named by its route's template, into the DSN's OTLP traces endpoint.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { until } from "./runner-support.mjs";
import { serve, withEnv } from "./support.mjs";

const { openStore } = await import("../dist/store/open.js");
const { requestSpans, templatesOf, UNTRACED_OPERATIONS } = await import("../dist/otel/request-spans.js");

const KEY = ["dummy", "span", "key", "0000"].join("");
const OTEL_NAMES = ["OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT", "OTEL_EXPORTER_OTLP_HEADERS", "OTEL_EXPORTER_OTLP_TRACES_HEADERS", "OTEL_EXPORTER_OTLP_LOGS_HEADERS", "OTEL_RESOURCE_ATTRIBUTES", "OTEL_SERVICE_NAME", "OTEL_SDK_DISABLED", "OTEL_TRACES_EXPORTER", "OTEL_LOGS_EXPORTER", "OTEL_TRACES_SAMPLER", "OTEL_TRACES_SAMPLER_ARG", "SENTRY_DSN", "SENTRY_ENVIRONMENT", "SENTRY_RELEASE"];
const SERVER = 2; // OTLP's SPAN_KIND_SERVER
const ERROR = 2; // OTLP's STATUS_CODE_ERROR
const attrs = (list = []) => Object.fromEntries(list.map(({ key, value }) => [key, value.stringValue ?? (value.intValue === undefined ? undefined : Number(value.intValue))]));

/** A stand-in for Sentry's OTLP ingest: each traces request, its header and its spans with their resource. */
async function collector(t) {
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
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const traces = () => requests.filter(({ url }) => url === "/api/42/integration/otlp/v1/traces");
  const spans = () =>
    traces().flatMap(({ body }) =>
      JSON.parse(body).resourceSpans.flatMap((each) => each.scopeSpans.flatMap((scope) => scope.spans.map((span) => ({ ...span, attrs: attrs(span.attributes), resource: attrs(each.resource.attributes) })))),
    );
  return { traces, spans, dsn: `http://${KEY}@127.0.0.1:${server.address().port}/42` };
}

test("a server alone traces each API request it answers: one server span per request, named by its route's template, a 5xx an error, a probe none", { timeout: 90_000 }, async (t) => {
  const sentry = await collector(t);
  withEnv(t, { SENTRY_DSN: sentry.dsn, SENTRY_ENVIRONMENT: "development", OTEL_SERVICE_NAME: "agentrun-server" }, OTEL_NAMES);
  // The server's own store, whose run read throws for one id: a fault no ApiError answers, a 500.
  const broken = async (options) => {
    const real = await openStore(options);
    const runs = new Proxy(real.runs, {
      get(target, key) {
        const inner = Reflect.get(target, key);
        if (key === "get") return (id, ...rest) => (id === "run-boom" ? Promise.reject(new Error("the store broke reading run-boom")) : inner.call(target, id, ...rest));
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
  const server = await serve(t, { runner: false, openStore: broken });
  // Tracing loads in the background at the server's start: a request before it has loaded makes no span.
  await until(async () => {
    assert.equal((await server.api("GET", "/agents")).status, 200);
    return sentry.spans().some((span) => span.name === "GET /v2/agents") || undefined;
  }, "the first request span reached the DSN's OTLP traces endpoint", 30_000);

  assert.equal((await server.api("GET", "/runs/run-nope")).status, 404);
  assert.equal((await server.api("GET", "/runs/run-boom")).status, 500);
  assert.equal((await server.api("GET", "/health")).status, 200);
  assert.equal((await server.api("GET", "/live")).status, 200);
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

test("with tracing off (no endpoint, no DSN, or the SDK disabled) there are no request spans", async () => {
  assert.equal(await requestSpans({}), undefined);
  assert.equal(await requestSpans({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:1", OTEL_SDK_DISABLED: "true" }), undefined);
});

test("an operation's template is its OpenAPI path, the first that names it", () => {
  const templates = templatesOf({ "/runs/{run_id}": { get: { operationId: "getRun" }, parameters: [] }, "/agents": { get: { operationId: "listAgents" }, post: { operationId: "createAgent" } }, "/odd": null });
  assert.deepEqual([...templates], [["getRun", "/runs/{run_id}"], ["listAgents", "/agents"], ["createAgent", "/agents"]]);
});
