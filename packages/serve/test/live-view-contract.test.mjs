// Drive the HTTP listener and installed upgrade handler with a real run and
// controlled viewer lookups. No runner, browser or desktop is needed.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { Server } from "node:http";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { format } from "node:util";
import { viewerAssets } from "@parcha/pi-browser/live-view";

const moduleOf = (text) => "data:text/javascript," + encodeURIComponent(text);
const shared = moduleOf("export const fixture = {}");
const { fixture } = await import(shared);
const live = new URL("../dist/browser-live.js", import.meta.url).href;
const hooks = registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    if (resolved.url !== live || context.parentURL?.startsWith("data:")) return resolved;
    const url = moduleOf([
      "export * from " + JSON.stringify(live),
      "import { fixture } from " + JSON.stringify(shared),
      "export const liveViewerFor = async (store, key, run, rest) => fixture.page(run, rest)",
      "export const liveViewerById = (store, key, run, id) => fixture.lookup(run, id)",
      "export const proxyLiveUpgrade = (...args) => fixture.proxy(...args)",
    ].join("\n"));
    return { shortCircuit: true, url };
  },
});
const { startServe } = await import("../dist/server.js");
const { LIVE_CSP, OpenViewers } = await import("../dist/browser-live.js");
const { computerViewerAssets } = await import("../dist/computer-viewer.js");
const { ApiError } = await import("../dist/errors.js");
const { openStore } = await import("../dist/store/index.js");
const { mintViewerCredential, viewerCredentialKey } = await import("../dist/viewer-credential.js");
const { call, clientOwnerSession, FAUX, launchFor, scratch, serverLog, withEnv } = await import("./support.mjs");
hooks.deregister();

const now = Date.UTC(2026, 6, 1, 12);
const host = "screen.example";
const origin = "https://" + host;
const id = "ABCDEFGHIJKLMNOPQRSTUV";
const rest = "/v/" + id;
const path = "/v2/runs/run/computer/live";
const browser = "/v2/runs/run/browser/live";
const desktop = { kind: "desktop", id, token: "synthetic-handover" };
const head = Buffer.from([19, 0, 2]);
const digest = (value) => createHash("sha256").update(value).digest("hex");
const denied = (status) => "HTTP/1.1 " + status + "\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";
const missing = (family) => "this run's " + family + " has no live view at that address";

