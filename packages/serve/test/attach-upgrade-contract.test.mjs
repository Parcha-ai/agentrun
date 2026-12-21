// Capture the listeners installed by the server and runner, then drive them with
// in-memory sockets. A deferred pane and a fake machine replace the two peers.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { Server } from "node:http";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { format } from "node:util";
import { ATTACH_PATH } from "@parcha/agentrun-computer";

const moduleOf = (text) => "data:text/javascript," + encodeURIComponent(text);
const shared = moduleOf("export const fixture = {}");
const { fixture } = await import(shared);
const panes = new URL("../dist/agent-attach.js", import.meta.url).href;
const machines = new URL("../dist/computer-attach.js", import.meta.url).href;
const hooks = registerHooks({
  resolve(specifier, context, next) {
    const result = next(specifier, context);
    const { url } = result;
    if (context.parentURL?.startsWith("data:") || (url !== panes && url !== machines)) return result;
    const source = [
      "export * from " + JSON.stringify(url),
      "import { fixture } from " + JSON.stringify(shared),
      ...(url === panes ? [
        "export const paneAttach = (store, key, id, cli, { signal }) => fixture.wait(id, cli, signal)",
        "export const proxyAgentAttach = (...args) => fixture.proxy(...args)",
      ] : [
        "import { createAttachRoutes as create } from " + JSON.stringify(url),
        "export const createAttachRoutes = options => fixture.machine(create(options))",
      ]),
    ];
    return { shortCircuit: true, url: moduleOf(source.join("\n")) };
  },
});
const { serve, serverLog, withEnv } = await import("./support.mjs");
const { startRunnerRelay } = await import("../dist/dial-relay.js");
const { relayKeyOf, relayProofHeaders } = await import("../dist/live-reach.js");
const { sha256Hex } = await import("../dist/computer-attach.js");
const { OpenViewers } = await import("../dist/browser-live.js");
hooks.deregister();

const pane = "/v2/runs/desk/attach/codex";
const front = Buffer.from([0, 254, 1]);
const handover = { cli: "codex", token: "synthetic-pane-value" };
const denied = (status) => "HTTP/1.1 " + status + "\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";
const absent = denied("404 Not Found");
const forbidden = denied("403 Forbidden");
const bare = "HTTP/1.1 401 Unauthorized\r\nConnection: close\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: 0\r\n\r\n";
const detailed = "HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nx-first: A\r\nx-second: B\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: 5\r\n\r\nCafé";

