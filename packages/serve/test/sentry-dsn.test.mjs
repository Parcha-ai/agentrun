// SENTRY_DSN, one variable for all three signals. Errors: a fault the server did not answer on purpose (a request's or
// an MCP call's: agents.ts logged) and a crash (the runner's last resort, the server's) is a Sentry issue, sent by
// @sentry/core over the DSN, its tags saying which service and where; a 4xx, an answer on purpose, is none. Traces and
// logs: with no OTLP endpoint of its own, the server reads the DSN's OTLP endpoint and x-sentry-auth header from it
// (otelEnv), a view of the environment it never writes back. One environment for all three: SENTRY_ENVIRONMENT, else
// deployment.environment.name, else production. Unset, no @sentry module loads and no listener is added. A Sentry that is
// down never holds a crash's exit longer than its bound.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { until } from "./runner-support.mjs";
import { serve, withEnv } from "./support.mjs";

const { otelEnv, otlpOfDsn, sentryEnvironment } = await import("../dist/otel/sentry-env.js");
const { exporterConfig, otelOn } = await import("../dist/otel/tracer.js");
const { logsExporterConfig, logsOn } = await import("../dist/otel/logs.js");
const { openStore } = await import("../dist/store/open.js");
const { outLine } = await import("../dist/line-out.js");
const { StoreDeadline } = await import("../dist/store/store.js");
const { routeTag } = await import("../dist/sentry.js");
const { runEnv } = await import("../dist/runner/main.js");
const { traceIdOf } = await import("../dist/otel/tracer.js");
const { SHARE_ID } = await import("../dist/share-host.js");
const { cutOf } = await import("../dist/otel/tracer.js");

const CHILD = fileURLToPath(new URL("./fixtures/sentry-crash-child.mjs", import.meta.url));
const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
// A dummy key, joined apart so the source holds no DSN: never a project's.
const KEY = ["dummy", "dsn", "key", "0000"].join("");
/** A share's id as share-host.ts makes one (26 base32 letters): its URL is the capability. */
const SHARE = "abcdefghijklmnopqrstuvwxyz";
const OTEL_NAMES = ["OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT", "OTEL_EXPORTER_OTLP_HEADERS", "OTEL_EXPORTER_OTLP_TRACES_HEADERS", "OTEL_EXPORTER_OTLP_LOGS_HEADERS", "OTEL_RESOURCE_ATTRIBUTES", "OTEL_SERVICE_NAME", "OTEL_SDK_DISABLED", "OTEL_LOGS_EXPORTER", "SENTRY_DSN", "SENTRY_ENVIRONMENT", "SENTRY_RELEASE"];

/** A Sentry on loopback: every envelope's events, and every OTLP request by signal, as they arrive. */
async function fakeSentry(t, status = 200) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      requests.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
      res.writeHead(status, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const port = server.address().port;
  /** The events of every envelope: each item of type event, its payload parsed. */
  const events = () =>
    requests
      .filter(({ url }) => url.startsWith("/api/42/envelope/"))
      .flatMap(({ body }) => {
        const lines = body.split("\n").filter(Boolean).slice(1);
        const out = [];
        for (let i = 0; i + 1 < lines.length; i += 2) if (JSON.parse(lines[i]).type === "event") out.push(JSON.parse(lines[i + 1]));
        return out;
      });
  const otlp = (signal) => requests.filter(({ url }) => url === `/api/42/integration/otlp/v1/${signal}`);
  return { port, requests, events, otlp, dsn: `http://${KEY}@127.0.0.1:${port}/42` };
}

const attrs = (list = []) => Object.fromEntries(list.map(({ key, value }) => [key, value.stringValue ?? value.intValue]));

test("a DSN's OTLP endpoint and header: https://<key>@<host>/<project> is https://<host>/api/<project>/integration/otlp and x-sentry-auth=sentry sentry_key=<key>; a path before the project stays before /api; anything else is none", () => {
  assert.deepEqual(otlpOfDsn(`https://${KEY}@o1.ingest.us.sentry.invalid/42`), { endpoint: "https://o1.ingest.us.sentry.invalid/api/42/integration/otlp", headers: `x-sentry-auth=sentry sentry_key=${KEY}` });
  assert.deepEqual(otlpOfDsn(`http://${KEY}@127.0.0.1:9000/prefix/7`), { endpoint: "http://127.0.0.1:9000/prefix/api/7/integration/otlp", headers: `x-sentry-auth=sentry sentry_key=${KEY}` });
  for (const bad of ["", "not a url", "https://o1.ingest.sentry.invalid/42", `https://${KEY}@o1.ingest.sentry.invalid/`, `https://${KEY}@o1.ingest.sentry.invalid/42?x=1`, `ftp://${KEY}@o1.ingest.sentry.invalid/42`, `https://${KEY}@o1.ingest.sentry.invalid/abc`, "https://key%zz@o1.ingest.sentry.invalid/42"]) {
    assert.equal(otlpOfDsn(bad), undefined, bad);
  }
});