async function setup(t, apiOnly = false) {
  t.mock.timers.enable({ apis: ["Date"], now });
  const seal = Buffer.alloc(32, 42);
  withEnv(t, { AGENTRUN_SEAL_KEY: seal.toString("base64") });
  const stderr = serverLog(t);
  const trace = [], logs = [];
  const warn = (error) => logs.push(error.message);
  process.on("warning", warn);
  t.after(() => process.off("warning", warn));
  t.mock.method(console, "warn", (...args) => logs.push(format(...args)));
  const errors = t.mock.method(ApiError.prototype, "body");
  let upgrade, store;
  const on = Server.prototype.on;
  t.mock.method(Server.prototype, "on", function (event, fn) {
    if (event === "upgrade") upgrade = fn.bind(this);
    return on.call(this, event, fn);
  });
  const server = launchFor(await startServe({
    port: 0, data: await scratch(t), faux: FAUX, probeContainer: { where: "host" },
    ...(apiOnly ? { apiOnly, publicUrl: origin } : { accounts: true, openSetup: true }),
    openStore: async (config) => (store = await openStore(config)),
    log: (line) => logs.push(line),
  }));
  let closed;
  const close = () => (closed ??= server.close());
  t.after(close);
  const { credential } = mintViewerCredential(viewerCredentialKey(seal), "run", now);
  const viewerCookie = "agentrun-viewer=" + credential;
  const local = "127.0.0.1:" + server.port;
  const auth = apiOnly ? { cookie: viewerCookie, origin } : await clientOwnerSession(server);
  const clean = (values) => {
    const text = JSON.stringify(values);
    for (const value of [server.token, seal.toString("base64"), credential, desktop.token, auth.cookie]) {
      assert.ok(!text.includes(value), "private fixture data in output");
    }
  };
  t.after(() => {
    clean([stderr.text(), logs, errors.mock.calls.map((entry) => entry.this.message)]);
    for (const key of Object.keys(fixture)) delete fixture[key];
  });
  await store.agents.create({ id: "desk", name: "Desk" }, { id: "rev", kind: "agentic", body: { instructions: "Look." } });
  await store.runs.create({ id: "run", agentId: "desk", revisionId: "rev" });
  const claim = await store.claim("run", "local", { leaseMs: 600_000 });
  await store.runs.update(claim, { costUsd: 0.125 });
  const receipt = async () => {
    const row = await store.runs.get("run");
    assert.equal(row.costUsd, 0.125);
  };
  const end = () => store.runs.update(claim, { state: "failed", endedAt: now, summary: "Done." });
  const signOut = async () => {
    const out = await call(server.port, { method: "POST", path: "/v2/auth/sign-out", headers: { ...auth, "content-type": "application/json" }, body: {} });
    assert.equal(out.status, 200);
  };
  fixture.page = (run, file) => {
    trace.push(["file", run, file]);
    return desktop;
  };
  fixture.lookup = async (run, name) => {
    trace.push(["lookup", run, name]);
    return desktop;
  };
  function hold() {
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    fixture.lookup = () => {
      entered.resolve();
      return release.promise;
    };
    return { entered: entered.promise, release: () => release.resolve(desktop) };
  }
  t.mock.method(OpenViewers.prototype, "watch", function (socket, check) {
    assert.ok(this instanceof OpenViewers);
    trace.push("watch");
    socket.check = check;
  });
  fixture.proxy = (req, socket, bytes, handover, address, piped, reach) => {
    trace.push("proxy");
    assert.equal(bytes, head);
    assert.equal(handover, desktop);
    assert.equal(address, rest + "/ws");
    assert.equal(reach.run, "run");
    if (req.headers.fail === "before") throw new Error("before");
    piped();
    if (req.headers.fail === "after") throw new Error("after");
    socket.done("connected");
  };
  const headers = { host: apiOnly ? host : local, ...auth };
  function dial(overrides = {}, url = path + rest + "/ws") {
    const req = { url, headers: { ...headers, ...overrides } };
    const result = Promise.withResolvers();
    const socket = Object.assign(new EventEmitter(), {
      destroyed: false, output: [], done: result.resolve, result: result.promise,
      end(bytes) { this.output.push(bytes); this.done(bytes); },
      destroy() { this.destroyed = true; this.done("destroyed"); },
    });
    assert.equal(upgrade(req, socket, head), undefined, "synchronous handoff");
    return socket;
  }
  async function read(url, overrides = {}, method = "GET") {
    const answer = await call(server.port, {
      method, path: url, headers: { ...headers, "x-request-id": "view", ...overrides },
    });
    const { "set-cookie": cookies, ...other } = answer.headers;
    clean([answer.text, other]);
    if (!apiOnly || answer.status !== 200) assert.equal(cookies, undefined);
    return answer;
  }
  return { close, dial, read, signOut, trace, logs, hold, receipt, end, viewerCookie, credential };
}

function refusal(answer, status, code, message) {
  assert.equal(answer.status, status);
  assert.equal(answer.headers["cache-control"], "no-store");
  assert.equal(answer.text, JSON.stringify({ error: { code, message, retryable: false, request_id: "view" } }));
}

function asset(answer, body, type = "text/html", headOnly = false) {
  assert.equal(answer.status, 200);
  assert.equal(answer.headers["content-length"], String(Buffer.byteLength(body)));
  assert.equal(answer.headers["content-type"], type + "; charset=utf-8");
  assert.equal(answer.headers["content-security-policy"], LIVE_CSP);
  assert.equal(answer.headers["cache-control"], "no-store");
  assert.equal(answer.headers["referrer-policy"], "no-referrer");
  assert.equal(answer.headers["x-content-type-options"], "nosniff");
  assert.equal(digest(answer.text), digest(headOnly ? "" : body));
}

test("owner method and session checks precede the page lookup", async (t) => {
  const { read, trace } = await setup(t);
  const page = path + rest;
  const post = await read(page, { cookie: undefined }, "POST");
  refusal(post, 405, "method_not_allowed", "POST is not a method of a run's live view");
  assert.equal(post.headers.allow, "GET, HEAD");
  refusal(await read(page, { cookie: undefined }), 401, "unauthenticated",
    "a run's live computer view takes the owner's password sign-in in the console");
  assert.deepEqual(trace, []);
});

test("owner files select the family, preserve HEAD lengths and never set a viewer cookie", async (t) => {
  const { read, receipt, trace } = await setup(t);
  await receipt();
  asset(await read(path + rest), computerViewerAssets.html);
  asset(await read(path + rest, {}, "HEAD"), computerViewerAssets.html, "text/html", true);
  refusal(await read(browser + rest), 404, "not_found", missing("browser"));
  assert.deepEqual(trace, Array(3).fill(["file", "run", rest]));
  fixture.page = () => ({ ...desktop, kind: undefined });
  asset(await read(browser + rest), viewerAssets.html);
  asset(await read(path + "/viewer.js"), viewerAssets.js, "text/javascript");
  await receipt();
});

