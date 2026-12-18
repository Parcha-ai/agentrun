import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

const script = fileURLToPath(new URL("thermometer/bridge.mjs", import.meta.url));
const computer = "cmp-cccccccccccccccc";
async function fixture(t, { holdFirstPair, slowAdmission = false } = {}) {
  const home = await mkdtemp(join(tmpdir(), "thermometer-"));
  const code = "K7PD-W3QX";
  const token = "art_" + randomBytes(32).toString("base64url");
  const requests = [], replies = [];
  let response = 202, accept = true, previous, onReport, rejectHello = false;
  const server = createServer(async (req, res) => {
    if (req.method !== "POST") return res.writeHead(405, { Allow: "POST" }).end();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body;
    try { body = JSON.parse(Buffer.concat(chunks)); }
    catch { return res.writeHead(400).end(); }
    requests.push({ method: req.method, path: req.url, auth: req.headers.authorization, body });
    if (holdFirstPair && requests.length === 1 && req.url.endsWith("/pair")) return holdFirstPair();
    if (onReport && req.url.endsWith("/events")) return onReport(res, [...ws.clients][0]);
    res.setHeader("content-type", "application/json");
    if (req.url.endsWith("/pair")) res.writeHead(201).end(JSON.stringify({ computer, token }));
    else {
      const newer = !previous || body.observed_at > previous.observed_at;
      const crossed = newer && previous?.value <= 85 && body.value > 85;
      if (newer) previous = body;
      res.writeHead(response).end(JSON.stringify({ firings: crossed ? [{ key: "accepted" }] : [] }));
    }
  });
  const ws = new WebSocketServer({
    server, path: "/v2/embedded-device/attach",
    verifyClient: slowAdmission ? (_info, accept) => setTimeout(() => accept(true), 4000) : undefined,
  });
  ws.on("connection", (client, request) => {
    client.on("error", () => {});
    if (!accept) return client.close(4401);
    client.on("message", (bytes) => replies.push(JSON.parse(bytes.toString())));
    assert.equal(request.headers.authorization, "Bearer " + token);
    assert.equal(client.protocol, "agentrun.computer.0.3");
    if (slowAdmission) {
      client.send(JSON.stringify({ id: 0, method: "hello", jsonrpc: "2.0" }));
      client.once("message", () => {
        const ready = setTimeout(() => {
          assert.equal(requests.length, 1, "no reading before admission");
          client.send(JSON.stringify({ id: 1, method: "ping", jsonrpc: "2.0" }));
        }, 9000);
        client.once("close", () => clearTimeout(ready));
      });
      return;
    }
    if (rejectHello) {
      client.send(JSON.stringify({ id: 0, method: "hello", jsonrpc: "2.0" }));
      client.once("message", () => setTimeout(() => client.close(4400), 200));
      return;
    }
    for (const [id, method] of ["hello", "ping", "wasm.run"].entries()) client.send(JSON.stringify({ id, method, jsonrpc: "2.0" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    for (const connection of ws.clients) connection.terminate();
    ws.close();
    server.closeAllConnections();
    server.close();
    await rm(home, { force: true, recursive: true });
  });
  const endpoint = `http://127.0.0.1:${server.address().port}/v2/embedded-device`;
  async function run(args, input, flags = []) {
    const child = spawn(process.execPath, [...flags, script, ...args], { env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH }, timeout: slowAdmission ? 30000 : 15000 });
    let output = "", errors = "";
    child.stdout.on("data", (chunk) => output += chunk);
    child.stderr.on("data", (chunk) => errors += chunk);
    child.stdin.on("error", () => {});
    const status = new Promise((resolve, reject) => child.once("close", resolve).once("error", reject));
    if (typeof input === "function") await input(child);
    else child.stdin.end(input);
    const exit = await status;
    for (const secret of [token, code]) assert.ok(!(output + errors).includes(secret), "pairing material must stay private");
    return { exit, output, errors };
  }
  const pair = (url = endpoint, input = code + "\n") => run(["pair", url, computer], input);
  const stream = (text, flags) => run(["stream", computer], text, flags);
  const file = join(home, ".agentrun", "thermometers", computer + ".json");
  return { endpoint, requests, replies, file, pair, stream,
    rejectHello: () => { rejectHello = true; },
    onReport: (handler) => { onReport = handler; },
    refuse: () => { accept = false; }, setResponse: (status) => response = status };
}

test("HTTP probes and missing JSON do not count as thermometer requests", async (t) => {
  const { endpoint, requests } = await fixture(t);
  for (const method of ["GET", "HEAD"]) {
    assert.equal((await fetch(new URL("/", endpoint), { method })).status, 405);
  }
  for (const body of ["", "{"]) {
    assert.equal((await fetch(endpoint + "/events", { method: "POST", body })).status, 400);
  }
  assert.equal(requests.length, 0);
});

test("thermometer CLI pairs once, advertises only events and sends typed readings in order", async (t) => {
  const { requests, replies, file, pair, stream } = await fixture(t);
  const paired = await pair();
  assert.equal(paired.exit, 0, paired.errors);
  assert.equal(requests[0].auth, undefined);
  const hello = requests[0].body.hello;
  assert.deepEqual(hello.groups, ["events"]);
  assert.deepEqual(hello.features, { "events.temperature_f": true });
  assert.equal(hello.os, process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : process.platform);
  assert.equal(hello.arch, process.arch);
  if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.ok(!("code" in JSON.parse(await readFile(file, "utf8"))));
  assert.notEqual((await pair()).exit, 0);
  assert.equal(requests.length, 1, "an existing pairing is never replaced");
  const from = Date.now();
  const result = await stream("84\n85\n86\n87\n85\n86\n");
  assert.equal(result.exit, 0, result.errors);
  const reports = requests.slice(1);
  assert.deepEqual(reports.map(({ body }) => body.value), [84, 85, 86, 87, 85, 86]);
  assert.equal(new Set(reports.map(({ body }) => body.id)).size, 6);
  for (const { method, path, auth, body } of reports) {
    assert.equal(method, "POST");
    assert.equal(path, "/v2/embedded-device/events");
    assert.match(auth, /^Bearer art_/);
    assert.deepEqual(Object.keys(body).sort(), ["id", "metric", "observed_at", "type", "unit", "value"]);
    assert.match(body.id, /^[a-f0-9]{32}$/);
    assert.equal(body.metric, "temperature");
    assert.equal(body.type, "sensor.reading");
    assert.equal(body.unit, "F");
    assert.ok(body.observed_at >= from && body.observed_at <= Date.now());
  }
  assert.deepEqual(result.output.trim().split("\n").map((line) => JSON.parse(line).firings), [0, 0, 1, 0, 0, 1]);
  assert.deepEqual(replies[0].result, hello);
  assert.deepEqual(replies[1].result, {});
  assert.equal(replies[2].error.code, -32601);
});

test("interrupting the pairing prompt leaves the code and local reservation available", async (t) => {
  const { pair, requests } = await fixture(t);
  await pair(undefined, async child => {
    const [prompt] = await once(child.stderr, "data");
    assert.match(String(prompt), /Pairing code/);
    child.kill("SIGTERM");
  });
  assert.equal(requests.length, 0);
  assert.equal((await pair()).exit, 0);
  assert.equal(requests.length, 1);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  test(`interrupting a pending pairing with ${signal} frees the local reservation`, { skip: process.platform === "win32" }, async (t) => {
    const received = Promise.withResolvers();
    const { pair, requests, file } = await fixture(t, { holdFirstPair: received.resolve });
    const result = await pair(undefined, async child => {
      child.stdin.end("K7PD-W3QX\n");
      child.once("exit", () => received.reject(new Error("no pairing request")));
      await received.promise;
      child.kill(signal);
    });
    assert.notEqual(result.exit, 0);
    await assert.rejects(stat(file), { code: "ENOENT" });
    assert.match(result.errors, /code may have been used/i);
    assert.equal(requests.length, 1);
    assert.equal((await pair(undefined, "W3QX-K7PD\n")).exit, 0);
    assert.equal(requests.length, 2);
  });
}

test("buffered readings retain their arrival time when the previous POST is slow", async (t) => {
  const { pair, stream, requests } = await fixture(t);
  assert.equal((await pair()).exit, 0);
  const clock = `
    const send = globalThis.fetch;
    let tick = Date.now();
    Date.now = () => tick++;
    globalThis.fetch = async (...args) => {
      const response = await send(...args);
      tick += 11000;
      return response;
    };
  `;
  const result = await stream("85\n86\n", ["--import", "data:text/javascript," + encodeURIComponent(clock)]);
  assert.equal(result.exit, 0, result.errors);
  const [before, after] = requests.slice(1).map(({ body }) => body.observed_at);
  assert.ok(after > before && after - before < 11000);
  const stale = await stream("84\n86\n", ["--import", "data:text/javascript," + encodeURIComponent(clock.replace("11000", "121000"))]);
  assert.equal(stale.exit, 1);
  assert.match(stale.errors, /expired/);
  assert.equal(requests.length, 4, "an expired second reading must not reach the receiver");
  const rollback = await stream("84\n86\n", ["--import", "data:text/javascript," + encodeURIComponent(clock.replace("11000", "-100"))]);
  assert.equal(rollback.exit, 1);
  assert.match(rollback.errors, /backwards/);
  assert.equal(requests.length, 5);
});

test("a clock rollback between streams stops before sending an older reading", async (t) => {
  const { pair, stream, requests } = await fixture(t);
  assert.equal((await pair()).exit, 0);
  assert.equal((await stream("84\n")).exit, 0);
  const before = requests[1].body.observed_at;
  const clock = "Date.now = () => " + (before - 1000);
  const stopped = await stream("86\n", ["--import", "data:text/javascript," + encodeURIComponent(clock)]);
  assert.equal(stopped.exit, 1);
  assert.match(stopped.errors, /backwards/);
  assert.equal(requests.length, 2);
  const fresh = await stream("86\n");
  assert.equal(fresh.exit, 0);
  assert.equal(JSON.parse(fresh.output).firings, 1);
  assert.equal(requests.length, 3);
});

test("readings in the same clock tick still cross the threshold", async (t) => {
  const { pair, stream, requests } = await fixture(t);
  assert.equal((await pair()).exit, 0);
  const clock = "const start = Date.now(); let tick = 0; Date.now = () => start + Math.floor(tick++ / 3);";
  const result = await stream("85\n86\n", ["--import", "data:text/javascript," + encodeURIComponent(clock)]);
  assert.equal(result.exit, 0, result.errors);
  assert.ok(requests[2].body.observed_at > requests[1].body.observed_at);
  assert.deepEqual(result.output.trim().split("\n").map((line) => JSON.parse(line).firings), [0, 1]);
});

test("the bridge stops on rejection and never replays an uncertain reading", async (t) => {
  const { requests, pair, stream, setResponse } = await fixture(t);
  for (const base of ["http://device.example", "https://device.example/path", "https://device.example?extra=1"]) assert.notEqual((await pair(base)).exit, 0);
  assert.equal(requests.length, 0);
  assert.equal((await pair()).exit, 0);
  for (const bad of ["", "0x50", "nan", "Infinity", "20c", "-101", "251", "1 2"]) {
    assert.notEqual((await stream(bad + "\n")).exit, 0);
    assert.equal(requests.length, 1);
  }
  setResponse(503);
  const failed = await stream("86.25\n90\n");
  assert.notEqual(failed.exit, 0);
  assert.match(failed.errors, /503/);
  assert.equal(requests.length, 2);
});


test("a disconnected sensor sends no data on its closed pairing", async (t) => {
  const { pair, stream, requests, refuse } = await fixture(t);
  assert.equal((await pair()).exit, 0);
  refuse();
  const failed = await stream("89\n");
  assert.equal(failed.exit, 1);
  assert.match(failed.errors, /disconnected/);
  assert.equal(requests.length, 1);
});

test("the bridge waits for admission after hello before forwarding its first reading", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.pair()).exit, 0);
  f.rejectHello();
  const result = await f.stream("86\n");
  assert.equal(f.requests.length, 1, "only the pairing was posted");
  assert.equal(result.exit, 1);
  assert.equal(result.output, "");
  assert.doesNotMatch(result.errors, /Bridge online/);
});

test("a four-second upgrade leaves time for a nine-second admission wait", async (t) => {
  const f = await fixture(t, { slowAdmission: true });
  assert.equal((await f.pair()).exit, 0);
  const result = await f.stream("86\n");
  assert.equal(result.exit, 0, result.errors);
  assert.equal(f.requests.length, 2);
  assert.deepEqual(JSON.parse(result.output), { value: 86, unit: "F", firings: 0 });
});

test("a disconnected bridge aborts the pending POST and prints no delivery", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.pair()).exit, 0);
  let aborted = false;
  f.onReport((res, socket) => {
    const timer = setTimeout(() => res.end('{"firings":[]}'), 1500);
    res.on("close", () => { clearTimeout(timer); aborted = !res.writableEnded; });
    socket.close(4401);
  });
  const result = await f.stream("86\n88\n");
  assert.equal(result.exit, 1);
  assert.equal(result.output, "");
  assert.equal(f.requests.length, 2, "one pairing and one in-flight reading only");
  assert.ok(aborted);
  assert.match(result.errors, /Device disconnected/);
});
