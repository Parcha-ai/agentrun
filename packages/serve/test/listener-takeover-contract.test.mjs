// The CLI lends a listening server to the host. Check what happens to a
// request already under way and to the next request on that same connection.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { Agent, get } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { listenFirst, takeOver } from "../dist/listen-first.js";
import { within } from "./runner-support.mjs";
import { serve } from "./support.mjs";

const host = "127.0.0.1";
const REPLY_MS = 15_000;

async function warming(t) {
  const listener = await listenFirst({ host, port: 0, data: tmpdir(), env: {} });
  assert.ok(listener);
  // A slow startup must not turn this into a race with idle expiry.
  listener.keepAliveTimeout = 0;
  const port = listener.address().port;
  const sockets = new Set();
  listener.on("connection", (socket) => sockets.add(socket));
  let hosted = false;
  t.after(async () => {
    // Upgraded sockets are no longer among the server's HTTP connections.
    for (const socket of sockets) socket.destroy();
    if (!hosted && listener.listening) await new Promise((done) => listener.close(done));
  });
  async function start() {
    const server = await serve(t, { runner: false, listener, accounts: false });
    hosted = true; // serve owns the listener's close from here.
    assert.equal(server.port, port);
  }
  return { listener, port, start };
}

function client(t, port) {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  return (path, id) => within(new Promise((resolve, reject) => {
    const req = get({ host, port, agent, path, headers: { "x-request-id": id } }, (res) => {
      const socket = res.socket;
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.once("error", reject);
      res.once("end", () => resolve({ socket, status: res.statusCode, headers: res.headers, text }));
    });
    req.once("error", reject);
  }), `GET ${path} (${id}) response end`, REPLY_MS);
}

test("takeover during the disk read lets the original health answer finish once", { timeout: 120_000 }, async (t) => {
  const { listener, port } = await warming(t);
  const read = client(t, port);
  const events = [];
  const statfs = fs.statfs;
  const spy = t.mock.method(fs, "statfs", (path, ...args) => {
    const pending = statfs(path, ...args);
    if (path === tmpdir()) {
      events.push("statfs started");
      const settled = () => events.push("statfs settled");
      pending.then(settled, settled);
    }
    return pending;
  });
  syncBuiltinESMExports();
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports(); });

  // This listener runs second in the same request event. The observer above
  // was attached before warming's continuation, on the very same promise.
  const swapped = new Promise((resolve, reject) => {
    listener.once("request", (_req, res) => {
      try {
        assert.deepEqual(events, ["statfs started"], "statfs must have started but not continued at takeover");
        assert.equal(res.headersSent, false);
        assert.equal(res.writableEnded, false);
        res.on("finish", () => events.push("finish"));
        takeOver(listener, (_next, reply) => {
          events.push("redispatched");
          reply.end("ready");
        }, () => assert.fail("unexpected upgrade"));
        events.push("takeover");
        resolve();
      } catch (error) {
        reject(error);
      }
    });
  });
  const [answer] = await Promise.all([read("/v2/health", "starting"), within(swapped, "health takeover", REPLY_MS)]);
  assert.deepEqual(events, ["statfs started", "takeover", "statfs settled", "finish"]);
  assert.equal(answer.status, 503);
  assert.equal(answer.headers["retry-after"], "2");
  assert.equal(answer.headers["x-request-id"], "starting");
  const body = JSON.parse(answer.text);
  assert.equal(body.status, "warming");
  assert.equal(body.checks.store, "opening");
});

test("takeover replaces both handlers and keeps the connection for the next request", { timeout: 120_000 }, async (t) => {
  const { listener, port } = await warming(t);
  const read = client(t, port);
  const first = await read("/v2/agents", "first");
  assert.equal(first.status, 503);
  assert.equal(first.headers["retry-after"], "2");
  assert.equal(JSON.parse(first.text).error.request_id, "first");

  const calls = [];
  const request = (req, res) => {
    calls.push([req.url, req.headers["x-request-id"]]);
    res.end("ready");
  };
  const upgrade = () => assert.fail("unexpected upgrade");
  takeOver(listener, request, upgrade);
  assert.deepEqual(listener.listeners("request"), [request]);
  assert.deepEqual(listener.listeners("upgrade"), [upgrade]);
  const next = await read("/v2/agents", "second");
  assert.ok(first.socket && next.socket === first.socket, "the next request must reuse the warming socket");
  assert.deepEqual(calls, [["/v2/agents", "second"]]);
  assert.equal(next.status, 200);
  assert.equal(next.headers["retry-after"], undefined);
  assert.equal(next.text, "ready");
});

test("the host takes over the supplied listener and answers like a fresh server", { timeout: 120_000 }, async (t) => {
  const { listener, port, start } = await warming(t);
  const read = client(t, port);
  const [request] = listener.listeners("request");
  const [upgrade] = listener.listeners("upgrade");
  assert.equal(listener.headersTimeout, 10_000);
  // Use a route answered from memory so readiness does not depend on disk space.
  const path = "/v2/auth/session";
  const before = await read(path, "before");
  assert.equal(before.status, 503);
  listener.headersTimeout = 12_345; // The host sets its own limit on takeover.
  await start();
  assert.equal(listener.headersTimeout, 10_000);
  for (const [event, previous] of [["request", request], ["upgrade", upgrade]]) {
    const handlers = listener.listeners(event);
    assert.equal(handlers.length, 1, event);
    assert.notEqual(handlers[0], previous, event);
  }
  const after = await read(path, "after");
  assert.ok(before.socket && after.socket === before.socket, "the host must serve the existing connection");
  const fresh = await serve(t, { runner: false, accounts: false });
  const direct = await client(t, fresh.port)(path, "after");
  for (const answer of [after, direct]) {
    assert.equal(answer.status, 200);
    assert.equal(answer.headers["x-request-id"], "after");
    assert.equal(answer.headers["retry-after"], undefined);
    assert.equal(JSON.parse(answer.text).accounts, false);
  }
});

function upgradeReply(t, port, phase) {
  const socket = connect({ host, port });
  t.after(() => socket.destroy());
  return within(new Promise((resolve, reject) => {
    let reply = "";
    socket.setEncoding("latin1");
    socket.on("data", (chunk) => { reply += chunk; });
    socket.once("end", () => resolve(reply));
    socket.once("error", reject);
    socket.once("connect", () => socket.write(
      "GET /unmatched HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
    ));
  }), `${phase} upgrade EOF`, REPLY_MS);
}

test("the same upgrade changes from a warming refusal to the host's ordinary miss", { timeout: 120_000 }, async (t) => {
  const { listener, port, start } = await warming(t);
  assert.equal(listener.listenerCount("upgrade"), 1);
  assert.equal(await upgradeReply(t, port, "warming"),
    "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nRetry-After: 2\r\nContent-Length: 0\r\n\r\n");
  await start();
  assert.equal(listener.listenerCount("upgrade"), 1);
  assert.equal(await upgradeReply(t, port, "ready"),
    "HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
});