test("navigation accepts a missing origin and sets a cookie only after lookup", async (t) => {
  const { read, viewerCookie, credential, receipt } = await setup(t, true);
  await receipt();
  const reply = await read(path + rest + "?viewer=" + credential, { cookie: undefined, origin: undefined });
  asset(reply, computerViewerAssets.html);
  const expected = viewerCookie + "; HttpOnly; SameSite=Strict; Path=/v2/runs/run/computer/live; Max-Age=300";
  assert.equal(digest(JSON.stringify(reply.headers["set-cookie"])), digest(JSON.stringify([expected])));
  asset(await read(path + "/computer-viewer.css"), computerViewerAssets.css, "text/css");
  fixture.page = () => undefined;
  refusal(await read(path + rest), 404, "not_found", missing("computer"));
  await receipt();
});

test("API page refusals keep origin, presence and run end in order", async (t) => {
  const { read, trace, end } = await setup(t, true);
  const page = path + rest;
  refusal(await read(page, { origin: "https://other.example", cookie: undefined }), 403, "forbidden",
    "a run's live view here is opened on this server's public address (AGENTRUN_PUBLIC_URL) alone");
  refusal(await read(page, { cookie: undefined }), 401, "unauthenticated",
    "a run's live view here takes the viewer link its backend minted (POST /v2/runs/{run_id}/computer/viewer)");
  const words = "this viewer link is expired, for another run, or its run has ended: ask for a new one";
  await end();
  refusal(await read(page), 403, "forbidden", words);
  assert.deepEqual(trace, []);
});

test("socket origin is required and refusal status and reason match before any handover", async (t) => {
  const { dial, trace, logs } = await setup(t, true);
  assert.equal(await dial({ origin: undefined }).result, denied("403 Forbidden"));
  assert.equal(await dial({ cookie: undefined }).result, denied("401 Unauthorized"));
  assert.equal(await dial({}, path + rest + "/wrong").result, denied("404 Not Found"));
  assert.deepEqual(logs.filter((l) => l.includes("event=auth_failed")).map((l) => l.match(/reason=([^ ]+)/)[1]),
    ["live_view_origin", "no_credential"]);
  assert.deepEqual(trace, []);
});

test("socket family filters a desktop and the original session stays under watch", async (t) => {
  const { dial, trace, signOut, receipt } = await setup(t);
  await receipt();
  assert.equal(await dial({}, browser + rest + "/ws").result, denied("404 Not Found"));
  const socket = dial();
  assert.equal(await socket.result, "connected");
  assert.deepEqual(trace, [["lookup", "run", id], ["lookup", "run", id], "watch", "proxy"]);
  assert.equal(socket.check(), true);
  await signOut();
  assert.equal(socket.check(), false);
  await receipt();
});

test("a session lost during the lookup is checked again before watching", async (t) => {
  const { dial, hold, signOut, trace } = await setup(t);
  const gate = hold();
  const socket = dial();
  await gate.entered;
  await signOut();
  gate.release();
  assert.equal(await socket.result, denied("401 Unauthorized"));
  assert.deepEqual(trace, []);
});

test("shutdown during lookup destroys the socket before watching", async (t) => {
  const { close, dial, hold, trace } = await setup(t);
  const gate = hold();
  const socket = dial();
  await gate.entered;
  await close();
  gate.release();
  assert.equal(await socket.result, "destroyed");
  assert.deepEqual(socket.output, []);
  assert.deepEqual(trace, []);
});

test("the API watcher follows run end after the opening credential expires", async (t) => {
  const { dial, trace, receipt, end } = await setup(t, true);
  await receipt();
  const socket = dial();
  assert.equal(await socket.result, "connected");
  assert.deepEqual(trace, [["lookup", "run", id], "watch", "proxy"]);
  t.mock.timers.tick(301_000);
  assert.equal(await socket.check(), true);
  assert.equal(await dial().result, denied("403 Forbidden"));
  await receipt();
  await end();
  assert.equal(await socket.check(), false);
});

test("proxy failure writes a 500 only before piping", async (t) => {
  const { dial } = await setup(t);
  assert.equal(await dial({ fail: "before" }).result, denied("500 Internal Server Error"));
  const after = dial({ fail: "after" });
  assert.equal(await after.result, "destroyed");
  assert.deepEqual(after.output, []);
});
