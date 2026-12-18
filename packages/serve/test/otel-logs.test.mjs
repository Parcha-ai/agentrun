// Serve's log lines over OTLP (otel/logs.ts). On when an OTLP endpoint is set (the logs one, or the general one, whose
// /v1/logs they go to), with the same endpoint rule, headers and resource as the traces; off with none, with
// OTEL_LOGS_EXPORTER=none, or with OTEL_SDK_DISABLED, and then no OpenTelemetry module loads. Each line the server or
// the runner writes (line-out.ts outLine, errLine) is a record at the level its caller says, its fields
// (print.ts logLine) the record's attributes and a run's line in the run's trace (traceIdOf); a line its caller says is
// no log record (outLine's null) stays on its stream alone; the runner's gauge and its renew keeper's lines are records. A collector that fails or an endpoint the rule refuses
// costs a line on stderr, never a line on stdout or the process. Each case is a child process (fixtures/otel-logs-child.mjs):
// a process makes its logs exporter once.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const { logRecordOf, logsExporterConfig, logsOn, secondLogsExporterConfig } = await import("../dist/otel/logs.js");
const { traceIdOf } = await import("../dist/otel/tracer.js");
const { logLine } = await import("../dist/print.js");

const CHILD = fileURLToPath(new URL("./fixtures/otel-logs-child.mjs", import.meta.url));
// Dummies, never a key: the header values the child sends and the lines must not show.
const KEY = "dummy-logs-key-0000";
const EXTRA = "dummy-logs-extra-1111";

/** A collector on loopback that keeps every request it is sent and answers `status`. */
async function collector(t, status = 200) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
      res.writeHead(status, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { requests, port: server.address().port };
}

/** Whether a variable of the shell's turns logs on or sends them somewhere: every OTEL_ and SENTRY_ one (SENTRY_DSN derives
 *  an endpoint) and the second endpoint. The child never inherits one; each case sets its own. */
const OWN_LOGS = (name) => name.startsWith("OTEL_") || name.startsWith("SENTRY_") || name === "AGENTRUN_OTLP_LOGS_ENDPOINT";

/** The child, with `env` over this process's environment less every variable OWN_LOGS names, writing `lines`. */
function child(env, lines) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => !OWN_LOGS(name)));
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [CHILD, JSON.stringify(lines)], { env: { ...base, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (chunk) => (stdout += chunk));
    proc.stderr.on("data", (chunk) => (stderr += chunk));
    proc.on("error", reject);
    proc.on("close", (code) => {
      const out = stdout.split("\n").filter(Boolean);
      const report = out.at(-1)?.startsWith("REPORT ") ? JSON.parse(out.at(-1).slice("REPORT ".length)) : undefined;
      resolve({ code, out: out.slice(0, -1), err: stderr.split("\n").filter(Boolean), report });
    });
  });
}

const attrs = (list = []) => Object.fromEntries(list.map(({ key, value }) => [key, value.stringValue ?? value.intValue ?? value.doubleValue ?? value.boolValue]));
const records = (requests) =>
  requests.flatMap(({ body }) => JSON.parse(body).resourceLogs.flatMap((resourceLog) => resourceLog.scopeLogs.flatMap((scope) => scope.logRecords.map((record) => ({ ...record, resource: attrs(resourceLog.resource.attributes) })))));