test("one environment for errors, traces and logs: SENTRY_ENVIRONMENT, else deployment.environment.name, else production", () => {
  assert.equal(sentryEnvironment({ SENTRY_ENVIRONMENT: "staging", OTEL_RESOURCE_ATTRIBUTES: "deployment.environment.name=development" }), "staging");
  assert.equal(sentryEnvironment({ OTEL_RESOURCE_ATTRIBUTES: "service.namespace=a,deployment.environment.name=development" }), "development");
  assert.equal(sentryEnvironment({}), "production");
});

test("SENTRY_DSN alone turns traces and logs on to the DSN's OTLP endpoint, in a view of the environment: an endpoint of the operator's wins, OTEL_SDK_DISABLED keeps them off, and the environment is never written", () => {
  const dsn = `https://${KEY}@o1.ingest.us.sentry.invalid/42`;
  const given = Object.freeze({ SENTRY_DSN: dsn, SENTRY_ENVIRONMENT: "staging", PATH: "/bin" });
  const view = otelEnv(given);
  assert.equal(view.OTEL_EXPORTER_OTLP_ENDPOINT, "https://o1.ingest.us.sentry.invalid/api/42/integration/otlp");
  assert.equal(view.OTEL_EXPORTER_OTLP_HEADERS, `x-sentry-auth=sentry sentry_key=${KEY}`);
  assert.equal(view.OTEL_RESOURCE_ATTRIBUTES, "deployment.environment.name=staging");
  assert.equal(view.PATH, "/bin");
  assert.equal(otelOn(view), true);
  assert.equal(logsOn(view), true);
  assert.equal(otelOn(given), false, "the environment itself is not changed");

  assert.equal(otelEnv({ SENTRY_DSN: dsn }).OTEL_RESOURCE_ATTRIBUTES, "deployment.environment.name=production");
  assert.equal(otelEnv({ SENTRY_DSN: dsn, SENTRY_ENVIRONMENT: "staging", OTEL_RESOURCE_ATTRIBUTES: "service.namespace=grep" }).OTEL_RESOURCE_ATTRIBUTES, "service.namespace=grep,deployment.environment.name=staging");
  assert.equal(otelEnv({ SENTRY_DSN: dsn, SENTRY_ENVIRONMENT: "staging", OTEL_RESOURCE_ATTRIBUTES: "deployment.environment.name=dev" }).OTEL_RESOURCE_ATTRIBUTES, "deployment.environment.name=dev", "the operator's resource wins");
  assert.equal(otelEnv({ SENTRY_DSN: dsn, OTEL_EXPORTER_OTLP_HEADERS: "x-extra=1" }).OTEL_EXPORTER_OTLP_HEADERS, `x-extra=1,x-sentry-auth=sentry sentry_key=${KEY}`);
  for (const own of [{ OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318" }, { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://127.0.0.1:4318/v1/traces" }, { OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "http://127.0.0.1:4318/v1/logs" }, { OTEL_SDK_DISABLED: "true" }]) {
    const env = { SENTRY_DSN: dsn, ...own };
    assert.deepEqual(otelEnv(env), env, `nothing derived with ${JSON.stringify(own)}`);
  }
  assert.deepEqual(otelEnv({ SENTRY_DSN: "not a dsn" }), { SENTRY_DSN: "not a dsn" });
  assert.deepEqual(otelEnv({ PATH: "/bin" }), { PATH: "/bin" });
});

