import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { setImmediate as turn } from "node:timers/promises";

const exporterName = "@opentelemetry/exporter-trace-otlp-http";
const tracerUrl = new URL("../../dist/otel/tracer.js", import.meta.url).href;
const imports = [];
export const exporterLoading = Promise.withResolvers();
export const exporterAllowed = Promise.withResolvers();
const exportStarted = Promise.withResolvers();
const exportFinished = Promise.withResolvers();
const calls = [];
let mode;
let releaseExport;
const redirected = `data:text/javascript,${encodeURIComponent(`
  import { exporterAllowed, exporterLoading, interceptedExporter } from ${JSON.stringify(import.meta.url)};
  const { OTLPTraceExporter: RealExporter } = await import(${JSON.stringify(import.meta.resolve(exporterName))});
  exporterLoading.resolve();
  await exporterAllowed.promise;
  export const OTLPTraceExporter = interceptedExporter(RealExporter);
`)}`;

registerHooks({ resolve(name, context, next) {
  if (context.parentURL === tracerUrl && name.startsWith("@opentelemetry/")) {
    imports.push(name);
    if (name === exporterName) return { url: redirected, shortCircuit: true };
  }
  return next(name, context);
} });

export function interceptedExporter(RealExporter) {
  return class {
    constructor(config) {
      calls.push(["construct", config]);
      if (mode === "failed") throw new Error("fixture SDK startup failed");
      const real = new RealExporter(config);
      this.shutdown = () => real.shutdown();
      this.export = (spans, done) => {
        calls.push(["export", spans.map((span) => span.name)]);
        if (mode === "flush-bound") {
          releaseExport = () => done({ code: 0 });
          exportStarted.resolve();
        } else real.export(spans, (result) => {
          done(result);
          exportFinished.resolve();
        });
      };
    }
  };
}

const now = 1_785_000_000_000;
function runSpan(handle) {
  const run = handle.open({ startedAt: now - 10 });
  run.known({ runId: "fixture-run", harness: "faux" });
  return run.end();
}
function requestSpan(request, id) {
  request.served({ method: "GET", operation: "listRuns", route: "/v2/runs", status: 503, startedAt: now - 5, endedAt: now, requestId: id });
}

async function checkFlushBound(flushTraces, handle) {
  await runSpan(handle);
  const originals = { setTimeout, clearTimeout };
  const timers = new Set();
  globalThis.setTimeout = (fn, delay, ...args) => {
    if (delay !== 3000) return originals.setTimeout(fn, delay, ...args);
    const timer = { fire: () => { calls.push(["deadline", delay]); fn(...args); } };
    timers.add(timer);
    return timer;
  };
  globalThis.clearTimeout = (timer) => { if (!timers.delete(timer)) originals.clearTimeout(timer); };
  try {
    let finished = false;
    const flush = flushTraces().then(() => { finished = true; });
    await exportStarted.promise;
    assert.equal(finished, false, "close is still waiting on the export");
    assert.equal(timers.size, 1, "close armed the 3000 ms flush deadline");
    [...timers][0].fire();
    await flush;
    assert.equal(timers.size, 0, "close cleared its timer");
  } finally {
    releaseExport?.();
    Object.assign(globalThis, originals);
  }
}

