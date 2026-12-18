// GREP-3KW: a client hangs up while it still sends a request's body. Node ends the request with `Error: aborted`
// (ECONNRESET) from abortIncoming, and every body reader of the server meets it: POST /v2/files sent in one call
// (Uploads.take), PUT /v2/files/{file_id} (Uploads.receive), and a JSON route (bodyOf). Nobody is left to answer and
// nothing was kept, so it is no fault: no stack on standard error, no Sentry issue, no 500, no file. One request log line
// says the client closed it.
// Its own file: the Sentry client is made once per process (sentry.ts clientOf), at the first fault, for the DSN then set.
import assert from "node:assert/strict";
import { createServer, ServerResponse } from "node:http";
import { connect } from "node:net";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { until } from "./runner-support.mjs";
import { agent, FAUX, serve, withEnv } from "./support.mjs";

const { captureFault } = await import("../dist/sentry.js");
const { clientGone } = await import("../dist/agents.js");

// A dummy key, joined apart so the source holds no DSN: never a project's.
const KEY = ["dummy", "dsn", "key", "0000"].join("");
const OTEL_NAMES = ["OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT", "OTEL_EXPORTER_OTLP_HEADERS", "OTEL_EXPORTER_OTLP_TRACES_HEADERS", "OTEL_EXPORTER_OTLP_LOGS_HEADERS", "OTEL_RESOURCE_ATTRIBUTES", "OTEL_SERVICE_NAME", "OTEL_SDK_DISABLED", "OTEL_LOGS_EXPORTER", "SENTRY_DSN", "SENTRY_ENVIRONMENT", "SENTRY_RELEASE", "AGENTRUN_LOG"];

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

/** What the server writes to standard error while the test runs. */
function stderrOf(t) {
  const said = [];
  const write = process.stderr.write;
  process.stderr.write = function (chunk, ...rest) {
    said.push(String(chunk));
    return write.call(process.stderr, chunk, ...rest);
  };
  t.after(() => void (process.stderr.write = write));
  return said;
}

/** Every answer the server's responses begin while the test runs (ServerResponse.writeHead): its request's method and
 *  path and its status. A hung-up request must begin none: an answer written to its closed socket is the old 500. */
function answersOf(t) {
  const began = [];
  const writeHead = ServerResponse.prototype.writeHead;
  ServerResponse.prototype.writeHead = function (status, ...rest) {
    began.push({ method: this.req?.method, path: (this.req?.url ?? "").split("?")[0], status });
    return writeHead.call(this, status, ...rest);
  };
  t.after(() => void (ServerResponse.prototype.writeHead = writeHead));
  return began;
}

/** A request to the server at `port` that declares a `declared`-byte body, sends `sent` of it, waits for `ready`, then
 *  hangs up: the socket closed with nothing more sent, as a client whose network went or whose process ended. Resolves
 *  with whatever the server wrote back, which should be nothing. */