test("a server with SENTRY_DSN alone: a fault it did not answer on purpose is one issue (its service, where, route and environment; no key), a 404 is none, and its log lines go to the DSN's OTLP logs", { timeout: 120_000 }, async (t) => {
  const sentry = await fakeSentry(t);
  withEnv(t, { SENTRY_DSN: sentry.dsn, SENTRY_ENVIRONMENT: "development", OTEL_SERVICE_NAME: "agentrun-server" }, OTEL_NAMES);
  // The server's own store, through a double whose run read throws for one id: a fault no ApiError answers.
  const broken = async (options) => {
    const real = await openStore(options);
    const runs = new Proxy(real.runs, {
      get(target, key) {
        const inner = Reflect.get(target, key);
        if (key === "get")
          return (id, ...rest) =>
            id === "run-boom" ? Promise.reject(new Error(`the store broke reading run-boom (${KEY}) at /data/shares/${SHARE}.json`))
            : id === "run-late" ? Promise.reject(new StoreDeadline(5_000))
            : inner.call(target, id, ...rest);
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
  // Its log lines through line-out, as the CLI's serve hands them (cli.ts `log: outLine`).
  const server = await serve(t, { runner: false, openStore: broken, log: outLine });
  const boom = await server.api("GET", "/runs/run-boom");
  assert.equal(boom.status, 500, JSON.stringify(boom.body));
  const missing = await server.api("GET", "/runs/run-nope");
  assert.equal(missing.status, 404, JSON.stringify(missing.body));
  // A store past its deadline: the log says it (a fault), but its answer is home_busy (409, retryable), not a 5xx, so
  // it is no issue.
  const late = await server.api("GET", "/runs/run-late");
  assert.equal(late.status, 409, JSON.stringify(late.body));
  // The same fault through the MCP endpoint's tool call: its own issue, where=mcp, the route this server dispatched.
  const mcp = await server.api("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "runs_get", arguments: { run_id: "run-boom" } } }, { accept: "application/json, text/event-stream" });
  assert.equal(mcp.status, 200, JSON.stringify(mcp.body));
  assert.equal(mcp.body.result?.isError, true, JSON.stringify(mcp.body));

  const issues = await until(() => (sentry.events().length >= 2 ? sentry.events() : undefined), "both faults' issues reached Sentry", 20_000);
  const event = issues.find((each) => each.tags.where === "request");
  const viaMcp = issues.find((each) => each.tags.where === "mcp");
  assert.ok(event && viaMcp, JSON.stringify(issues.map((each) => each.tags)));
  assert.equal(viaMcp.tags.method, "GET");
  assert.equal(viaMcp.tags.route, "/v2/runs/run-boom");
  assert.equal(viaMcp.tags.service, "agentrun-server");
  assert.ok(viaMcp.tags.request_id, "the MCP request's id");
  assert.equal(event.level, "error");
  assert.equal(event.environment, "development");
  assert.equal(event.release, `agentrun@${VERSION}`);
  assert.equal(event.tags.service, "agentrun-server");
  assert.equal(event.tags.where, "request");
  assert.equal(event.tags.method, "GET");
  assert.equal(event.tags.route, "/v2/runs/run-boom");
  assert.equal(event.exception.values[0].type, "Error");
  assert.match(event.exception.values[0].value, /^the store broke reading run-boom \(\[redacted\]\) at \/data\/shares\/<share>\.json$/);
  assert.ok(event.exception.values[0].stacktrace.frames.length > 0, "its stack is parsed");
  assert.ok(!JSON.stringify(sentry.requests.map(({ body }) => body)).includes(KEY), "no request body holds the DSN's key");
  assert.ok(!JSON.stringify(sentry.events()).includes(SHARE), "no issue holds a share's id");

  const logs = await until(() => (sentry.otlp("logs").length ? sentry.otlp("logs") : undefined), "the log lines reached the DSN's OTLP logs endpoint", 20_000);
  assert.equal(logs[0].headers["x-sentry-auth"], `sentry sentry_key=${KEY}`);
  const resource = attrs(JSON.parse(logs[0].body).resourceLogs[0].resource.attributes);
  assert.equal(resource["service.name"], "agentrun-server");
  assert.equal(resource["deployment.environment.name"], "development");
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(sentry.events().length, 2, "the 404 and the 409 are no issue");
  assert.equal(process.env.OTEL_EXPORTER_OTLP_ENDPOINT, undefined, "the environment was never written");
});

/** The crash child with `env` over this process's environment less every OTEL_ and SENTRY_ variable. */
function crash(env, message, mode = "runner") {
  const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("OTEL_") && !name.startsWith("SENTRY_")));
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [CHILD, message, mode], { env: { ...base, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (chunk) => (stdout += chunk));
    proc.stderr.on("data", (chunk) => (stderr += chunk));
    proc.on("error", reject);
    proc.on("close", (code) => {
      const last = stdout.split("\n").filter(Boolean).at(-1) ?? "";
      resolve({ code, ms: Date.now() - started, stderr, report: last.startsWith("REPORT ") ? JSON.parse(last.slice("REPORT ".length)) : undefined });
    });
  });
}

test("a runner's crash with SENTRY_DSN: said with its stack as before, one fatal issue (service, where=crash, the runner), then exit 1; with none, exit 1 at once and no @sentry module loads", { timeout: 60_000 }, async (t) => {
  const sentry = await fakeSentry(t);
  const reported = await crash({ SENTRY_DSN: sentry.dsn, SENTRY_ENVIRONMENT: "development", OTEL_SERVICE_NAME: "agentrun-runner", OTEL_SDK_DISABLED: "true" }, `the loop died holding ${KEY}`);
  assert.equal(reported.code, 1);
  assert.match(reported.stderr, /agentrun-serve runner: Runner runner-crash-1: an error nothing handled, so the runner exits .*: Error: the loop died holding /);
  const [event] = sentry.events();
  assert.ok(event, "the crash reached Sentry before the exit");
  assert.equal(event.level, "fatal");
  assert.equal(event.environment, "development");
  assert.equal(event.tags.service, "agentrun-runner");
  assert.equal(event.tags.where, "crash");
  assert.equal(event.tags.runner, "runner-crash-1");
  assert.equal(event.exception.values[0].value, "the loop died holding [redacted]");
  assert.equal(sentry.otlp("logs").length + sentry.otlp("traces").length, 0, "OTEL_SDK_DISABLED keeps the OTLP signals off, errors on");

  const off = await crash({}, "the loop died");
  assert.equal(off.code, 1);
  assert.match(off.stderr, /an error nothing handled, so the runner exits/);
  assert.deepEqual(off.report.loaded.filter((name) => name.startsWith("@sentry/")), [], "no @sentry module with no DSN");
});

test("the server's crash with SENTRY_DSN (its CLI's last resort): said with its stack, one fatal issue (where=crash, process=server, service agentrun, environment production), then exit 1", { timeout: 60_000 }, async (t) => {
  const sentry = await fakeSentry(t);
  const reported = await crash({ SENTRY_DSN: sentry.dsn, OTEL_SDK_DISABLED: "true" }, "the server died", "server");
  assert.equal(reported.code, 1);
  assert.match(reported.stderr, /agentrun-serve: an error nothing handled, so the server exits: Error: the server died\n {4}at /);
  const [event] = sentry.events();
  assert.ok(event, "the crash reached Sentry before the exit");
  assert.equal(event.level, "fatal");
  assert.equal(event.environment, "production");
  assert.equal(event.tags.service, "agentrun");
  assert.equal(event.tags.where, "crash");
  assert.equal(event.tags.process, "server");
});

test("a Sentry that is down holds a crash's exit no longer than its bound", { timeout: 60_000 }, async (t) => {
  // A port that was open and is closed: nothing listens on it.
  const closed = await new Promise((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
  const down = await crash({ SENTRY_DSN: `http://${KEY}@127.0.0.1:${closed}/42`, OTEL_SDK_DISABLED: "true" }, "the loop died");
  assert.equal(down.code, 1);
  assert.match(down.stderr, /an error nothing handled, so the runner exits/);
  assert.ok(down.ms < 10_000, `exited in ${down.ms} ms`);
  assert.ok(!down.stderr.includes(KEY), "no line holds the DSN's key");
});

/** `agentrun-serve sentry-check ARGS` with `env` over this process's environment less every OTEL_ and SENTRY_ variable. */
function sentryCheck(env, args = []) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("OTEL_") && !name.startsWith("SENTRY_")));
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [CLI, "sentry-check", ...args], { env: { ...base, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (chunk) => (stdout += chunk));
    proc.stderr.on("data", (chunk) => (stderr += chunk));
    proc.on("error", reject);
    proc.on("close", (code) => resolve({ code, stdout, stderr, ms: Date.now() - started }));
  });
}

