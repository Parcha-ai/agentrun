import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import initWabt from "wabt";
import { WebSocketServer } from "ws";
import { enrollVirtualBoard, startVirtualBoard } from "./virtual.mjs";

// Compile the source afresh so a change to the dance or compiler must still pass the device's byte check.
const wabt = await initWabt();
function compile(source) {
  const parsed = wabt.parseWat("guest.wat", source);
  try {
    parsed.validate();
    return Buffer.from(parsed.toBinary({}).buffer).toString("base64");
  } finally {
    parsed.destroy();
  }
}

const dance = compile(readFileSync(new URL("./dance.wat", import.meta.url), "utf8"));
const probe = compile('(module (func (export "run") (result i32) i32.const 42))');
const mic = compile(`(module (import "board" "mic_peak" (func $peak (result i32)))
  (func (export "run") (result i32) call $peak))`);
const afterPan = (body) => compile(`(module (import "board" "emit" (func $emit (param i32 i32)))
  (func (export "run") (result i32) i32.const 2 i32.const 20 call $emit ${body}))`);
const trap = afterPan("unreachable");
const invalid = afterPan("i32.const 1 i32.const 256 call $emit i32.const 1");
const loop = afterPan("loop br 0 end i32.const 0");
const code = "K7PD-W3QX";

async function listen(t, handler) {
  const http = createServer(handler);
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  t.after(() => http.close());
  return { http, server: `http://127.0.0.1:${http.address().port}` };
}

// Stand in for the two serve endpoints. Only the operator can create the code.
async function endpoints(t, onEvent) {
  const token = "art_" + randomBytes(32).toString("base64url");
  const computer = "cmp-abcdefgh23456789";
  const { http, server } = await listen(t, async (req, res) => {
    assert.equal(req.method, "POST");
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.url === "/v2/computers/events" && onEvent) {
      assert.equal(req.headers.authorization, `Bearer ${token}`);
      assert.equal(req.headers["content-type"], "application/json");
      return onEvent(body, res, token);
    }
    assert.equal(req.url, "/v2/computers/pair");
    assert.equal(req.headers.authorization, undefined);
    const pair = JSON.parse(body);
    assert.equal(pair.code, code);
    assert.match(pair.name, /virtual board/i);
    assert.deepEqual(pair.hello, hello);
    res.writeHead(201).end(JSON.stringify({ token, computer }));
  });
  const hello = {
    protocol: "0.3", version: "0.3.0", os: "esp-idf", kind: "embedded", arch: "xtensa",
    groups: ["wasm"], device: { maker: "M5Stack", model: "StackChan K151" },
    features: { "wasm.named": true, "wasm.mic_event": true, "wasm.simulated": true },
  };
  const ws = new WebSocketServer({ server: http });
  t.after(() => {
    for (const socket of ws.clients) socket.terminate();
    ws.close();
  });
  return { server, ws, computer, token, hello, http };
}

async function paired(t, onEvent) {
  const host = await endpoints(t, onEvent);
  return connected(t, host, () => startVirtualBoard({ server: host.server, code }));
}

async function connected(t, { ws, computer, token, hello }, connect) {
  const connection = once(ws, "connection");
  const device = connect();
  const [socket, req] = await Promise.race([connection, device.then(() => assert.fail("ready before hello"))]);
  assert.equal(socket.protocol, "agentrun.computer.0.3");
  assert.equal(req.url, "/v2/computers/attach");
  assert.equal(req.headers.authorization, `Bearer ${token}`);
  let serial = 0;
  async function call(method, params) {
    const id = ++serial;
    socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    const [data, binary] = await once(socket, "message");
    assert.equal(binary, false);
    const reply = JSON.parse(data);
    assert.equal(reply.jsonrpc, "2.0");
    assert.equal(reply.id, id);
    return reply;
  }
  assert.deepEqual((await call("hello")).result, hello);
  assert.deepEqual((await call("ping")).result, {});
  const board = await device;
  t.after(board.close);
  assert.equal(board.computer, computer);
  return { call, close: board.close, socket, board };
}

