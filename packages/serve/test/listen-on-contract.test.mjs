import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:net";
import { test } from "node:test";
import { listenOn } from "../dist/listen-first.js";

const host = "127.0.0.1";
const busy = () => Object.assign(new Error("port in use"), { code: "EADDRINUSE" });

// One outcome per bind, as on a net.Server. A null outcome means the server started listening.
// The caller's own listeners must survive both outcomes, without accumulating retry handlers.
async function attempts(first, fallback, outcomes) {
  const server = new EventEmitter();
  const ports = [];
  const after = [];
  const observeError = () => {};
  const observeListening = () => {};
  server.on("error", observeError);
  server.on("listening", observeListening);
  const listeners = () => [server.listeners("error"), server.listeners("listening")];
  server.listen = (target, ...args) => {
    const callback = args.at(-1);
    if (typeof callback === "function") server.once("listening", callback);
    ports.push(typeof target === "object" ? target.port : target);
    const outcome = outcomes[ports.length - 1];
    if (outcome === undefined) throw new Error(`unexpected bind at port ${ports.at(-1)}`);
    queueMicrotask(() => {
      if (outcome === null) server.emit("listening");
      else server.emit("error", outcome);
      after.push(listeners());
    });
    return server;
  };

  let error;
  try {
    await listenOn(server, host, first, fallback);
  } catch (failure) {
    error = failure;
  }
  for (const [i, remaining] of after.entries()) {
    assert.deepEqual(remaining, [[observeError], [observeListening]], `listeners after port ${ports[i]}`);
  }
  assert.deepEqual(listeners(), [[observeError], [observeListening]]);
  return { ports, error };
}

test("fallback stops at the first listening port", async () => {
  const result = await attempts(7340, true, [busy(), busy(), null]);
  assert.ifError(result.error);
  assert.deepEqual(result.ports, [7340, 7341, 7342]);
});

test("the hundredth port can succeed and an exhausted search names the same inclusive range", async () => {
  const range = Array.from({ length: 100 }, (_, i) => 7340 + i);
  const taken = Array.from({ length: 99 }, busy);
  const last = await attempts(7340, true, [...taken, null]);
  assert.ifError(last.error);
  assert.deepEqual(last.ports, range);

  const full = await attempts(7340, true, [...taken, busy()]);
  assert.deepEqual(full.ports, range);
  assert.equal(full.error?.code, "EADDRINUSE");
  assert.equal(full.error.message, "every port from 7340 to 7439 on 127.0.0.1 is taken");
});

test("a range stops at 65535 even with attempts left", async () => {
  const { ports, error } = await attempts(65534, true, [busy(), busy()]);
  assert.deepEqual(ports, [65534, 65535]);
  assert.equal(error?.code, "EADDRINUSE");
  assert.equal(error.message, "every port from 65534 to 65535 on 127.0.0.1 is taken");
});

test("a fixed port, port zero and a start at 65535 keep the original bind error", async () => {
  for (const [first, fallback] of [[7340, false], [0, true], [65535, true]]) {
    const original = busy();
    const { ports, error } = await attempts(first, fallback, [original]);
    assert.deepEqual(ports, [first]);
    assert.equal(error, original);
  }
});

test("a different error during fallback stops the search and reaches the caller intact", async () => {
  const denied = Object.assign(new Error("permission denied"), { code: "EACCES" });
  const { ports, error } = await attempts(7340, true, [busy(), denied]);
  assert.deepEqual(ports, [7340, 7341]);
  assert.equal(error, denied);
});

test("a real loopback listener moves one port past a held port", async () => {
  // Another process can already hold the next port. Only try a new pair if Node reports that collision.
  for (let pair = 0; pair < 8; pair++) {
    const holder = createServer((socket) => socket.destroy());
    const server = createServer((socket) => socket.destroy());
    try {
      holder.listen(0, host);
      await once(holder, "listening");
      const first = holder.address().port;
      if (first === 65535) continue;
      const taken = [];
      server.on("error", (error) => {
        if (error.code === "EADDRINUSE") taken.push(error.port);
      });
      try {
        await listenOn(server, host, first, true);
      } catch (error) {
        // Near 65535 a second busy port can exhaust the range.
        if (error.code === "EADDRINUSE" && taken[1] === first + 1) continue;
        throw error;
      }
      assert.equal(taken[0], first);
      if (taken[1] === first + 1) continue;
      assert.equal(server.address().port, first + 1);
      return;
    } finally {
      await Promise.all([holder, server].map((s) => s[Symbol.asyncDispose]()));
    }
  }
  assert.fail("no held loopback port had a free neighbour");
});