export async function characterize(scenario) {
  mode = scenario;
  const lines = [];
  const bytes = [];
  const ids = new Map();
  const normalizeIds = (body) => body.replace(/("(?:traceId|spanId|parentSpanId)":")([0-9a-f]+)"/g, (_, field, id) => {
    if (!ids.has(id)) ids.set(id, `id-${ids.size + 1}`);
    return `${field}${ids.get(id)}"`;
  });
  const collector = createServer(async (req, res) => {
    if (req.method !== "POST" || (req.url !== "/v1/traces" && req.url !== "/other")) {
      res.writeHead(404).end();
      return;
    }
    assert.equal(req.url, "/v1/traces", "the second caller's endpoint never takes over");
    assert.equal(req.headers["x-otel-fixture"], "fixture-first", "the exporter sends the first caller's header");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    bytes.push(normalizeIds(Buffer.concat(chunks).toString()));
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  collector.listen(0, "127.0.0.1");
  await once(collector, "listening");
  const { port } = collector.address();
  const env = { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${port}/v1/traces`, OTEL_EXPORTER_OTLP_TRACES_HEADERS: "x-otel-fixture=fixture-first", OTEL_SERVICE_NAME: "first" };
  const second = { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${port}/other`, OTEL_EXPORTER_OTLP_TRACES_HEADERS: "x-otel-fixture=fixture-second", OTEL_SERVICE_NAME: "second" };
  const before = new Set(process.listeners("beforeExit"));
  const added = () => process.listeners("beforeExit").filter((fn) => !before.has(fn));
  const oldWarn = console.warn;
  const oldNow = Date.now;
  console.warn = (line) => lines.push(line);
  Date.now = () => now;
  try {
    const { flushTraces, genAiTracing } = await import(tracerUrl);
    const { requestSpans } = await import(new URL("../../dist/otel/request-spans.js", import.meta.url));
    if (scenario === "off") {
      assert.equal(await genAiTracing({}), undefined);
      assert.equal(await requestSpans({ ...env, OTEL_SDK_DISABLED: "true" }), undefined);
      await flushTraces();
      assert.deepEqual(imports, [], "off reads did not import any SDK module");
      assert.deepEqual(added(), []);
    }
    if (scenario === "isolated") {
      const fake = { export(spans, done) { calls.push(["isolated", spans.map((span) => span.name)]); done({ code: 0 }); }, async shutdown() {} };
      await runSpan(await genAiTracing(second, { exporter: fake, log: (line) => lines.push(line) }));
      await flushTraces();
      assert.deepEqual(added(), [], "isolated tracing registered no process shutdown");
      assert.equal(imports.includes(exporterName), false, "only the supplied exporter was used");
    }
    if (scenario === "refused") {
      assert.equal(await genAiTracing({ ...env, OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT}#fixture` }), undefined);
      assert.equal(await requestSpans(second), undefined);
      await flushTraces();
      assert.deepEqual(imports, [], "the refused endpoint never imported the SDK");
      assert.equal(lines.length, 1, "the refusal was logged once");
      assert.match(lines[0], /\[otel\] tracing is off:/);
    } else {
      const requestFirst = scenario === "request-first";
      const first = requestFirst ? requestSpans(env) : genAiTracing(env);
      const started = await Promise.race([exporterLoading.promise.then(() => true), first.then(() => false)]);
      assert.equal(started, true, "the first enabled reader starts the process exporter");
      const run = requestFirst ? genAiTracing(second) : first;
      const request = requestFirst ? first : requestSpans(second);
      const closed = flushTraces();
      const watch = (label, promise) => promise.then((value) => { calls.push([label]); return value; });
      const answers = Promise.all([watch("run ready", run), watch("request ready", request), watch("close ready", closed)]);
      assert.equal(genAiTracing(second), run, "enabled run readers share the pending promise");
      await turn();
      assert.equal(calls.some(([label]) => label.endsWith(" ready")), false, "run, request and close are waiting for initialization");
      exporterAllowed.resolve();
      const [handle, requests] = await answers;
      assert.equal(calls.filter(([label]) => label === "construct").length, 1, "exactly one process exporter was built");
      assert.deepEqual(calls.find(([label]) => label === "construct")[1], { url: env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, headers: { "x-otel-fixture": "fixture-first" } });
      if (scenario === "failed") {
        assert.equal(handle, undefined);
        assert.equal(requests, undefined);
        assert.equal(await genAiTracing(second), undefined, "the failure stays cached");
        assert.deepEqual(lines, ["[otel] tracing is off: the OpenTelemetry SDK did not start: fixture SDK startup failed"]);
      } else {
        assert.ok(requests, "the pending request received the first provider's tracer");
        assert.deepEqual(Object.keys(handle), ["content", "flush", "open"]);
        assert.deepEqual(Reflect.ownKeys(handle), ["content", "flush", "open"]);
        assert.deepEqual({ ...handle }, { content: false, flush: handle.flush, open: handle.open });
        assert.equal(added().length, 1, "register one process shutdown handler");
        if (scenario === "flush-bound") await checkFlushBound(flushTraces, handle);
        else {
          await runSpan(handle);
          requestSpan(requests, "first-request");
          if (requestFirst) {
            added()[0]();
            await exportFinished.promise;
          } else await flushTraces();
          assert.equal(bytes.length, 1, "one batch on the first endpoint");
          const spans = JSON.parse(bytes[0]).resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans));
          assert.deepEqual(spans.map((span) => span.name), ["invoke_agent", "GET /v2/runs"]);
        }
      }
    }
    console.log(JSON.stringify({ scenario, calls, imports, lines, bytes }).replaceAll(`127.0.0.1:${port}`, "127.0.0.1:<port>"));
  } finally {
    for (const listener of added()) process.removeListener("beforeExit", listener);
    Date.now = oldNow;
    console.warn = oldWarn;
    collector.closeAllConnections();
    await new Promise((resolve) => collector.close(resolve));
  }
}
