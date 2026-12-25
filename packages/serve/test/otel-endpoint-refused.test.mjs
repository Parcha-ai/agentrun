// A server whose OTLP endpoint carries a user, a password, a query or a fragment: the rule of a URL a key goes to
// (keyBase) refuses it, so tracing is off for it. The server starts, a run runs to its end, nothing is sent to the
// endpoint, and the runner's start says once that tracing is off and why, with the variable and the endpoint's origin
// alone. Its own file: a process makes its tracing once (genAiTracing), and the serve test in otel-agent-name.test.mjs
// makes it on.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, request } from "node:http";
import { test } from "node:test";
import { until } from "./runner-support.mjs";
import { agent, follow, serve, whenFree, withEnv } from "./support.mjs";

const { flushTraces } = await import("../dist/otel/tracer.js");

// Dummies, the user and password joined apart, so the source holds no URL with a credential in it.
const USER = "walk-user";
const PASS = "dummy-otlp-pass-0000";
const KEY = "dummy-otlp-key-0000";
const USERINFO = [USER, PASS].join(":");
const BASIC_TOKEN = Buffer.from(USERINFO).toString("base64");
const FRAGMENT = "dummy-fragment-0000-1111";

function belongsToEndpoint(req, own) {
  const rawUrl = req.url ?? "/";
  try {
    const url = new URL(rawUrl, "http://127.0.0.1");
    if (url.pathname === own.path || url.pathname === own.route || url.pathname.startsWith(`${own.route}/`)) return true;
    if (url.searchParams.get("api_key") === own.queryKey) return true;
    if (url.username === USER && url.password === PASS) return true;
  } catch {
    if (rawUrl.includes(own.route) || rawUrl.includes(`api_key=${own.queryKey}`)) return true;
  }
  const auth = req.headers.authorization;
  if (typeof auth === "string") {
    const match = /^basic\s+(\S+)$/i.exec(auth.trim());
    if (match !== null && match[1] === own.basicToken) return true;
  }
  return false;
}

async function startCollector(t, own) {
  let ownRequests = 0;
  let totalRequests = 0;
  const server = createServer((req, res) => {
    totalRequests++;
    if (belongsToEndpoint(req, own)) ownRequests++;
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return {
    port: server.address().port,
    ownRequests: () => ownRequests,
    totalRequests: () => totalRequests,
  };
}

function post(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port, path, method: "POST", headers: { "content-type": "application/json", ...headers } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end("{}");
  });
}

test("the collector ignores foreign requests on the same port and counts any request carrying this test's path, query or sign-in", async (t) => {
  const route = `/refused-${randomUUID()}`;
  const path = `${route}/v1/traces`;
  const own = { route, path, queryKey: KEY, basicToken: BASIC_TOKEN };
  const collector = await startCollector(t, own);

  // Foreign requests that could arrive on a reused ephemeral port from another test's exporter.
  assert.equal(await post(collector.port, "/v1/traces"), 200);
  assert.equal(await post(collector.port, "/v1/logs"), 200);
  assert.equal(await post(collector.port, "/v1/traces?api_key=other-key"), 200);
  assert.equal(await post(collector.port, "/v1/traces", { authorization: `Basic ${Buffer.from("other:pass").toString("base64")}` }), 200);
  assert.equal(collector.totalRequests(), 4);
  assert.equal(collector.ownRequests(), 0, "foreign requests do not count");

  // Any request carrying this test's path, query, or sign-in must count.
  assert.equal(await post(collector.port, path), 200);
  assert.equal(collector.ownRequests(), 1, "own path counts");
  assert.equal(await post(collector.port, `/v1/traces?api_key=${KEY}`), 200);
  assert.equal(collector.ownRequests(), 2, "own query counts");
  assert.equal(await post(collector.port, "/v1/traces", { authorization: `Basic ${BASIC_TOKEN}` }), 200);
  assert.equal(collector.ownRequests(), 3, "own sign-in counts");
});

test("a server whose OTLP endpoint holds a user, a password, a query and a fragment starts and runs: tracing is off, nothing reaches the endpoint, and its start says once why, with no part of the endpoint past its origin", { timeout: 120_000 }, async (t) => {
  // A collector on loopback that counts only requests belonging to this test's own endpoint.
  const route = `/refused-${randomUUID()}`;
  const path = `${route}/v1/traces`;
  const collector = await startCollector(t, { route, path, queryKey: KEY, basicToken: BASIC_TOKEN });
  const port = collector.port;
  withEnv(t, { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `http://${USERINFO}@127.0.0.1:${port}${path}?api_key=${KEY}#${FRAGMENT}` }, ["OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_HEADERS", "OTEL_EXPORTER_OTLP_TRACES_HEADERS", "OTEL_SDK_DISABLED", "OTEL_TRACES_SAMPLER"]);
  // The tracer's lines go to the console's warnings: every one said from the server's start on.
  const said = [];
  const warn = console.warn;
  console.warn = (...args) => {
    said.push(args.join(" "));
    warn(...args);
  };
  t.after(() => (console.warn = warn));
  const server = await serve(t);
  const made = await whenFree(() => server.api("POST", "/agents", agent("agt-refused-1", { name: "billing-helper" })));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const agentId = made.body.id ?? made.body.agent?.id ?? "agt-refused-1";
  const run = await whenFree(() => server.api("POST", `/agents/${agentId}/runs`, { input: { content: "Hello." } }));
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const { last } = await follow(server.api, run.body.run_id, ["completed", "failed"], { deadlineMs: 60_000 });
  assert.equal(last.status, "completed", "the run runs to its end with tracing off");
  await until(async () => (await server.store.runs.get(run.body.run_id)).runner === null, "the run's claim was released", 20_000);
  // Foreign OTLP requests hitting the same ephemeral port (as from another test's exporter after port reuse).
  assert.equal(await post(port, "/v1/traces"), 200);
  assert.equal(await post(port, "/v1/logs"), 200);
  await flushTraces();
  assert.ok(collector.totalRequests() >= 2, "foreign requests reached the collector");
  assert.equal(collector.ownRequests(), 0, "nothing was sent to the endpoint");
  const otel = said.filter((line) => line.startsWith("[otel]"));
  assert.deepEqual(otel, [`[otel] tracing is off: OTEL_EXPORTER_OTLP_TRACES_ENDPOINT takes no user or password, since the key goes to it: http://127.0.0.1:${port}`], "one line: off, and why");
  assert.ok(said.every((line) => ![USER, PASS, KEY, FRAGMENT, route, path, "/v1/traces"].some((value) => line.includes(value))), `no line holds a part of the endpoint past its origin: ${JSON.stringify(said)}`);
});
