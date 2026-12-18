// Drive the HTTP and upgrade listeners installed by the server. Only the configured name changes in the non-loopback
// case. Every connection here goes to the test's own loopback socket.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { createServer, request } from "node:http";
import { test } from "node:test";
import { serve, serverLog } from "./support.mjs";

const earlier = "before.example.com";
const current = "https://now.example.com";
const marker = "private-query-for-host-test";
const requestId = "host-check-17";
const digest = (text) => createHash("sha256").update(text).digest("hex");
const movedMessage = "unexpected Host header: this server's public address changed to " + current + " (AGENTRUN_PUBLIC_URL); send requests there";
const movedDigest = "18365b7ef7ed1ba7f3d004f024ef6128e984853328294dad7f5540a0a78f7f47";
const ordinaryDigest = "21c8495187a3e828a4c0efd1b51c806f658e97281c78e0612c01655294960d95";
const cspDigest = "41016a0036df4ed7e3a5c82f9084e59c48b20d63d4b885ca43398e3328de2eba";

async function site(t, options = {}) {
  const stderr = serverLog(t);
  const lines = [];
  const warn = (error) => lines.push(error.message);
  process.on("warning", warn);
  t.after(() => process.off("warning", warn));
  const log = (line) => lines.push(line);
  const first = await serve(t, { runner: false, publicUrl: "https://" + earlier, log });
  await first.stop();

  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  t.after(() => {
    if (listener.listening) listener.close();
  });
  const { port } = await serve(t, { runner: false, data: first.data, publicUrl: current, log, listener, ...options });
  t.after(() => {
    assert.ok(!lines.join("\n").includes(marker));
    assert.ok(!stderr.text().includes(marker));
  });
  return { port, listener };
}

// Keep the order, duplicates and values of all headers written by the application.
function exchange(port, { method = "GET", path = "/", host = earlier, accept = "text/html", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({
      host: "127.0.0.1", port, path, method,
      headers: { host, accept, "x-request-id": requestId, ...headers },
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.once("error", reject);
      res.once("end", () => {
        const fields = [];
        for (let i = 0; i < res.rawHeaders.length; i += 2) {
          const key = res.rawHeaders[i].toLowerCase();
          if (["date", "connection", "keep-alive", "transfer-encoding"].includes(key)) continue;
          fields.push([key, res.rawHeaders[i + 1]]);
        }
        resolve({ status: res.statusCode, fields, body: Buffer.concat(chunks) });
      });
    });
    req.once("error", reject);
    req.end();
  });
}

async function read(port, options) {
  const reply = await exchange(port, options).catch((error) => {
    assert.ok(!error.message.includes(marker));
    throw error;
  });
  assert.ok(!reply.body.includes(marker));
  assert.ok(!JSON.stringify(reply.fields).includes(marker));
  return reply;
}

function pageFields(reply) {
  const [id, csp, sniff, referrer, cache, ...rest] = reply.fields;
  assert.deepEqual(id, ["x-request-id", requestId]);
  assert.equal(csp[0], "content-security-policy");
  assert.equal(digest(csp[1]), cspDigest);
  assert.deepEqual(sniff, ["x-content-type-options", "nosniff"]);
  assert.deepEqual(referrer, ["referrer-policy", "no-referrer"]);
  assert.deepEqual(cache, ["cache-control", "no-store"]);
  return rest;
}

function redirect(reply) {
  assert.equal(reply.status, 308);
  assert.deepEqual(pageFields(reply), [
    ["location", current + "/"],
    ["content-length", "0"],
  ]);
  assert.equal(reply.body.length, 0);
}

function refusedPage(reply, expected, port) {
  assert.equal(reply.status, 403);
  assert.deepEqual(pageFields(reply), [
    ["content-type", "text/html; charset=utf-8"],
    ["content-length", String(reply.body.length)],
  ]);
  const text = reply.body.toString("utf8");
  const stable = port === undefined ? text : text.replaceAll(String(port), "<port>");
  assert.equal(digest(stable), expected);
}

function refusedJson(reply, message) {
  assert.equal(reply.status, 403);
  assert.deepEqual(reply.fields, [
    ["x-request-id", requestId],
    ["content-type", "application/json"],
    ["cache-control", "no-store"],
    ["x-content-type-options", "nosniff"],
  ]);
  const body = JSON.stringify({ error: { code: "forbidden", message, retryable: false, request_id: requestId } });
  assert.deepEqual(reply.body, Buffer.from(body));
}

test("console entries on the earlier address redirect GET and HEAD without the query", async (t) => {
  const { port } = await site(t);
  for (const method of ["GET", "HEAD"]) {
    for (const path of ["/", "/console", "/console/", "/setup", "/sign-in"]) {
      redirect(await read(port, {
        method,
        host: "BEFORE.example.com:8042",
        path: path + "?launch=" + marker,
        accept: "application/json, Text/HTML; charset=utf-8",
      }));
    }
  }
});

