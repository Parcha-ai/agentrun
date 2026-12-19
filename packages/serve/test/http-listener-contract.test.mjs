// Drive the ready listener through loopback. Only the workspace lookup below waits on a test-controlled promise.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";
import { test } from "node:test";
import { ATTACH_PATH } from "@parcha/agentrun-computer";
import { loopDoing } from "../dist/loop-doing.js";
import { callerNow } from "../dist/run-caller.js";
import { openStore } from "../dist/store/index.js";
import { workspaceNow } from "../dist/workspace-scope.js";
import { call, serve, withEnv } from "./support.mjs";

const requestId = "listener-contract";
const workspace = "agentrun-workspace";

async function site(t, options = {}) {
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  t.after(() => { if (listener.listening) listener.close(); });
  const lines = [];
  const server = await serve(t, { runner: false, listener, log: (line) => lines.push(line), ...options });
  const headers = { authorization: "Bearer " + server.token, "x-request-id": requestId };
  function get(path, extra = {}) {
    return call(server.port, { path, headers: { ...headers, ...extra } });
  }
  return { ...server, get, lines, listener };
}

function refusal(reply, status, code, message, scope) {
  assert.equal(reply.status, status, reply.text);
  assert.equal(reply.text, JSON.stringify({ error: { code, message, retryable: false, request_id: requestId } }));
  assert.equal(reply.headers["x-request-id"], requestId);
  assert.equal(reply.headers[workspace], scope);
}

test("the listener sets the request ID before observing a raw-path miss", async (t) => {
  const { listener, get, lines } = await site(t);
  const ids = [];
  listener.prependListener("request", (_req, res) => {
    const once = res.once;
    res.once = function (event, handler) {
      if (event === "finish") ids.push(this.getHeader("x-request-id"));
      return once.call(this, event, handler);
    };
  });
  const raw = "/v2/elsewhere/%2e%2e/health";
  refusal(await get(raw + "?ignore=1"), 404, "not_found", "no route " + raw.slice(3));
  assert.ok(ids.length > 0);
  for (const id of ids) assert.equal(id, requestId);
  assert.equal(lines.filter((line) => line.includes(" event=request ") && line.includes("path=" + raw + " ")).length, 1);
});

test("caller syntax precedes workspace syntax and a wrong workspace bearer is logged once", async (t) => {
  const { get, lines } = await site(t, { apiOnly: true });
  const path = "/v2/runs?ignored=1";
  const wrong = { authorization: "Bearer wrong" };
  refusal(await get(path, { ...wrong, "agentrun-caller": "two words", [workspace]: "two words" }),
    400, "bad_request", "The AgentRun-Caller header is 1 to 128 letters, digits, ':', '.', '_', '@' or '-', sent once.");
  const failures = () => lines.filter((line) => line.includes(" event=auth_failed ")).map((line) => line.slice(line.indexOf("route=")));
  assert.deepEqual(failures(), []);
  refusal(await get(path, { ...wrong, [workspace]: "one" }),
    400, "bad_request", "The AgentRun-Workspace header is taken only on a request a server token (AGENTRUN_TOKENS) opens.");
  assert.deepEqual(failures(), ["route=/v2/runs reason=wrong_token"]);
});

test("malformed workspace syntax wins before a wrong bearer can be logged", async (t) => {
  const { get, lines } = await site(t, { apiOnly: true });
  refusal(await get("/v2/runs", { authorization: "Bearer wrong", [workspace]: "two words" }),
    400, "bad_request", "The AgentRun-Workspace header is 1 to 128 letters, digits, ':', '.', '_' or '-', sent once.");
  assert.deepEqual(lines.filter((line) => line.includes("reason=wrong_token")), []);
});

function workspaceSite(t) {
  const token = randomBytes(24).toString("hex");
  return site(t, { apiOnly: true, tokens: [{ id: "backend", token }], workspaceTokens: ["backend"] });
}

test("a missing workspace is refused before the API-only route check", async (t) => {
  const { get } = await workspaceSite(t);
  refusal(await get("/v2/agents"), 403, "forbidden",
    "This token's every request carries the AgentRun-Workspace header (AGENTRUN_WORKSPACE_TOKENS): send it.");
});

test("a workspace token needs the header and the caller reply names its scope", async (t) => {
  const { get } = await workspaceSite(t);
  refusal(await get("/v2/caller"), 403, "forbidden",
    "This token's every request carries the AgentRun-Workspace header (AGENTRUN_WORKSPACE_TOKENS): send it.");
  const reply = await get("/v2/caller", { [workspace]: "one" });
  assert.equal(reply.status, 200);
  assert.equal(reply.headers[workspace], "one");
  assert.equal(reply.text, '{"kind":"server_token","key":{"id":"backend","name":"backend"},"workspace":{"id":"one","name":"one"}}');
});