test("a named dance reports the uploaded bytes and requested effects without claiming hardware", async (t) => {
  const { call, close, socket } = await paired(t);
  assert.deepEqual((await call("ping")).result, {});
  const { result } = await call("wasm.run", { module: dance, tool: "dance-1" });
  const bytes = Buffer.from(dance, "base64");
  assert.equal(result.outcome, "completed");
  assert.equal(result.result, 1);
  assert.equal(result.tool, "dance-1");
  assert.equal(result.sequence, 1);
  assert.equal(result.moduleSha256, createHash("sha256").update(bytes).digest("hex"));
  assert.equal(result.moduleBytes, bytes.length);
  for (const time of [result.elapsedMs, result.runtimeUs]) assert.ok(Number.isSafeInteger(time) && time >= 0);
  assert.deepEqual(result.effects, [
    { kind: "led", value: 255 },
    ...[-45, 45, -45, 45, 0].map((value) => ({ kind: "pan", value })),
    { kind: "clip", value: 2 },
  ]);
  assert.equal(result.effectsApplied, false);
  assert.equal(result.screenRendered, undefined);
  const ended = once(socket, "close");
  await close();
  assert.equal((await ended)[0], 1001);
});

test("a trap, invalid effect or unreviewed guest leaves no effects and the same connection usable", { timeout: 5000 }, async (t) => {
  const { call } = await paired(t);
  for (const [module, reason] of [[trap, /trap/i], [invalid, /effect/i], [loop, /reviewed/i]]) {
    const { result } = await call("wasm.run", { module });
    assert.equal(result.outcome, "rejected");
    assert.match(result.reason, reason);
    assert.deepEqual(result.effects, []);
    assert.equal(result.effectsApplied, false);
    assert.equal(result.result, undefined);
  }
  const { result } = await call("wasm.run", { module: probe });
  assert.equal(result.sequence, 4);
  assert.equal(result.tool, "wasm.run");
  assert.equal(result.result, 42);
  assert.deepEqual(result.effects, []);
  assert.equal((await call("wasm.run", { module: mic, event: "a".repeat(32) })).result.result, 0);
});

test("bad requests return protocol errors without consuming a call number", async (t) => {
  const { call } = await paired(t);
  assert.equal((await call("shell.run")).error.code, -32601);
  for (const params of [null, { module: "" }, { module: probe + "!" }, { module: probe, tool: "-bad" },
    { module: probe, event: "x" }, { module: Buffer.alloc(16385).toString("base64") }]) {
    assert.equal((await call("wasm.run", params)).error.code, -32602);
  }
  assert.equal((await call("wasm.run", { module: probe })).result.sequence, 1);
});

test("only pair on loopback and never forward the code through a redirect", async (t) => {
  for (const server of ["http://example.invalid", "http://127.0.0.1@example.invalid", "https://127.0.0.1", "http://0.0.0.0"]) {
    await assert.rejects(startVirtualBoard({ server, code }), /loopback/);
  }
  let tries = 0;
  const { server } = await listen(t, (_req, res) => {
    tries++;
    res.writeHead(307, { location: "/another" }).end();
  });
  await assert.rejects(startVirtualBoard({ server, code }), /307/);
  assert.equal(tries, 1);
});

test("a copied driver needs only its installed dependencies", async (t) => {
  const dir = await mkdtemp(new URL("./standalone-", import.meta.url));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const copy = pathToFileURL(dir + "/virtual.mjs");
  await copyFile(new URL("./virtual.mjs", import.meta.url), copy);
  assert.equal(typeof (await import(copy)).enrollVirtualBoard, "function");
});

test("a six-second store wait during pairing still returns the enrollment on the first POST", { timeout: 20_000 }, async (t) => {
  let posts = 0;
  const computer = "cmp-abcdefgh23456789";
  const { server } = await listen(t, (req, res) => {
    if (req.url !== "/v2/computers/pair") return res.writeHead(404).end();
    assert.equal(req.method, "POST");
    posts++;
    req.resume();
    const token = "art_" + randomBytes(32).toString("base64url");
    const reply = setTimeout(() => res.writeHead(201).end(JSON.stringify({ computer, token })), 6000);
    res.once("close", () => clearTimeout(reply));
  });
  const enrolled = await enrollVirtualBoard({ server, code });
  assert.equal(enrolled.computer, computer);
  assert.equal(posts, 1);
});