test("sentry-check sends one test issue the way a fault goes (where=check, its service, environment and release) and names its event; with no DSN it says so and exits 2", { timeout: 60_000 }, async (t) => {
  const sentry = await fakeSentry(t);
  const sent = await sentryCheck({ SENTRY_DSN: sentry.dsn, SENTRY_ENVIRONMENT: "staging", OTEL_SERVICE_NAME: "agentrun-runner" }, ["--message", `checking (${KEY})`]);
  assert.equal(sent.code, 0, sent.stderr);
  const [event] = sentry.events();
  assert.ok(event, "the test issue reached Sentry");
  assert.equal(sentry.events().length, 1);
  assert.equal(event.level, "error");
  assert.equal(event.environment, "staging");
  assert.equal(event.release, `agentrun@${VERSION}`);
  assert.equal(event.tags.service, "agentrun-runner");
  assert.equal(event.tags.where, "check");
  assert.match(event.exception.values[0].value, /^checking \(\[redacted\]\)$/);
  // Its one line names the event, the project and the names it went under, never the key.
  assert.match(sent.stdout, new RegExp(`^agentrun-serve sentry-check: Sentry took event ${event.event_id} \\(project 42 at 127\\.0\\.0\\.1:${sentry.port}, environment staging, service agentrun-runner\\)\\n$`));
  assert.ok(!`${sent.stdout}${sent.stderr}`.includes(KEY), "the key is never said");

  const off = await sentryCheck({});
  assert.equal(off.code, 2);
  assert.match(off.stderr, /SENTRY_DSN names no DSN/);

  // As the agentrun bin passes it on (lib/start.mjs SERVER_COMMANDS), with --data first: taken, and read by nothing.
  const passed = await sentryCheck({ SENTRY_DSN: sentry.dsn }, ["--data", "/nonexistent/agentrun-data", "--message", "through the bin"]);
  assert.equal(passed.code, 0, passed.stderr);
  assert.equal(sentry.events().length, 2);
  assert.equal(sentry.events()[1].exception.values[0].value, "through the bin");
});