/** Until the route has asked for the pane: past its checks, which read the store and the harnesses offered. */
async function asked(check) {
  for (let i = 0; i < 400 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(check(), "the route never asked for the pane");
}

function attempt(upgrade, url, headers = {}) {
  const req = { url, headers: { host: "127.0.0.1", ...headers } };
  const finished = Promise.withResolvers();
  const socket = Object.assign(new EventEmitter(), {
    output: [], destroyed: false, finished: finished.promise,
    end(text) { this.output.push(text); finished.resolve(); },
    destroy() { this.destroyed = true; },
  });
  assert.equal(upgrade(req, socket, front), undefined, "upgrade returns synchronously");
  return socket;
}

async function setup(t, shareHost = false) {
  const trace = [], logs = [], listeners = [], pending = [];
  const stderr = serverLog(t);
  const warn = (error) => logs.push(error.message);
  process.on("warning", warn);
  t.after(() => process.off("warning", warn));
  t.mock.method(console, "warn", (...args) => logs.push(format(...args)));
  withEnv(t, { AGENTRUN_EXPERIMENTAL_CODEX_TUI: "1", AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const on = Server.prototype.on;
  t.mock.method(Server.prototype, "on", function (name, fn) {
    if (name === "upgrade") listeners.push(fn.bind(this));
    return on.call(this, name, fn);
  });
  fixture.machine = (routes) => {
    routes.upgrade = function (req, socket, head, deny) {
      assert.equal(this, routes);
      assert.equal(head, front);
      trace.push("machine");
      if (req.headers.detail) deny("426 Upgrade Required", "Café", { "x-first": "A", "x-second": "B" });
      else deny("401 Unauthorized");
    };
    return routes;
  };
  fixture.wait = (id, cli, signal) => {
    trace.push([id, cli]);
    const gate = Promise.withResolvers();
    pending.push({ signal, ...gate });
    return gate.promise;
  };
  t.mock.method(OpenViewers.prototype, "watch", function (socket, check) {
    assert.ok(this instanceof OpenViewers);
    trace.push("watch");
    socket.check = check;
  });
  fixture.proxy = (req, socket, head, value, reach, piped) => {
    trace.push("proxy");
    assert.equal(head, front);
    assert.equal(value, handover);
    assert.equal(reach.run, "desk");
    if (req.headers.fail === "before") throw new Error("before");
    piped();
    if (req.headers.fail === "after") throw new Error("after");
    socket.connected = true;
  };
  const scoped = randomBytes(24).toString("hex");
  const server = await serve(t, {
    runner: false,
    ...(shareHost ? { shareHost } : {
      apiOnly: true, workspaceTokens: ["scoped"],
      tokens: [{ id: "owner", token: randomBytes(24).toString("hex") }, { id: "scoped", token: scoped }],
    }),
    log: (line) => {
      logs.push(line);
      if (line.includes("event=auth_failed")) trace.push(line.match(/reason=([^ ]+)/)?.[1]);
    },
  });
  const upgrade = listeners.at(-1);
  const owner = { authorization: "Bearer " + server.token };
  const dial = (url = pane, headers) => attempt(upgrade, url, { ...owner, ...headers });
  t.after(() => {
    const text = JSON.stringify([stderr.text(), logs]);
    for (const secret of [scoped, server.token, handover.token]) assert.ok(!text.includes(secret), "private value in logs");
    for (const name of ["wait", "proxy", "machine"]) delete fixture[name];
  });
  return { server, scoped, dial, trace, pending, listeners };
}

test("host, id, token and workspace guards precede pane lookup; Codex's route needs no experiment flag", { timeout: 30_000 }, async (t) => {
  const { scoped, dial, trace } = await setup(t);
  assert.deepEqual(dial(pane, { host: "other.example" }).output, [forbidden]);
  // A Codex-harness run's own session takes the TUI with no experiment: the route is served, its guards first.
  process.env.AGENTRUN_EXPERIMENTAL_CODEX_TUI = "0";
  assert.deepEqual(dial(pane, { authorization: undefined }).output, [denied("401 Unauthorized")]);
  process.env.AGENTRUN_EXPERIMENTAL_CODEX_TUI = "1";
  assert.deepEqual(dial("/v2/runs/bad%/attach/codex", { authorization: undefined }).output, [absent]);
  assert.deepEqual(dial(pane, { authorization: undefined }).output, [denied("401 Unauthorized")]);
  assert.deepEqual(dial(pane, { "agentrun-workspace": "bad/team" }).output, [forbidden]);
  assert.deepEqual(dial(pane, { authorization: "Bearer " + scoped }).output, [forbidden]);
  const missing = dial(pane, { "agentrun-workspace": "team" });
  await missing.finished; // A valid workspace now checks the run's membership in the store.
  assert.deepEqual(missing.output, [forbidden]);
  assert.deepEqual(dial("/v2/runs/desk/browser/live/v/fixture/ws").output, [absent]);
  assert.deepEqual(trace, ["agent_attach", "agent_attach"]);
});

test("a share host refuses both upgrades before dispatch", async (t) => {
  const { dial, trace } = await setup(t, true);
  assert.deepEqual(dial().output, [absent]);
  assert.deepEqual(dial(ATTACH_PATH).output, [absent]);
  assert.deepEqual(trace, []);
});

test("a pane is watched before piping and a missing handover is a 404", async (t) => {
  const { dial, pending, trace } = await setup(t);
  const first = dial(pane + "?view=small");
  const second = dial();
  await asked(() => trace.length === 2);
  assert.deepEqual(trace, [["desk", "codex"], ["desk", "codex"]]);
  pending[0].resolve(handover);
  pending[1].resolve(undefined);
  await Promise.all(pending.map((gate) => gate.promise));
  assert.deepEqual(trace.slice(2), ["watch", "proxy"]);
  assert.equal(first.connected, true);
  assert.equal(await first.check(), false, "the fixture has no running row");
  assert.deepEqual(first.output, []);
  assert.deepEqual(second.output, [absent]);
});

test("end and close separately abort only their own pane wait", async (t) => {
  const { dial, pending } = await setup(t);
  const one = dial(), two = dial(), three = dial();
  await asked(() => pending.length === 3);
  one.emit("end");
  assert.deepEqual(pending.map((p) => p.signal.aborted), [true, false, false]);
  two.emit("close");
  assert.deepEqual(pending.map((p) => p.signal.aborted), [true, true, false]);
  three.destroy();
  pending[0].resolve(undefined);
  pending[1].resolve(undefined);
  pending[2].resolve(handover);
  await Promise.all(pending.map((gate) => gate.promise));
  assert.equal(three.connected, undefined);
});

test("shutdown aborts a wait and closing is read again when its handover arrives", async (t) => {
  const { server, dial, pending, trace } = await setup(t);
  const socket = dial();
  await asked(() => pending.length === 1);
  await server.stop();
  assert.equal(pending[0].signal.aborted, true);
  pending[0].resolve(handover);
  await pending[0].promise;
  assert.equal(socket.destroyed, true);
  assert.deepEqual(socket.output, []);
  assert.deepEqual(trace, [["desk", "codex"]]);
});

test("only failure before piping can write an HTTP status", async (t) => {
  const { dial, pending } = await setup(t);
  const before = dial(pane, { fail: "before" });
  const after = dial(pane, { fail: "after" });
  await asked(() => pending.length === 2);
  for (const gate of pending) gate.resolve(handover);
  await Promise.all(pending.map((gate) => gate.promise));
  assert.deepEqual(before.output, [denied("500 Internal Server Error")]);
  assert.equal(before.destroyed, false);
  assert.deepEqual(after.output, []);
  assert.equal(after.destroyed, true);
});

test("machine refusals preserve defaults, UTF-8 length and header order, logging only a 401", async (t) => {
  const { dial, trace } = await setup(t);
  assert.deepEqual(dial(ATTACH_PATH).output, [bare]);
  assert.deepEqual(dial(ATTACH_PATH, { detail: "yes" }).output, [detailed]);
  assert.deepEqual(trace, ["machine", "attach_token", "machine"]);
});

test("the runner relay writes the same empty and detailed refusals", async (t) => {
  const { server, trace, listeners } = await setup(t);
  const runner = "local", incarnation = "first";
  const sealKey = randomBytes(32);
  const now = Date.UTC(2026, 6, 1);
  const relay = await startRunnerRelay({
    runner, presence: { incarnation, relay: async () => {} }, store: server.store,
    env: { AGENTRUN_PUBLIC_URL: server.url }, sealKey, now: () => now,
  });
  assert.ok(relay);
  t.after(() => relay.close());
  const upgrade = listeners.at(-1);
  for (const [detail, expected] of [["", bare], ["yes", detailed]]) {
    const token = randomBytes(24).toString("hex");
    const to = { runner, incarnation, tokenSha256: sha256Hex(token) };
    const headers = relayProofHeaders(relayKeyOf(sealKey), to, now);
    const socket = attempt(upgrade, ATTACH_PATH, { ...headers, authorization: "Bearer " + token, detail });
    assert.deepEqual(socket.output, [expected]);
  }
  assert.deepEqual(trace, ["machine", "machine"]);
});