test("the CLI keeps its pairing while the server takes six seconds to admit it", { timeout: 20_000 }, async (t) => {
  const { server, ws, computer } = await endpoints(t);
  ws.on("connection", (socket) => {
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: "cli", method: "hello" }));
    socket.once("message", () => {
      const admission = setTimeout(() => {
        socket.send(JSON.stringify({ jsonrpc: "2.0", id: "ready", method: "ping" }));
        socket.once("message", () => child.kill("SIGTERM"));
      }, 6000);
      socket.once("close", () => clearTimeout(admission));
    });
  });
  const child = spawn(process.execPath, [fileURLToPath(new URL("./virtual.mjs", import.meta.url)), server]);
  t.after(() => child.kill());
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stdin.end(code + "\n");
  assert.equal((await once(child, "close"))[0], 0);
  assert.deepEqual(JSON.parse(output), { kind: "embedded", provider: computer });
});

test("the CLI pairs once, prints one selection and reattaches on each runner handoff", { timeout: 15_000 }, async (t) => {
  const { server, ws, computer, token, http } = await endpoints(t);
  let pairs = 0, sockets = 0;
  http.on("request", () => pairs++);
  ws.on("connection", (socket, req) => {
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    sockets++;
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: "cli", method: "hello" }));
    socket.once("message", () => {
      socket.send(JSON.stringify({ jsonrpc: "2.0", id: "ready", method: "ping", params: {} }));
      socket.once("message", () => sockets < 3 ? socket.close(1001) : child.kill("SIGTERM"));
    });
  });
  const child = spawn(process.execPath, [fileURLToPath(new URL("./virtual.mjs", import.meta.url)), server]);
  t.after(() => child.kill());
  let output = "", errors = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { errors += chunk; });
  child.stdin.end(code + "\n");
  assert.equal((await once(child, "close"))[0], 0, errors);
  assert.deepEqual({ pairs, sockets }, { pairs: 1, sockets: 3 });
  assert.deepEqual(JSON.parse(output), { kind: "embedded", provider: computer });
  assert.ok(!errors.includes(token) && !errors.includes(code));
});

test("admission is bounded and the deadline ends on acceptance", { timeout: 5000 }, async (t) => {
  const host = await endpoints(t);
  const enrolled = await enrollVirtualBoard({ server: host.server, code });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const connection = once(host.ws, "connection");
  const stalled = assert.rejects(enrolled.connect(), /before hello/);
  await connection;
  t.mock.timers.tick(15_001);
  await stalled;
  const { call } = await connected(t, host, enrolled.connect);
  t.mock.timers.tick(15_001);
  assert.deepEqual((await call("ping")).result, {});
});

test("the CLI backs off on a lost socket and an idle close, then stops on revocation", { timeout: 15_000 }, async (t) => {
  const { server, ws, computer, token, http } = await endpoints(t);
  const times = [];
  let pairs = 0;
  http.on("request", () => pairs++);
  ws.on("connection", (socket, req) => {
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    times.push(performance.now());
    if (times.length === 3) return socket.close(4401);
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "hello" }));
    socket.once("message", () => {
      socket.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }));
      socket.once("message", () => times.length === 1 ? socket.terminate() : socket.close(4408));
    });
  });
  const child = spawn(process.execPath, [fileURLToPath(new URL("./virtual.mjs", import.meta.url)), server]);
  t.after(() => child.kill());
  let output = "", errors = "";
  child.stdout.on("data", chunk => output += chunk);
  child.stderr.on("data", chunk => errors += chunk);
  child.stdin.end(code + "\n");
  assert.equal((await once(child, "close"))[0], 1);
  assert.equal(times.length, 3);
  assert.ok(times[1] - times[0] >= 750 && times[2] - times[1] >= 1550);
  assert.equal(pairs, 1);
  assert.match(errors, /4401/);
  assert.deepEqual(JSON.parse(output), { kind: "embedded", provider: computer });
});