test("sentry-check says what Sentry answered when it refuses the issue, and exits 1 within its bound when Sentry is down", { timeout: 60_000 }, async (t) => {
  const refusing = await fakeSentry(t, 401);
  const refused = await sentryCheck({ SENTRY_DSN: refusing.dsn });
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /Sentry answered 401/);
  assert.ok(!`${refused.stdout}${refused.stderr}`.includes(KEY));

  const closed = createServer();
  await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const port = closed.address().port;
  await new Promise((resolve) => closed.close(resolve));
  const down = await sentryCheck({ SENTRY_DSN: `http://${KEY}@127.0.0.1:${port}/42` });
  assert.equal(down.code, 1);
  assert.match(down.stderr, /no answer from Sentry/);
  assert.ok(down.ms < 10_000, `exited in ${down.ms} ms`);
});

test("an issue's route is the request's path less its query, with a share's id (the capability its URL is) masked", () => {
  const share = "abcdefghijklmnopqrstuvwxyz".slice(0, 26).replace(/[01]/g, "2");
  assert.match(share, SHARE_ID);
  assert.equal(routeTag(`/r/${share}`), "/r/<share>");
  assert.equal(routeTag(`/r/v2/shares/${share}?x=1`), "/r/v2/shares/<share>");
  assert.equal(routeTag("/v2/runs/run-boom?wait=1"), "/v2/runs/run-boom");
  assert.equal(routeTag("/v2/agents/agent-1/runs"), "/v2/agents/agent-1/runs");
});

test("a second logs endpoint (AGENTRUN_OTLP_LOGS_ENDPOINT) leaves the DSN's endpoint in place: traces and logs still go to Sentry", () => {
  const dsn = `https://${KEY}@o1.ingest.us.sentry.invalid/42`;
  const view = otelEnv({ SENTRY_DSN: dsn, SENTRY_ENVIRONMENT: "staging", AGENTRUN_OTLP_LOGS_ENDPOINT: "http://collector.example:4318" });
  assert.equal(view.OTEL_EXPORTER_OTLP_ENDPOINT, "https://o1.ingest.us.sentry.invalid/api/42/integration/otlp");
  assert.equal(view.OTEL_EXPORTER_OTLP_HEADERS, `x-sentry-auth=sentry sentry_key=${KEY}`);
  assert.equal(view.OTEL_RESOURCE_ATTRIBUTES, "deployment.environment.name=staging");
  assert.equal(otelOn(view), true, "tracing stays on");
  assert.equal(exporterConfig(view).url, "https://o1.ingest.us.sentry.invalid/api/42/integration/otlp/v1/traces", "spans still go to Sentry");
  assert.equal(logsExporterConfig(view).url, "https://o1.ingest.us.sentry.invalid/api/42/integration/otlp/v1/logs", "and so do logs");
});