async function hangUp(port, { method, path, headers, declared, sent, ready }) {
  const socket = connect(port, "127.0.0.1");
  const back = [];
  socket.on("data", (chunk) => back.push(chunk));
  socket.on("error", () => undefined);
  await new Promise((resolve) => socket.once("connect", resolve));
  const head = [`${method} ${path} HTTP/1.1`, `host: 127.0.0.1:${port}`, `content-length: ${declared}`, ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`), "", ""].join("\r\n");
  socket.write(head);
  socket.write(sent);
  await ready();
  const closed = new Promise((resolve) => socket.once("close", resolve));
  socket.destroy();
  await closed;
  return Buffer.concat(back).toString();
}

/** The names under `dir`, none when it is not there. */
const namesIn = (dir) => readdir(dir).catch(() => []);

test("a client that hangs up mid-body is no fault: no stack, no Sentry issue, no 500, no file; one request line says the client closed it", { timeout: 120_000 }, async (t) => {
  const sentry = await fakeSentry(t);
  withEnv(t, { SENTRY_DSN: sentry.dsn, SENTRY_ENVIRONMENT: "development", OTEL_SERVICE_NAME: "agentrun-server" }, OTEL_NAMES);
  const said = stderrOf(t);
  const began = answersOf(t);
  const lines = [];
  const server = await serve(t, { runner: false, log: (line) => lines.push(line) });
  const auth = { authorization: `Bearer ${server.token}` };
  const uploads = join(server.data, "files");
  const closedLines = (path) => lines.filter((line) => / event=request /.test(line) && line.includes(` path=${path} `) && / closed=client\b/.test(line));

  // POST /v2/files?path=x.bin, the file sent in one call (Uploads.take): its bytes reach their temp file, then the client goes.
  const one = await hangUp(server.port, {
    method: "POST",
    path: "/v2/files?path=x.bin",
    headers: { ...auth, "content-type": "application/octet-stream" },
    declared: 1_000_000,
    sent: Buffer.alloc(4096, 1),
    ready: () => until(async () => (await namesIn(uploads)).some((name) => name.startsWith(".incoming.")) || undefined, "the upload's temp file was opened"),
  });
  assert.equal(one, "", "nothing is written to a client that went");
  await until(() => closedLines("/v2/files").length === 1 || undefined, "the request line of the hung-up upload");
  // The line says the client went; the upload's cleanup ends on its own time.
  await until(async () => (await namesIn(uploads)).length === 0 || undefined, "no file and no temp file is left");

  // PUT /v2/files/{file_id}, a reserved file's bytes (Uploads.receive): the file stays pending, its temp file gone.
  const made = await server.api("POST", "/files", { path: "y.bin", size_bytes: 1_000_000 });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const id = made.body.file.file_id;
  const put = await hangUp(server.port, {
    method: "PUT",
    path: `/v2/files/${id}`,
    headers: { ...auth, "content-type": "application/octet-stream" },
    declared: 1_000_000,
    sent: Buffer.alloc(4096, 2),
    ready: () => until(async () => (await namesIn(join(uploads, id))).some((name) => name.startsWith("bytes.")) || undefined, "the PUT's temp file was opened"),
  });
  assert.equal(put, "");
  await until(() => closedLines(`/v2/files/${id}`).length === 1 || undefined, "the request line of the hung-up PUT");
  await until(async () => (await namesIn(join(uploads, id))).every((name) => name === "file.json") || undefined, "no bytes and no temp file is left");
  const pending = await server.api("GET", `/files/${id}`);
  assert.equal(pending.body.status, "pending", JSON.stringify(pending.body));

  // A JSON route (bodyOf): POST /v2/agents, half its body sent.
  const json = await hangUp(server.port, {
    method: "POST",
    path: "/v2/agents",
    headers: { ...auth, "content-type": "application/json" },
    declared: 10_000,
    sent: Buffer.from('{"name":"half'),
    ready: () => new Promise((resolve) => setTimeout(resolve, 100)),
  });
  assert.equal(json, "");
  await until(() => closedLines("/v2/agents").length === 1 || undefined, "the request line of the hung-up JSON request");

  // The server began no answer to any of them, after its body reader met the hang-up or before.
  const cut = new Set(["POST /v2/files", `PUT /v2/files/${id}`, "POST /v2/agents"]);
  assert.deepEqual(
    began.filter((each) => cut.has(`${each.method} ${each.path}`)).map((each) => `${each.method} ${each.path} ${each.status}`),
    ["POST /v2/files 201"],
    "only the reservation's answer: none begun to a client that went",
  );

  const listed = await server.api("GET", "/files");
  assert.deepEqual(listed.body.files.map((file) => file.path), ["y.bin"], "only the reserved file is listed");

  // A marker issue captured after the requests' faults: once it reached Sentry, any issue a request made had too.
  void captureFault(new Error("marker"), { where: "marker" });
  const events = await until(() => (sentry.events().some((each) => each.tags.where === "marker") ? sentry.events() : undefined), "the marker issue reached Sentry", 20_000);
  assert.deepEqual(events.filter((each) => each.tags.where === "request").map((each) => each.exception?.values?.[0]?.value), [], "a hung-up request is no issue");
  assert.deepEqual(said.filter((line) => line.startsWith("agentrun-serve: ") && /aborted|ECONNRESET/.test(line)), [], "no stack on standard error");
});

test("a client that leaves while it waits for its answer has one request line, with how long it waited; one answered, or one cut by the server's stop, has no such line", { timeout: 60_000 }, async (t) => {
  const lines = [];
  const server = await serve(t, { runner: false, faux: FAUX, log: (line) => lines.push(line) });
  assert.equal((await server.api("POST", "/agents", agent("waits"))).status, 201);
  const { body: run } = await server.api("POST", "/agents/waits/runs", { input: { content: "Hi" } });
  const path = `/v2/runs/${run.run_id}/timeline`;
  const page = await server.api("GET", `/runs/${run.run_id}/timeline`);
  assert.equal(page.status, 200, JSON.stringify(page.body));
  // No runner takes the run, so a page past its last row waits.
  const wait = (ms, signal) => fetch(`${server.url}${path}?after=${page.body.next_after}&wait_ms=${ms}`, { headers: { authorization: `Bearer ${server.token}` }, signal });
  const of = () => lines.filter((line) => / event=request /.test(line) && line.includes(` path=${path} `));
  await assert.rejects(wait(1000, AbortSignal.timeout(300)), { name: "TimeoutError" });
  await until(() => of().length === 2 || undefined, "the line of the request its client left");
  assert.match(of()[0], / status=200 ms=\d+/);
  assert.match(of()[1], / method=GET path=\S+ closed=client ms=\d+$/);
  assert.ok(Number(/ ms=(\d+)$/.exec(of()[1])[1]) >= 200, of()[1]);
  // The server's own work for it ends later: no second line.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(of().length, 2, of().join("\n"));
  const cut = wait(20_000).catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 200));
  await server.close();
  await cut;
  assert.equal(of().filter((line) => / closed=client\b/.test(line)).length, 1, "the stop's own close is no client leaving");
});

test("clientGone: only an error of a request whose body its client cut short", () => {
  const aborted = Object.assign(new Error("aborted"), { code: "ECONNRESET" });
  const premature = Object.assign(new Error("Premature close"), { code: "ERR_STREAM_PREMATURE_CLOSE" });
  assert.equal(clientGone(aborted, { readableAborted: true }), true);
  assert.equal(clientGone(premature, { readableAborted: true }), true);
  // The server's own fault while a body arrived is still a fault, and a reset of a socket the server dialed is not the
  // request's client going.
  assert.equal(clientGone(new Error("disk full"), { readableAborted: true }), false);
  assert.equal(clientGone(aborted, { readableAborted: false }), false);
});