test("a refused upgrade stops the CLI instead of retrying the pairing", { timeout: 8000 }, async (t) => {
  for (const [status, codeExpected] of [[401, 4401], [426, 4426]]) {
    const { http, server } = await endpoints(t);
    http.removeAllListeners("upgrade");
    let attempts = 0;
    http.on("upgrade", (_req, socket) => {
      attempts++;
      socket.end(`HTTP/1.1 ${status} Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    });
    const child = spawn(process.execPath, [fileURLToPath(new URL("./virtual.mjs", import.meta.url)), server]);
    t.after(() => child.kill());
    let errors = "";
    child.stderr.on("data", chunk => errors += chunk);
    child.stdin.end(code + "\n");
    assert.equal((await once(child, "close"))[0], 1);
    assert.ok(errors.includes(String(codeExpected)));
    assert.equal(attempts, 1);
  }
});

test("a guest call between hello and admission gets no receipt and consumes no sequence", async (t) => {
  const { server, ws } = await endpoints(t);
  const connection = once(ws, "connection");
  const device = startVirtualBoard({ server, code });
  const [socket] = await connection;
  async function call(id, method, params) {
    socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    const [data] = await once(socket, "message");
    const reply = JSON.parse(data);
    assert.equal(reply.id, id);
    return reply;
  }
  await call(1, "ping");
  await call(2, "hello");
  const early = await call(3, "wasm.run", { module: dance });
  await call(4, "ping");
  const board = await device;
  t.after(board.close);
  assert.equal(early.result, undefined);
  assert.ok(early.error);
  const { result } = await call(5, "wasm.run", { module: dance });
  assert.equal(result.outcome, "completed");
  assert.equal(result.sequence, 1);
});

test("startup waits for the server to accept the hello reply", async (t) => {
  const { server, ws } = await endpoints(t);
  ws.on("connection", (socket) => {
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "hello" }));
    socket.once("message", () => socket.close(4426));
  });
  await assert.rejects(startVirtualBoard({ server, code }), /4426/);
});

test("a refused hello rejects startup with the socket close code", async (t) => {
  const { server, ws } = await endpoints(t);
  ws.on("connection", (socket) => socket.close(4426));
  await assert.rejects(startVirtualBoard({ server: server + "/v2", code }), /before hello .*4426/);
});

test("the simulated mail cue requests the dance with clip 1 and no playback", async (t) => {
  const { call } = await paired(t);
  const module = compile(readFileSync(new URL("./mail.wat", import.meta.url), "utf8"));
  const { result } = await call("wasm.run", { module, tool: "mail" });
  assert.equal(result.outcome, "completed");
  assert.equal(result.result, 1);
  assert.equal(result.effectsApplied, false);
  assert.deepEqual(result.effects, [
    { kind: "led", value: 255 },
    ...[-45, 45, -45, 45, 0].map((value) => ({ kind: "pan", value })),
    { kind: "clip", value: 1 },
  ]);
});

const clap = { id: "0123456789abcdef0123456789abcdef", gap_ms: 350, peak: 2200 };
const accepted = { firings: [{ key: "example" }] };

async function readPeak(call, event) {
  const module = compile(readFileSync(new URL("./mic.wat", import.meta.url), "utf8"));
  const { result } = await call("wasm.run", { module, tool: "peak", event });
  assert.equal(result.outcome, "completed");
  assert.deepEqual(result.effects, []);
  return result.result;
}

test("one clap survives a six-second store wait without resending the event", { timeout: 20_000 }, async (t) => {
  let posts = 0;
  const { board, call } = await paired(t, (_, res) => {
    posts++;
    const reply = setTimeout(() => res.writeHead(202).end(JSON.stringify(accepted)), 6000);
    res.once("close", () => clearTimeout(reply));
  });
  board.arm();
  assert.deepEqual(await board.doubleClap(clap), { status: 202, body: accepted });
  assert.equal(posts, 1);
  assert.equal(await readPeak(call), clap.peak);
});

test("one arm sends one firmware event and the reviewed guest reads only a fresh matching peak", async (t) => {
  let now = 100;
  t.mock.method(performance, "now", () => now);
  const events = [];
  const { board, call } = await paired(t, (body, res) => {
    events.push(body);
    res.writeHead(202).end(JSON.stringify(accepted));
  });
  await assert.rejects(board.doubleClap(clap), /arm/i);
  board.arm();
  now += 12_000;
  await assert.rejects(board.doubleClap(clap), /arm/i);
  assert.deepEqual(events, []);
  board.arm();
  now += 11_999;
  const sent = board.doubleClap(clap);
  await assert.rejects(board.doubleClap(clap), /arm/i);
  assert.deepEqual(await sent, { status: 202, body: accepted });
  assert.deepEqual(events, ['{"id":"0123456789abcdef0123456789abcdef","type":"board.double_clap","gap_ms":350,"peak":2200}']);
  assert.equal(await readPeak(call, "a".repeat(32)), 0);
  assert.equal(await readPeak(call), clap.peak);
  now += 89_999;
  assert.equal(await readPeak(call, clap.id), clap.peak);
  now++;
  assert.equal(await readPeak(call, clap.id), 0);
  assert.equal(await readPeak(call), 0);
});

test("a runner handoff preserves the pending reading and its original expiry", async (t) => {
  let now = 100;
  t.mock.method(performance, "now", () => now);
  const delayed = Promise.withResolvers();
  const host = await endpoints(t, (_, res) => delayed.resolve(res));
  const enrolled = await enrollVirtualBoard({ server: host.server, code });
  const first = await connected(t, host, enrolled.connect);
  first.board.arm();
  const sent = first.board.doubleClap(clap);
  const response = await delayed.promise;
  first.socket.close(1001);
  assert.equal(await first.board.closed, 1001);
  now += 10_000;
  const { call, socket } = await connected(t, host, enrolled.connect);
  const pending = readPeak(call, clap.id);
  socket.ping();
  await once(socket, "pong");
  response.writeHead(202).end(JSON.stringify(accepted));
  await sent;
  assert.equal(await pending, clap.peak);
  now += 80_000;
  assert.equal(await readPeak(call, clap.id), 0);
});

test("a reused event ID cannot be posted again or refresh an expired peak", async (t) => {
  let now = 100;
  t.mock.method(performance, "now", () => now);
  const sent = [];
  const { board, call } = await paired(t, (body, res) => {
    sent.push(JSON.parse(body).id);
    res.writeHead(202).end(JSON.stringify(accepted));
  });
  board.arm();
  await board.doubleClap(clap);
  now += 90_000;
  assert.equal(await readPeak(call, clap.id), 0);
  board.arm();
  await board.doubleClap({ ...clap, id: "b".repeat(32) });
  board.arm();
  await assert.rejects(board.doubleClap(clap), /already used/i);
  assert.deepEqual(sent, [clap.id, "b".repeat(32)]);
  assert.equal(await readPeak(call, clap.id), 0);
  assert.equal(await readPeak(call), 0);
});

test("a refusal or redirect consumes the gesture, exposes no peak and never resends", async (t) => {
  const seen = [];
  const { call, board } = await paired(t, (body, res) => {
    seen.push(JSON.parse(body).id);
    if (seen.length === 1) res.writeHead(401).end('{"error":"denied"}');
    else res.writeHead(307, { location: "/another" }).end();
  });
  board.arm();
  assert.deepEqual(await board.doubleClap(clap), { status: 401, body: { error: "denied" } });
  assert.equal(await readPeak(call, clap.id), 0);
  await assert.rejects(board.doubleClap(clap), /arm/i);
  board.arm();
  await assert.rejects(board.doubleClap(clap), /already used/i);
  board.arm();
  const next = { ...clap, id: "b".repeat(32) };
  assert.deepEqual(await board.doubleClap(next), { status: 307, body: null });
  assert.equal(await readPeak(call), 0);
  assert.deepEqual(seen, [clap.id, next.id]);
});

test("a started subscription keeps its own reading when the next delivery fails", async (t) => {
  for (const dropped of [false, true]) {
    const started = Promise.withResolvers();
    let posts = 0;
    const { board, call } = await paired(t, (_body, res) => {
      if (++posts === 1) started.resolve(res);
      else res.writeHead(500).end();
    });
    board.arm();
    const sent = board.doubleClap(clap);
    const response = await started.promise;
    const first = readPeak(call, clap.id);
    if (dropped) {
      response.destroy();
      await assert.rejects(sent);
    } else {
      response.writeHead(500).end();
      assert.equal((await sent).status, 500);
    }
    assert.equal(await first, clap.peak);
    assert.equal(posts, 1, "a lost reply must never cause a resend");
    assert.equal(await readPeak(call), 0, "no unscoped reading without an acknowledgement");
    assert.equal(await readPeak(call, "a".repeat(32)), 0);
    board.arm();
    await assert.rejects(board.doubleClap(clap), /already used/i);
    assert.equal(await readPeak(call, clap.id), 0);
  }
});

test("a run arriving during the event POST waits for acceptance before reading the clap", async (t) => {
  const delayed = Promise.withResolvers();
  const { board, call, socket } = await paired(t, (_, res) => delayed.resolve(res));
  board.arm();
  const sent = board.doubleClap(clap);
  const response = await delayed.promise;
  const pending = readPeak(call, clap.id);
  // A pong proves the preceding request reached the driver while the HTTP reply was withheld.
  socket.ping();
  await once(socket, "pong");
  response.writeHead(202).end(JSON.stringify(accepted));
  await sent;
  assert.equal(await pending, clap.peak);
});

test("rearming clears the previous reading and a late response cannot restore it", async (t) => {
  const delayed = Promise.withResolvers();
  const { board, call, socket } = await paired(t, (body, res) => {
    if (JSON.parse(body).id === clap.id) delayed.resolve(res);
    else res.writeHead(202).end(JSON.stringify(accepted));
  });
  board.arm();
  const first = board.doubleClap(clap);
  const old = await delayed.promise;
  const pending = readPeak(call, clap.id);
  socket.ping();
  await once(socket, "pong");
  board.arm();
  const second = { id: "b".repeat(32), gap_ms: 140, peak: 32768 };
  await board.doubleClap(second);
  old.writeHead(202).end(JSON.stringify(accepted));
  await first;
  assert.equal(await pending, 0);
  assert.equal(await readPeak(call, clap.id), 0);
  assert.equal(await readPeak(call, second.id), second.peak);
  board.arm();
  assert.equal(await readPeak(call, second.id), 0);
});

test("invalid clap fields, extra samples and disconnected devices cannot send", async (t) => {
  let sends = 0;
  const { board } = await paired(t, (_body, res) => {
    sends++;
    res.writeHead(202).end(JSON.stringify(accepted));
  });
  for (const bad of [{ id: "A".repeat(32) }, { gap_ms: 139 }, { gap_ms: 751 }, { gap_ms: 350.5 },
    { peak: 499 }, { peak: 32769 }, { peak: "2200" }, { samples: [] }]) {
    board.arm();
    await assert.rejects(board.doubleClap({ ...clap, ...bad }), /invalid/i);
  }
  assert.equal(sends, 0);
  board.arm();
  await board.doubleClap({ ...clap, gap_ms: 750, peak: 500 });
  board.arm();
  await board.close();
  await assert.rejects(board.doubleClap(clap), /disconnected/i);
  assert.equal(sends, 1);
});

test("the reviewed clap preset accepts the full peak range and no changes to the effects", async (t) => {
  const { board, call } = await paired(t, (_body, res) => res.writeHead(202).end(JSON.stringify(accepted)));
  const source = readFileSync(new URL("./clap.wat", import.meta.url), "utf8");
  for (const peak of [500, 8191, 8192, 32768]) {
    const event = peak.toString(16).padStart(32, "0");
    board.arm();
    await board.doubleClap({ ...clap, id: event, peak });
    const module = compile(source.replace("i32.const 2000", "i32.const " + peak));
    const { result } = await call("wasm.run", { module, event, tool: "clap" });
    assert.equal(result.result, 1);
    assert.equal(result.effects.length, 7);
    assert.equal(result.effectsApplied, false);
  }
  for (const [from, to] of [[2000, 499], [2000, 32769], [255, 254]]) {
    const text = source.replace("i32.const " + from, "i32.const " + to);
    const { result } = await call("wasm.run", { module: compile(text), tool: "clap" });
    assert.equal(result.outcome, "rejected");
    assert.deepEqual(result.effects, []);
  }
});

test("the clap guest dances only for the fixed test peak of 2000", async (t) => {
  let now = 100;
  t.mock.method(performance, "now", () => now);
  const { board, call } = await paired(t, (_body, res) => res.writeHead(202).end(JSON.stringify(accepted)));
  const module = compile(readFileSync(new URL("./clap.wat", import.meta.url), "utf8"));
  async function check(event, expected) {
    const { result } = await call("wasm.run", { module, event, tool: "clap" });
    assert.equal(result.outcome, "completed");
    assert.equal(result.result, expected);
    assert.equal(result.effectsApplied, false);
    assert.deepEqual(result.effects, expected ? [
      { kind: "led", value: 255 },
      ...[-45, 45, -45, 45, 0].map((value) => ({ kind: "pan", value })),
      { kind: "clip", value: 2 },
    ] : []);
  }
  await check(clap.id, 0);
  for (const peak of [1999, 2001, 2000]) {
    const id = peak.toString(16).padStart(32, "0");
    board.arm();
    await board.doubleClap({ id, gap_ms: 350, peak });
    await check(clap.id, 0);
    await check(id, peak === 2000 ? 1 : 0);
    now += 90_000;
    await check(id, 0);
  }
});

test("a refusal preserves the status without exposing the device credential or an oversized body", async (t) => {
  let count = 0;
  const { board } = await paired(t, (_body, res, token) => {
    const detail = ++count === 1 ? `Bearer ${token}` : "x".repeat(65537);
    res.writeHead(403).end(JSON.stringify({ detail }));
  });
  for (let i = 0; i < 2; i++) {
    board.arm();
    const { status, body } = await board.doubleClap({ ...clap, id: String(i).repeat(32) });
    assert.equal(status, 403);
    assert.ok(body === null);
  }
});

test("an initial attach failure leaves an in-memory enrollment for the same board", async (t) => {
  const host = await endpoints(t);
  host.ws.once("connection", socket => socket.close(1013));
  const error = await startVirtualBoard({ server: host.server, code }).then(
    () => assert.fail("expected attach refusal"), error => error,
  );
  assert.match(error.message, /1013/);
  assert.ok(!JSON.stringify(error).includes(host.token));
  assert.equal(error.enrollment?.computer, host.computer);
  const { call } = await connected(t, host, error.enrollment.connect);
  assert.equal((await call("wasm.run", { module: probe })).result.result, 42);
});

test("receipt sequences belong to the enrollment across socket handoffs", async (t) => {
  const host = await endpoints(t);
  const enrolled = await enrollVirtualBoard({ server: host.server, code });
  const first = await connected(t, host, enrolled.connect);
  assert.equal((await first.call("wasm.run", { module: probe })).result.sequence, 1);
  await first.close();
  const next = await connected(t, host, enrolled.connect);
  assert.equal((await next.call("wasm.run", { module: probe })).result.sequence, 2);
});

test("cancel during a clap POST stops the waiting guest before it takes a sequence", async (t) => {
  const delayed = Promise.withResolvers();
  const { board, socket, call } = await paired(t, (_, res) => delayed.resolve(res));
  board.arm();
  const sent = board.doubleClap(clap);
  const response = await delayed.promise;
  const id = "held";
  const answer = once(socket, "message");
  socket.send(JSON.stringify({ jsonrpc: "2.0", id, method: "wasm.run", params: { event: clap.id, module: mic } }));
  socket.send(JSON.stringify({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id } }));
  socket.ping();
  await once(socket, "pong");
  response.writeHead(202).end(JSON.stringify(accepted));
  await sent;
  const reply = JSON.parse((await answer)[0]);
  assert.equal(reply.id, id);
  assert.equal(reply.error?.code, -32800);
  assert.equal((await call("wasm.run", { module: probe })).result.sequence, 1);
});