test("a run's environment holds no AGENTRUN_OTLP_LOGS_ENDPOINT: a run never learns the operator's collector", () => {
  const env = runEnv({ PATH: "/bin", AGENTRUN_OTLP_LOGS_ENDPOINT: "http://collector.example:4318" });
  assert.deepEqual(Object.keys(env), ["PATH"]);
});

test("a run's environment holds no SENTRY_ and no OTEL_ variable: a Sentry SDK in a run never reports to the operator's project", () => {
  const env = runEnv({ PATH: "/bin", SENTRY_DSN: `https://${KEY}@o1.ingest.sentry.invalid/42`, SENTRY_ENVIRONMENT: "staging", SENTRY_RELEASE: "r", OTEL_SERVICE_NAME: "agentrun-runner" });
  assert.deepEqual(Object.keys(env), ["PATH"]);
});

test("SENTRY_DSN alone traces: the tracing a runner makes with no argument sends a run's spans to the DSN's OTLP traces endpoint, with its header, service and environment", { timeout: 60_000 }, async (t) => {
  const sentry = await fakeSentry(t);
  const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("OTEL_") && !name.startsWith("SENTRY_")));
  const child = fileURLToPath(new URL("./fixtures/sentry-trace-child.mjs", import.meta.url));
  const out = await new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [child], { env: { ...base, SENTRY_DSN: sentry.dsn, SENTRY_ENVIRONMENT: "staging", OTEL_SERVICE_NAME: "agentrun-runner" }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    proc.stdout.on("data", (chunk) => (stdout += chunk));
    proc.on("error", reject);
    proc.on("close", (code) => resolve({ code, stdout }));
  });
  assert.equal(out.code, 0);
  assert.match(out.stdout, /REPORT \{"on":true\}/);
  const traces = sentry.otlp("traces");
  assert.ok(traces.length > 0, "the spans reached the DSN's OTLP traces endpoint");
  assert.equal(traces[0].headers["x-sentry-auth"], `sentry sentry_key=${KEY}`);
  const body = JSON.parse(traces[0].body);
  const resource = attrs(body.resourceSpans[0].resource.attributes);
  assert.equal(resource["service.name"], "agentrun-runner");
  assert.equal(resource["deployment.environment.name"], "staging");
  const spans = body.resourceSpans.flatMap((each) => each.scopeSpans.flatMap((scope) => scope.spans));
  assert.ok(spans.some((span) => span.traceId === traceIdOf("run-dsn-1")), "the run's own trace");
});

test("a share's id is cut from every line a log record or an issue takes (cutOf), not only from a route tag", () => {
  assert.match(SHARE, SHARE_ID);
  const cut = cutOf({});
  assert.equal(cut(`at=t event=request method=GET path=/r/${SHARE} status=200`), "at=t event=request method=GET path=/r/<share> status=200");
  assert.equal(cut(`EACCES: permission denied, unlink '/data/shares/${SHARE}.json'`), "EACCES: permission denied, unlink '/data/shares/<share>.json'");
  // Not a share's id: longer, shorter, or within a longer word.
  for (const kept of [`${SHARE}a`, SHARE.slice(1), `x${SHARE}`, `${SHARE.toUpperCase()}`]) assert.equal(cut(kept), kept);
});

test("a stop's flush waits for an issue still being handed over: captured just before it, sent before the exit", { timeout: 60_000 }, async (t) => {
  const sentry = await fakeSentry(t);
  const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("OTEL_") && !name.startsWith("SENTRY_")));
  const child = fileURLToPath(new URL("./fixtures/sentry-flush-child.mjs", import.meta.url));
  const out = await new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [child], { env: { ...base, SENTRY_DSN: sentry.dsn, OTEL_SDK_DISABLED: "true" }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    proc.stdout.on("data", (chunk) => (stdout += chunk));
    proc.on("error", reject);
    proc.on("close", (code) => resolve({ code, stdout }));
  });
  assert.equal(out.code, 0);
  assert.match(out.stdout, /REPORT \{"captured":true,"flushed":true\}/);
  assert.equal(sentry.events().length, 1, "the issue was sent before the process exited");
  assert.equal(sentry.events()[0].tags.route, "/v2/runs/run-stop");
});