test("logs are on with an OTLP endpoint (the logs one or the general one), and off without one, with OTEL_LOGS_EXPORTER=none or with OTEL_SDK_DISABLED", () => {
  assert.equal(logsOn({}), false, "no endpoint");
  assert.equal(logsOn({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318" }), true, "the general endpoint");
  assert.equal(logsOn({ OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "http://127.0.0.1:4318/v1/logs" }), true, "the logs endpoint");
  assert.equal(logsOn({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://127.0.0.1:4318/v1/traces" }), false, "a traces endpoint alone is the traces'");
  assert.equal(logsOn({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318", OTEL_LOGS_EXPORTER: " None " }), false, "OTEL_LOGS_EXPORTER=none");
  assert.equal(logsOn({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318", OTEL_LOGS_EXPORTER: "otlp" }), true, "OTEL_LOGS_EXPORTER=otlp");
  assert.equal(logsOn({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318", OTEL_SDK_DISABLED: "true" }), false, "OTEL_SDK_DISABLED");
});

test("the logs exporter's settings: the logs endpoint as given, else the general one's /v1/logs; the logs headers over the general ones, never the traces'; the endpoint's rule", () => {
  const base = "https://o0.ingest.sentry.invalid/api/0/integration/otlp";
  assert.deepEqual(logsExporterConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: `${base}/`, OTEL_EXPORTER_OTLP_HEADERS: "x-sentry-auth=sentry sentry_key=not-a-key" }), { url: `${base}/v1/logs`, headers: { "x-sentry-auth": "sentry sentry_key=not-a-key" } });
  assert.equal(logsExporterConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: base, OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "http://127.0.0.1:4318/ingest" }).url, "http://127.0.0.1:4318/ingest", "the logs endpoint as given");
  assert.deepEqual(
    logsExporterConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: base, OTEL_EXPORTER_OTLP_HEADERS: "a=1,b=2", OTEL_EXPORTER_OTLP_LOGS_HEADERS: "b=3", OTEL_EXPORTER_OTLP_TRACES_HEADERS: "c=4" }).headers,
    { a: "1", b: "3" },
  );
  assert.equal(logsExporterConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: base, OTEL_EXPORTER_OTLP_TIMEOUT: "9000", OTEL_EXPORTER_OTLP_LOGS_TIMEOUT: "4000" }).timeoutMillis, 4000);
  assert.throws(() => logsExporterConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: `http://${["u", "p"].join(":")}@127.0.0.1:4318` }), /OTEL_EXPORTER_OTLP_ENDPOINT takes no user or password/);
  assert.throws(() => logsExporterConfig({ OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "http://127.0.0.1:4318/v1/logs?api_key=x" }), /OTEL_EXPORTER_OTLP_LOGS_ENDPOINT takes no query or fragment/);
});

test("a field that measures something is a number in its record, so it can be charted; a status, an id of digits and words stay text", () => {
  const { attributes } = logRecordOf(logLine("server_gauge", { loop_p99_ms: 2078, heap_used_mib: 561, mem_pct: 81, in_flight: 2, ms: 3.5, status: 503, run: "12345", held_ms: "unknown" }), "info");
  assert.deepEqual(attributes, { "agentrun.loop_p99_ms": 2078, "agentrun.heap_used_mib": 561, "agentrun.mem_pct": 81, "agentrun.in_flight": 2, "agentrun.ms": 3.5, "agentrun.status": "503", "agentrun.run": "12345", "agentrun.held_ms": "unknown" });
});

test("a line as a record: its fields (logLine) as attributes under agentrun., its event as the event name, its at as the time, the level its caller says, the whole line as the body", () => {
  const started = logLine("run_started", { run: "run_logs_1", agent: "agt_1", kind: "agent" });
  const record = logRecordOf(started, "info");
  assert.equal(record.body, started);
  assert.equal(record.eventName, "run_started");
  assert.equal(record.severityNumber, 9);
  assert.equal(record.severityText, "INFO");
  assert.deepEqual(record.attributes, { "agentrun.run": "run_logs_1", "agentrun.agent": "agt_1", "agentrun.kind": "agent" });
  assert.equal(record.run, "run_logs_1");
  assert.equal(record.timestamp, Date.parse(started.slice(3, started.indexOf(" "))));

  // A runner's line: its name first, a quoted value unquoted.
  const swept = `agentrun-serve runner: ${logLine("scratch_swept", { count: 2, why: "ended  runs" })}`;
  const warned = logRecordOf(swept, "warn");
  assert.equal(warned.body, swept);
  assert.equal(warned.eventName, "scratch_swept");
  assert.deepEqual(warned.attributes, { "agentrun.count": "2", "agentrun.why": "ended runs" });
  assert.equal(warned.severityNumber, 13);
  assert.equal(warned.severityText, "WARN");
  assert.equal(warned.run, undefined);

  // A line in words alone: the body, at the level said, with no event and no attributes.
  const words = logRecordOf("Runner r1: renew run_9: the store said no", "error");
  assert.equal(words.eventName, undefined);
  assert.deepEqual(words.attributes, {});
  assert.equal(words.severityNumber, 17);
  assert.equal(words.severityText, "ERROR");
  assert.equal(words.run, undefined);
  // The same line with the run its caller names: in the run's trace, its run an attribute.
  const ofRun = logRecordOf("Runner r1: renew run_9: the store said no", "error", 1_000, "run_9");
  assert.deepEqual(ofRun.attributes, { "agentrun.run": "run_9" });
  assert.equal(ofRun.run, "run_9");
  // The run its caller names is the record's, whatever run field the line holds (a line a run wrote names no other run).
  const named = logRecordOf(logLine("run_started", { run: "run_said" }), "info", 1_000, "run_caller");
  assert.equal(named.run, "run_caller");
  assert.equal(named.attributes["agentrun.run"], "run_caller");
  // With no run its caller names, the line's own field is its run.
  assert.equal(logRecordOf(logLine("run_started", { run: "run_own" }), "info", 1_000).run, "run_own");
});

test("a line's own level field (logLine's level: warn or error) raises its record's severity and never lowers it; a level in a quoted value, one that is no level, or one in a line in words leaves the caller's", () => {
  const severity = (line, level) => {
    const { severityNumber, severityText } = logRecordOf(line, level);
    return [severityNumber, severityText];
  };
  const failed = logLine("uploads_sweep_failed", { error: "disk full", level: "error" });
  assert.deepEqual(severity(failed, "info"), [17, "ERROR"], "a line that says error is an error, though its caller said info");
  assert.equal(logRecordOf(failed, "info").attributes["agentrun.level"], "error", "and keeps its field");
  assert.deepEqual(severity(logLine("delivery_failed", { attempts: 3, level: "warn" }), "info"), [13, "WARN"]);
  assert.deepEqual(severity(`agentrun-serve runner: ${logLine("store_scrub_not_done", { level: "warn" })}`, "info"), [13, "WARN"], "after a prefix too");
  assert.deepEqual(severity(logLine("trigger_poll_unrecorded", { level: "warn" }), "error"), [17, "ERROR"], "the caller's error over a line's warn");
  assert.deepEqual(severity(logLine("request", { status: 200, level: "info" }), "warn"), [13, "WARN"], "a line's info lowers nothing");
  assert.deepEqual(severity(logLine("request", { status: 200 }), "info"), [9, "INFO"], "a line with no level is at its caller's");
  assert.deepEqual(severity(logLine("request", { level: "fatal" }), "info"), [9, "INFO"], "a word that is no level of these is no level");
  assert.deepEqual(severity(logLine("audit", { said: "the grade level=error was kept" }), "info"), [9, "INFO"], "a level inside a quoted value is the value's");
  assert.deepEqual(severity("Runner r1: renew run_9: level=error", "info"), [9, "INFO"], "a line in words has no fields");
});

test("on: each log line the process writes is a record at the logs endpoint, with the headers, the resource, its level and a run's trace id; a line that is no record and every header value stay off it", async (t) => {
  const { requests, port } = await collector(t);
  const started = logLine("run_started", { run: "run_logs_1", agent: "agt_1", kind: "agent" });
  const swept = `agentrun-serve runner: ${logLine("scratch_swept", { count: 2 })}`;
  const failed = "Runner r1: renew run_logs_1: the store said no";
  const unshipped = logLine("stdout_only", { runner: "r1" });
  const leaky = logLine("request", { path: "/v2/runs", note: `${KEY} and ${EXTRA}` });
  const result = await child(
    {
      OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}/api/0/integration/otlp`,
      OTEL_EXPORTER_OTLP_HEADERS: `x-sentry-auth=sentry sentry_key=${KEY}`,
      OTEL_EXPORTER_OTLP_LOGS_HEADERS: `x-extra=${EXTRA}`,
      OTEL_SERVICE_NAME: "agentrun-runner",
      OTEL_RESOURCE_ATTRIBUTES: "deployment.environment.name=development",
    },
    [
      { to: "out", line: started },
      { to: "err", line: swept },
      { to: "err", line: failed, level: "error", run: "run_logs_1" },
      { to: "out", line: unshipped, level: null },
      { to: "out", line: leaky },
    ],
  );
  assert.equal(result.code, 0, result.err.join("\n"));
  assert.equal(result.report.flushed, true, "the flush ended in time");
  assert.ok(result.report.loaded.includes("@opentelemetry/exporter-logs-otlp-http"), JSON.stringify(result.report.loaded));
  assert.deepEqual(result.out, [started, unshipped, leaky], "every stdout line is still on stdout, as written");
  assert.ok(result.err.includes(swept) && result.err.includes(failed), "every stderr line is still on stderr");
  assert.ok(requests.length > 0, "the collector heard the records");
  for (const request of requests) {
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/api/0/integration/otlp/v1/logs");
    assert.equal(request.headers["x-sentry-auth"], `sentry sentry_key=${KEY}`);
    assert.equal(request.headers["x-extra"], EXTRA);
  }
  const sent = records(requests);
  assert.deepEqual(sent.map((record) => record.body.stringValue).sort(), [started, swept, failed, leaky.replace(`${KEY} and ${EXTRA}`, "[redacted] and [redacted]")].sort(), "four records, the line that is none not one, no header value in a body");
  const [run, runner, error] = [started, swept, failed].map((line) => sent.find((record) => record.body.stringValue === line));
  for (const record of sent) {
    assert.equal(record.resource["service.name"], "agentrun-runner");
    assert.equal(record.resource["deployment.environment.name"], "development");
    assert.ok(record.resource["service.version"], "the resource names serve's version");
    assert.ok(!JSON.stringify(record).includes(KEY) && !JSON.stringify(record).includes(EXTRA), "no header value in a record");
  }
  assert.equal(run.severityNumber, 9);
  assert.equal(run.eventName, "run_started");
  assert.equal(attrs(run.attributes)["agentrun.run"], "run_logs_1");
  assert.equal(run.traceId, traceIdOf("run_logs_1"), "a run's line is in the run's trace");
  assert.match(run.spanId, /^[0-9a-f]{16}$/);
  assert.equal(Number(BigInt(run.timeUnixNano) / 1_000_000n), Date.parse(started.slice(3, started.indexOf(" "))), "the line's own time");
  assert.equal(runner.severityNumber, 9, "a runner's line on stderr is at the level its caller says (info), not its stream's");
  assert.equal(runner.eventName, "scratch_swept");
  assert.ok(!runner.traceId, "a line of no run is in no trace");
  assert.equal(error.severityNumber, 17);
  assert.equal(attrs(error.attributes)["agentrun.run"], "run_logs_1", "a line in words names the run its caller says");
  assert.equal(error.traceId, traceIdOf("run_logs_1"), "and is in the run's trace");
  assert.ok(result.err.some((line) => line === `[otel] logs are on: records export to http://127.0.0.1:${port}`), result.err.join("\n"));
});

test("off: with no endpoint, with OTEL_LOGS_EXPORTER=none, or with OTEL_SDK_DISABLED, nothing is sent and no OpenTelemetry module loads", async (t) => {
  const { requests, port } = await collector(t);
  const line = logLine("run_started", { run: "run_off_1", agent: "agt_1", kind: "agent" });
  const endpoint = `http://127.0.0.1:${port}`;
  for (const env of [{}, { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint, OTEL_LOGS_EXPORTER: "none" }, { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint, OTEL_SDK_DISABLED: "true" }]) {
    const result = await child(env, [{ to: "out", line }, { to: "err", line: "Runner r1: an error", level: "error" }]);
    assert.equal(result.code, 0, result.err.join("\n"));
    assert.deepEqual(result.out, [line]);
    assert.deepEqual(result.report.loaded, [], `no OpenTelemetry module with ${JSON.stringify(env)}`);
    assert.ok(!result.err.some((said) => said.startsWith("[otel]")), "nothing said of logs");
  }
  assert.equal(requests.length, 0, "nothing was sent");
});

test("an endpoint the rule refuses (a user and password) leaves logs off, said once with its origin alone; a collector that fails costs one line, never a line or the process", async (t) => {
  const refused = await collector(t);
  const line = logLine("run_started", { run: "run_refused_1", agent: "agt_1", kind: "agent" });
  const user = ["walk-user", "dummy-otlp-pass-0000"].join(":");
  const off = await child({ OTEL_EXPORTER_OTLP_ENDPOINT: `http://${user}@127.0.0.1:${refused.port}` }, [{ to: "out", line }, { to: "out", line }]);
  assert.equal(off.code, 0, off.err.join("\n"));
  assert.deepEqual(off.out, [line, line]);
  assert.deepEqual(off.err.filter((said) => said.startsWith("[otel]")), [`[otel] logs are off: OTEL_EXPORTER_OTLP_ENDPOINT takes no user or password, since the key goes to it: http://127.0.0.1:${refused.port}`]);
  assert.ok(!off.err.join("\n").includes("dummy-otlp-pass-0000"));
  assert.equal(refused.requests.length, 0);

  const failing = await collector(t, 500);
  const failed = await child({ OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${failing.port}`, OTEL_EXPORTER_OTLP_HEADERS: `x-sentry-auth=sentry sentry_key=${KEY}` }, [{ to: "out", line }, { to: "out", line }]);
  assert.equal(failed.code, 0, failed.err.join("\n"));
  assert.deepEqual(failed.out, [line, line], "every line is still on stdout");
  assert.ok(failing.requests.length > 0, "the export was tried");
  const said = failed.err.filter((line) => line.startsWith("[otel] a log export"));
  assert.equal(said.length, 1, failed.err.join("\n"));
  assert.match(said[0], new RegExp(`^\\[otel\\] a log export to http://127\\.0\\.0\\.1:${failing.port} failed at \\S+; its records were dropped: `));
  assert.ok(!failed.err.join("\n").includes(KEY), "no header value on stderr");
});

// A second logs endpoint (AGENTRUN_OTLP_LOGS_ENDPOINT): every record goes there too, beside the endpoint above (the
// OTEL_ one, or the one SENTRY_DSN derives), with no header. An operator keeps Sentry's logs and traces and adds a
// collector of their own.
const SECOND = "AGENTRUN_OTLP_LOGS_ENDPOINT";
/** The OTLP exports among a collector's requests: its POSTs. Anything else on a loopback port (a local port prober's GET)
 *  was not sent by the process under test. */
const posts = (requests) => requests.filter((request) => request.method === "POST");

test("a second logs endpoint turns logs on by itself, under the same off switches; its settings are its /v1/logs with no header, under the endpoint rule", () => {
  assert.equal(logsOn({ [SECOND]: "http://127.0.0.1:4318" }), true, "the second endpoint alone");
  assert.equal(logsOn({ [SECOND]: "http://127.0.0.1:4318", OTEL_LOGS_EXPORTER: "none" }), false, "OTEL_LOGS_EXPORTER=none");
  assert.equal(logsOn({ [SECOND]: "http://127.0.0.1:4318", OTEL_SDK_DISABLED: "true" }), false, "OTEL_SDK_DISABLED");
  assert.equal(logsOn({ [SECOND]: "  " }), false, "a blank value is none");
  assert.equal(secondLogsExporterConfig({}), undefined, "unset");
  assert.deepEqual(secondLogsExporterConfig({ [SECOND]: "http://collector.example:4318/" }), { url: "http://collector.example:4318/v1/logs", headers: {} });
  assert.deepEqual(
    secondLogsExporterConfig({ [SECOND]: "https://collector.example/otlp", OTEL_EXPORTER_OTLP_HEADERS: "a=1", OTEL_EXPORTER_OTLP_LOGS_HEADERS: "b=2" }),
    { url: "https://collector.example/otlp/v1/logs", headers: {} },
    "the OTEL_ headers are the first endpoint's, never the second's",
  );
  assert.throws(() => secondLogsExporterConfig({ [SECOND]: `http://${["u", "p"].join(":")}@127.0.0.1:4318` }), /AGENTRUN_OTLP_LOGS_ENDPOINT takes no user or password/);
  assert.throws(() => secondLogsExporterConfig({ [SECOND]: "http://127.0.0.1:4318?k=v" }), /AGENTRUN_OTLP_LOGS_ENDPOINT takes no query or fragment/);
  assert.throws(() => secondLogsExporterConfig({ [SECOND]: "grpc://127.0.0.1:4317" }), /AGENTRUN_OTLP_LOGS_ENDPOINT must be http or https/);
});

test("with SENTRY_DSN and a second endpoint, every record goes to both: Sentry's with its key, the second's with no header; Sentry's logs stay on", async (t) => {
  const sentry = await collector(t);
  const second = await collector(t);
  const started = logLine("run_started", { run: "run_both_1", agent: "agt_1", kind: "agent" });
  const failed = "Runner r1: renew run_both_1: the store said no";
  const result = await child(
    { SENTRY_DSN: `http://${KEY}@127.0.0.1:${sentry.port}/42`, SENTRY_ENVIRONMENT: "staging", OTEL_SERVICE_NAME: "agentrun-runner", [SECOND]: `http://127.0.0.1:${second.port}` },
    [
      { to: "out", line: started },
      { to: "err", line: failed, level: "error", run: "run_both_1" },
    ],
  );
  assert.equal(result.code, 0, result.err.join("\n"));
  assert.equal(result.report.flushed, true, "the flush ended in time");
  assert.ok(posts(sentry.requests).length > 0, "Sentry heard the records");
  assert.ok(posts(second.requests).length > 0, "the second endpoint heard the records");
  for (const request of posts(sentry.requests)) {
    assert.equal(request.url, "/api/42/integration/otlp/v1/logs");
    assert.equal(request.headers["x-sentry-auth"], `sentry sentry_key=${KEY}`);
  }
  for (const request of posts(second.requests)) {
    assert.equal(request.url, "/v1/logs");
    assert.equal(request.headers["x-sentry-auth"], undefined, "the DSN's header never goes to the second endpoint");
    assert.ok(!JSON.stringify(request.headers).includes(KEY), "no header holds the key");
  }
  for (const sent of [records(posts(sentry.requests)), records(posts(second.requests))]) {
    assert.deepEqual(sent.map((record) => record.body.stringValue).sort(), [started, failed].sort(), "the same records at each endpoint");
    for (const record of sent) {
      assert.equal(record.resource["service.name"], "agentrun-runner");
      assert.equal(record.resource["deployment.environment.name"], "staging", "the DSN's environment on both");
    }
    assert.equal(sent.find((record) => record.body.stringValue === failed).traceId, traceIdOf("run_both_1"));
  }
  const on = result.err.filter((line) => line.startsWith("[otel] logs are on"));
  assert.deepEqual(on.sort(), [`[otel] logs are on: records export to http://127.0.0.1:${sentry.port}`, `[otel] logs are on: records export to http://127.0.0.1:${second.port}`].sort(), result.err.join("\n"));
  assert.ok(!result.err.join("\n").includes(KEY), "no key on stderr");
});

test("a second endpoint alone sends every record there with no header; an endpoint it refuses leaves logs off, said once", async (t) => {
  const second = await collector(t);
  const line = logLine("run_started", { run: "run_second_1", agent: "agt_1", kind: "agent" });
  const result = await child({ [SECOND]: `http://127.0.0.1:${second.port}` }, [{ to: "out", line }]);
  assert.equal(result.code, 0, result.err.join("\n"));
  assert.deepEqual(result.out, [line]);
  assert.deepEqual(records(posts(second.requests)).map((record) => record.body.stringValue), [line]);
  for (const request of posts(second.requests)) assert.equal(request.url, "/v1/logs");
  assert.deepEqual(result.err.filter((said) => said.startsWith("[otel]")), [`[otel] logs are on: records export to http://127.0.0.1:${second.port}`]);

  const user = ["walk-user", "dummy-otlp-pass-2222"].join(":");
  const off = await child({ [SECOND]: `http://${user}@127.0.0.1:${second.port}` }, [{ to: "out", line }]);
  assert.equal(off.code, 0, off.err.join("\n"));
  assert.deepEqual(off.out, [line]);
  assert.deepEqual(off.err.filter((said) => said.startsWith("[otel]")), [`[otel] logs are off: AGENTRUN_OTLP_LOGS_ENDPOINT takes no user or password, since the key goes to it: http://127.0.0.1:${second.port}`]);
  assert.deepEqual(off.report.loaded, [], "no OpenTelemetry module");
  assert.ok(!off.err.join("\n").includes("dummy-otlp-pass-2222"));
});

test("on: a server's line written at no level its caller says (outLine's info) reaches the collector at the level the line says, and one that says none at info", async (t) => {
  const { requests, port } = await collector(t);
  const failed = logLine("uploads_sweep_failed", { error: "disk full", level: "error" });
  const degraded = logLine("webhook", { condition: "delivery_failed", attempts: 3, level: "warn" });
  const ordinary = logLine("request", { method: "GET", path: "/v2/runs", status: 200 });
  const result = await child({ [SECOND]: `http://127.0.0.1:${port}` }, [{ to: "out", line: failed }, { to: "out", line: degraded }, { to: "out", line: ordinary }]);
  assert.equal(result.code, 0, result.err.join("\n"));
  assert.deepEqual(result.out, [failed, degraded, ordinary], "every line on stdout as written");
  const sent = records(posts(requests));
  const at = (line) => {
    const record = sent.find((each) => each.body.stringValue === line);
    return [record?.severityNumber, record?.severityText];
  };
  assert.deepEqual(at(failed), [17, "ERROR"]);
  assert.deepEqual(at(degraded), [13, "WARN"]);
  assert.deepEqual(at(ordinary), [9, "INFO"]);
});

test("a second endpoint is off while the environment names an OTLP header (the exporter sends those to every endpoint), and the first endpoint is untouched; a refused second leaves the first on", async (t) => {
  const first = await collector(t);
  const second = await collector(t);
  const line = logLine("run_started", { run: "run_headers_1", agent: "agt_1", kind: "agent" });
  for (const name of ["OTEL_EXPORTER_OTLP_HEADERS", "OTEL_EXPORTER_OTLP_LOGS_HEADERS"]) {
    const result = await child({ OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${first.port}`, [name]: `x-sentry-auth=sentry sentry_key=${KEY}`, [SECOND]: `http://127.0.0.1:${second.port}` }, [{ to: "out", line }]);
    assert.equal(result.code, 0, result.err.join("\n"));
    assert.deepEqual(result.out, [line]);
    const said = result.err.filter((line) => line.startsWith("[otel]"));
    assert.deepEqual(said, [
      `[otel] logs are off at AGENTRUN_OTLP_LOGS_ENDPOINT: it takes no header, and ${name} is set (the OTLP exporter sends the environment's headers to every endpoint)`,
      `[otel] logs are on: records export to http://127.0.0.1:${first.port}`,
    ], result.err.join("\n"));
    assert.ok(!result.err.join("\n").includes(KEY), "no header value on stderr");
  }
  assert.equal(posts(second.requests).length, 0, "the second endpoint heard nothing");
  assert.ok(posts(first.requests).length > 0 && posts(first.requests).every((request) => request.headers["x-sentry-auth"] === `sentry sentry_key=${KEY}`), "the first endpoint kept its records and its header");

  const before = posts(first.requests).length;
  const refused = await child({ OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${first.port}`, [SECOND]: "http://127.0.0.1:1?k=v" }, [{ to: "out", line }]);
  assert.equal(refused.code, 0, refused.err.join("\n"));
  assert.deepEqual(refused.err.filter((said) => said.startsWith("[otel]")), [
    "[otel] logs are off at AGENTRUN_OTLP_LOGS_ENDPOINT: AGENTRUN_OTLP_LOGS_ENDPOINT takes no query or fragment: http://127.0.0.1:1",
    `[otel] logs are on: records export to http://127.0.0.1:${first.port}`,
  ]);
  assert.ok(posts(first.requests).length > before, "the first endpoint still heard the record");
});

test("a runner's gauge and its renew keeper's start are records under a deploy's log config: the gauge at INFO with its loop delay, the keeper's ready at INFO and its error at WARN", async (t) => {
  const { requests, port } = await collector(t);
  const { gaugeLine } = await import("../dist/runner/runner-metrics.js");
  const gauge = gaugeLine("r1", 2, 4, 300 * 1024 * 1024, 41.6);
  const result = await child(
    // A deployed runner's: an OTLP endpoint and its service name, AGENTRUN_LOG and the keeper's switch unset.
    { OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}`, OTEL_SERVICE_NAME: "agentrun-runner", AGENTRUN_LOG: "", AGENTRUN_RENEW_KEEPER: "" },
    [
      { via: "gauge", line: gauge },
      { via: "keeper", runner: "r1", said: { kind: "ready" } },
      { via: "keeper", runner: "r1", said: { kind: "error", message: "the renew keeper could not open the store: refused" } },
    ],
  );
  assert.equal(result.code, 0, result.err.join("\n"));
  assert.equal(result.report.flushed, true, "the flush ended in time");
  assert.equal(result.out[0], gauge, "the gauge line is still on stdout, as written");
  const sent = records(requests).map((record) => [record.eventName, attrs(record.attributes)["agentrun.state"], record.severityText, attrs(record.attributes)]);
  assert.deepEqual(sent.map(([event, state, severity]) => [event, state, severity]), [
    ["runner_gauge", undefined, "INFO"],
    ["runner_renew_keeper", "ready", "INFO"],
    ["runner_renew_keeper", "error", "WARN"],
  ]);
  assert.deepEqual(
    [sent[0][3]["agentrun.runner"], sent[0][3]["agentrun.active"], sent[0][3]["agentrun.rss_mib"], sent[0][3]["agentrun.loop_delay_ms"]],
    ["r1", "2", 300, 42],
    "the gauge's runner, runs held, memory and loop delay",
  );
});

test("watch: a line's record counts as taken once an export that carried it succeeded; a failed export, or a record never exported, is not taken, though flush answers true; each watch is its own, and a stopped one is let go", async () => {
  const { otlpLogs } = await import("../dist/otel/logs.js");
  let answer = 0;
  const exporter = { export: (records, done) => setImmediate(() => done({ code: answer })), shutdown: async () => {} };
  const env = { OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "http://127.0.0.1:1/v1/logs" };
  const shipper = await otlpLogs(env, { exporter, log: () => {} }, {});
  assert.ok(shipper);
  const note = "agentrun-serve runner: a note";
  const first = shipper.watch(note);
  shipper.ship(note, "warn", Date.now());
  assert.equal(await shipper.flush(5_000), true);
  assert.equal(first.taken(), true);
  // One begun while the first still watches, its words' export failing: what the first saw before it began is not its.
  answer = 1;
  const beside = shipper.watch(note);
  shipper.ship(note, "warn", Date.now());
  assert.equal(await shipper.flush(5_000), true);
  assert.equal(beside.taken(), false);
  beside.stop();
  answer = 0;
  first.stop();
  // The same words again, from a later close: its record's export fails, and the first's success is not its own.
  answer = 1;
  const again = shipper.watch(note);
  shipper.ship(note, "warn", Date.now());
  assert.equal(await shipper.flush(5_000), true);
  assert.equal(again.taken(), false);
  again.stop();
  // A stopped watch is let go: a later export of its words does not reach it.
  answer = 0;
  const stopped = shipper.watch(note);
  stopped.stop();
  shipper.ship(note, "warn", Date.now());
  assert.equal(await shipper.flush(5_000), true);
  assert.equal(stopped.taken(), false);
  const never = shipper.watch("agentrun-serve runner: a note never shipped");
  assert.equal(await shipper.flush(5_000), true);
  assert.equal(never.taken(), false);
  never.stop();
});