test("the earlier address uses the path as sent and refuses non-console pages and writes", async (t) => {
  const { port } = await site(t);
  for (const path of ["/folder/../console", "/%2e%2e/setup", "/setup/", "/v2/health", "/assets/main.js"]) {
    refusedPage(await read(port, { path }), movedDigest);
  }
  refusedPage(await read(port, { method: "POST", path: "/sign-in" }), movedDigest);
  const head = await read(port, { method: "HEAD", path: "/other" });
  assert.equal(head.status, 403);
  assert.deepEqual(pageFields(head), [
    ["content-type", "text/html; charset=utf-8"],
    ["content-length", "420"],
  ]);
  assert.equal(head.body.length, 0);
});

test("the earlier address gives the new address in JSON before checking caller headers", async (t) => {
  const { port } = await site(t);
  for (const accept of ["application/json", "*/*", "xtext/html", "text/htmlx"]) {
    refusedJson(await read(port, {
      path: "/?code=" + marker, accept, headers: { "agentrun-caller": "invalid value" },
    }), movedMessage);
  }
  refusedJson(await read(port, {
    method: "POST", path: "/v2/hooks/sample", accept: "application/json",
  }), movedMessage);
});

test("ordinary refusals use the listening port in both formats and send no HEAD body", async (t) => {
  const { port } = await site(t);
  const host = "unknown.example.com:8080";
  const page = await read(port, { host, accept: "text/HTML" });
  refusedPage(page, ordinaryDigest, port);
  const head = await read(port, { host, method: "HEAD" });
  assert.equal(head.status, 403);
  assert.deepEqual(head.fields, page.fields);
  assert.equal(head.body.length, 0);
  const message = "unexpected Host header: this server answers at localhost or 127.0.0.1, on any port (a tunnel such as ssh -L "
    + port + ":localhost:" + port + " works); to serve it at a name of its own, start it with AGENTRUN_PUBLIC_URL=https://<name> or --allow-host <name>";
  refusedJson(await read(port, { host, accept: "application/json" }), message);
});

function routed(reply) {
  assert.equal(reply.status, 404);
  assert.deepEqual(reply.body, Buffer.from(JSON.stringify({
    error: {
      code: "not_found",
      message: "no route /missing; the API is under /v2",
      retryable: false,
      request_id: requestId,
    },
  })));
}

test("configured names use the ordinary router, including an earlier name still in use", async (t) => {
  const { port } = await site(t, { allowHosts: [earlier, "ALLOWED.example.com"] });
  for (const host of ["localhost", "127.0.0.1:9020", "now.example.com", "allowed.example.com:81", earlier]) {
    routed(await read(port, { host, path: "/missing", accept: "application/json" }));
  }
  const invalid = await read(port, {
    host: earlier, path: "/console", headers: { "agentrun-caller": "invalid value" },
  });
  assert.equal(invalid.status, 400);
  assert.equal(JSON.parse(invalid.body).error.code, "bad_request");
});

test("without a loopback name check an earlier address continues to routing except for console redirects", async (t) => {
  const { port } = await site(t, {
    host: "listener.example.com",
    hostLookup: async () => [{ address: "203.0.113.8", family: 4 }],
  });
  for (const accept of ["application/json", "text/html"]) {
    routed(await read(port, { path: "/missing", accept }));
  }
  routed(await read(port, { host: "another.example.com", path: "/missing" }));
  redirect(await read(port, { path: "/setup" }));
});

test("handled HTTP decisions end the response inside the request listener and return undefined", async (t) => {
  const { port, listener } = await site(t);
  const [handle] = listener.listeners("request");
  const results = [];
  listener.off("request", handle);
  listener.on("request", function (req, res) {
    const result = handle.call(this, req, res);
    results.push([result, res.writableEnded, res.statusCode]);
  });
  await read(port);
  await read(port, { path: "/other" });
  await read(port, { accept: "application/json" });
  await read(port, { host: "other.example.com" });
  await read(port, { host: "other.example.com", accept: "application/json" });
  assert.deepEqual(results, [
    [undefined, true, 308],
    [undefined, true, 403],
    [undefined, true, 403],
    [undefined, true, 403],
    [undefined, true, 403],
  ]);
});

function upgrade(listener, host) {
  const handlers = listener.listeners("upgrade");
  assert.equal(handlers.length, 1);
  const output = [];
  const socket = Object.assign(new EventEmitter(), {
    end(text) { output.push(text); },
    destroy() { assert.fail("unexpected socket destruction"); },
  });
  const req = { method: "GET", url: "/console", headers: { host, accept: "text/html" } };
  assert.equal(handlers[0].call(listener, req, socket, Buffer.alloc(0)), undefined);
  return output;
}

test("upgrade checks Host synchronously before the share host decision and never redirects", async (t) => {
  const { listener } = await site(t, { shareHost: true });
  const forbidden = "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";
  const absent = "HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";
  assert.deepEqual(upgrade(listener, earlier), [forbidden]);
  assert.deepEqual(upgrade(listener, "other.example.com"), [forbidden]);
  assert.deepEqual(upgrade(listener, "localhost:8020"), [absent]);
  assert.deepEqual(upgrade(listener, "now.example.com"), [absent]);
});
