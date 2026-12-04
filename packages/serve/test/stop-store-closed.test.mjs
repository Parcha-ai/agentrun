// GREP-3K6: a server's stop closes its store under a request still in flight. The stop ends the request's connection
// (closeAllConnections), then closes the store, and the handler's next read meets StoreClosed. That is the server's own
// stop, not a fault: the request answers unavailable (503, retryable), never a 500, and files no Sentry issue.
// Its own file: the Sentry client is made once per process (sentry.ts clientOf), at the first fault, for the DSN then set.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { until } from "./runner-support.mjs";
import { serve, withEnv } from "./support.mjs";

const { openStore } = await import("../dist/store/open.js");
const { StoreClosed } = await import("../dist/store/store.js");
const { captureFault } = await import("../dist/sentry.js");
const { answerOf, logged } = await import("../dist/agents.js");

// A dummy key, joined apart so the source holds no DSN: never a project's.
const KEY = ["dummy", "dsn", "key", "0000"].join("");
const OTEL_NAMES = ["OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT", "OTEL_EXPORTER_OTLP_HEADERS", "OTEL_EXPORTER_OTLP_TRACES_HEADERS", "OTEL_EXPORTER_OTLP_LOGS_HEADERS", "OTEL_RESOURCE_ATTRIBUTES", "OTEL_SERVICE_NAME", "OTEL_SDK_DISABLED", "OTEL_LOGS_EXPORTER", "SENTRY_DSN", "SENTRY_ENVIRONMENT", "SENTRY_RELEASE"];

/** A Sentry on loopback: the events of every envelope, as they arrive. */
async function fakeSentry(t) {
  const bodies = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      if (req.url.startsWith("/api/42/envelope/")) bodies.push(Buffer.concat(chunks).toString());
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const events = () =>
    bodies.flatMap((body) => {
      const lines = body.split("\n").filter(Boolean).slice(1);
      const out = [];
      for (let i = 0; i + 1 < lines.length; i += 2) if (JSON.parse(lines[i]).type === "event") out.push(JSON.parse(lines[i + 1]));
      return out;
    });
  return { events, dsn: `http://${KEY}@127.0.0.1:${server.address().port}/42` };
}

test("a request a server's stop cuts, its store closed under it, is no issue: StoreClosed answers unavailable (503, retryable), never a 500", { timeout: 120_000 }, async (t) => {
  // As in production: a rollout's SIGTERM stopped the server while a GET /v2/runs was still reading.
  const sentry = await fakeSentry(t);
  withEnv(t, { SENTRY_DSN: sentry.dsn, SENTRY_ENVIRONMENT: "development", OTEL_SERVICE_NAME: "agentrun-server" }, OTEL_NAMES);
  // The server's own store, through a double: the page's read of GET /v2/runs?limit=7 (Runs.listed, that limit alone)
  // waits until the stop has closed the store, then reads the real, closed store.
  let entered;
  const reached = new Promise((resolve) => (entered = resolve));
  let closed;
  const storeClosed = new Promise((resolve) => (closed = resolve));
  let met;
  const held = async (options) => {
    const real = await openStore(options);
    const runs = new Proxy(real.runs, {
      get(target, key) {
        const inner = Reflect.get(target, key);
        if (key === "listed")
          return async (filter, ...rest) => {
            if (filter?.limit !== 7) return inner.call(target, filter, ...rest);
            entered();
            await storeClosed;
            return inner.call(target, filter, ...rest).catch((error) => {
              met = error;
              throw error;
            });
          };
        return typeof inner === "function" ? inner.bind(target) : inner;
      },
    });
    return new Proxy(real, {
      get(target, key) {
        if (key === "runs") return runs;
        if (key === "close")
          return async (...args) => {
            try {
              return await target.close(...args);
            } finally {
              closed();
            }
          };
        const inner = Reflect.get(target, key, target);
        return typeof inner === "function" ? inner.bind(target) : inner;
      },
    });
  };
  const server = await serve(t, { runner: false, openStore: held });
  const answer = server.api("GET", "/runs?limit=7", undefined, {}, { raiseCheck: false }).then((res) => res, (error) => ({ error }));
  await reached;
  await server.close();
  await until(() => met, "the request's read met the closed store");
  assert.ok(met instanceof StoreClosed, String(met));
  // The stop ended the request's socket before its store closed: its caller saw the connection go, or the 503.
  const got = await answer;
  if (!got.error) {
    assert.equal(got.status, 503, JSON.stringify(got.body));
    assert.equal(got.body.error.code, "unavailable");
  }
  // A marker issue captured after the request's fault: once it reached Sentry, any issue the request made had too.
  void captureFault(new Error("marker"), { where: "marker" });
  const events = await until(() => (sentry.events().some((each) => each.tags.where === "marker") ? sentry.events() : undefined), "the marker issue reached Sentry", 20_000);
  assert.deepEqual(events.filter((each) => each.tags.where === "request").map((each) => each.exception?.values?.[0]?.type), [], "the cut request is no issue");
  // Every answer of the server maps it the same way (agents.ts answerOf: the HTTP route's and an MCP tool call's).
  const known = answerOf(new StoreClosed());
  assert.equal(known.status, 503);
  assert.deepEqual({ code: known.body("r").error.code, retryable: known.body("r").error.retryable, retry: typeof known.body("r").error.retry_after_ms }, { code: "unavailable", retryable: true, retry: "number" });
  assert.equal(logged(new StoreClosed()), false);
});