test("a refused request leaves the in-flight count when its response closes", { timeout: 30_000 }, async (t) => {
  const { get, listener } = await site(t);
  const path = "/v2/absent";
  const released = [];
  const begin = loopDoing.begin;
  t.mock.method(loopDoing, "begin", function (label) {
    const end = begin.call(this, label);
    if (label !== "GET " + path) return end;
    return () => {
      const before = loopDoing.inFlight();
      end();
      released.push(before - loopDoing.inFlight());
    };
  });
  // Wait for the server's close independently of the callback under test.
  const closed = Promise.withResolvers();
  listener.prependOnceListener("request", (_req, res) => res.once("close", closed.resolve));
  refusal(await get(path), 404, "not_found", "no route /absent");
  await closed.promise;
  assert.deepEqual(released, [1]);
});

test("overlapping reads keep their caller and workspace through a lookup and its refusal", { timeout: 120_000 }, async (t) => {
  let store;
  const { get } = await site(t, { apiOnly: true, openStore: async (options) => (store = await openStore(options)) });
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const seen = [];
  const lookup = store.runs.workspace;
  t.mock.method(store.runs, "workspace", async function (id) {
    if (id === "first") {
      started.resolve();
      await release.promise;
    }
    const result = await lookup.call(this, id);
    if (id === "first" || id === "second") seen.push([id, callerNow(), workspaceNow()]);
    return result;
  });
  const first = get("/v2/runs/first", { "agentrun-caller": "alice", [workspace]: "one" });
  try {
    assert.equal(await Promise.race([started.promise, first]), undefined, "first request missed the workspace lookup");
    refusal(await get("/v2/runs/second", { "agentrun-caller": "bob", [workspace]: "two" }),
      404, "not_found", "no run second", "two");
  } finally {
    release.resolve();
  }
  refusal(await first, 404, "not_found", "no run first", "one");
  assert.deepEqual(seen, [["second", "token:default/bob", "two"], ["first", "token:default/alice", "one"]]);
  assert.equal(workspaceNow(), undefined);
  assert.equal(callerNow(), undefined);
});

function upgrade(t, port, path, host = "127.0.0.1") {
  const socket = connect({ host: "127.0.0.1", port });
  t.after(() => socket.destroy());
  return new Promise((resolve, reject) => {
    let reply = "";
    socket.setEncoding("latin1");
    socket.on("data", (chunk) => { reply += chunk; });
    socket.once("error", reject);
    socket.once("end", () => resolve(reply));
    socket.setTimeout(15_000, () => socket.destroy(new Error("upgrade reply did not end for " + path)));
    socket.once("connect", () => socket.write(
      `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
    ));
  });
}

test("an upgrade checks Host before the share profile", async (t) => {
  const { port } = await site(t, { shareHost: true, publicUrl: "https://share.example" });
  const end = "\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";
  assert.equal(await upgrade(t, port, ATTACH_PATH, "unknown.example"), "HTTP/1.1 403 Forbidden" + end);
  assert.equal(await upgrade(t, port, ATTACH_PATH), "HTTP/1.1 404 Not Found" + end);
});

test("pane and machine upgrades reach their own token checks on the API listener", async (t) => {
  withEnv(t, { AGENTRUN_EXPERIMENTAL_CODEX_TUI: "1" });
  const { port, lines } = await site(t, { apiOnly: true });
  const pane = "/v2/runs/desk/attach/codex";
  assert.equal(await upgrade(t, port, pane), "HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  assert.match(await upgrade(t, port, ATTACH_PATH), /^HTTP\/1\.1 401 Unauthorized\r\n/);
  assert.deepEqual(lines.filter((line) => line.includes(" event=auth_failed ")).map((line) => line.slice(line.indexOf("route="))),
    ["route=" + pane + " reason=agent_attach", "route=" + ATTACH_PATH + " reason=attach_token"]);
});

test("the embedded device socket is available only on an API listener with a reservation", async (t) => {
  const path = "/v2/embedded-device/attach";
  const vars = ["AGENTRUN_EMBEDDED_GRANT", "AGENTRUN_EMBEDDED_GRANTS"];
  withEnv(t, {}, vars);
  const missing = await site(t, { apiOnly: true });
  assert.match(await upgrade(t, missing.port, path), /^HTTP\/1\.1 404 Not Found\r\n/);

  const device = { workspace: "studio:one", computer: "cmp-abcdefghijkmnpqr", profile: "board.v1" };
  withEnv(t, { AGENTRUN_EMBEDDED_GRANTS: JSON.stringify([device]) }, vars);
  const local = await site(t);
  assert.match(await upgrade(t, local.port, path), /^HTTP\/1\.1 404 Not Found\r\n/);

  const api = await site(t, { apiOnly: true });
  assert.match(await upgrade(t, api.port, path), /^HTTP\/1\.1 401 Unauthorized\r\n/);
  assert.match(await upgrade(t, api.port, ATTACH_PATH), /^HTTP\/1\.1 401 Unauthorized\r\n/);
  assert.match(await upgrade(t, api.port, path + "/other"), /^HTTP\/1\.1 404 Not Found\r\n/);
});
