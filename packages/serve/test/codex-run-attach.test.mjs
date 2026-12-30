import { randomUUID } from "node:crypto";
// The Codex TUI on a regular Codex-harness run (docs/codex-attach.md, runner/codex-run-front.ts): one run, one session.
// The attach route (GET /v2/runs/{id}/attach/codex) takes such a run with no experiment flag and the checks of a pane's
// attach; the run's front takes the session's token alone; a client's turns are the run's own messages; and the run holds
// for its clients only within its bounds.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { loseClaim, raw, releasedRunners } from "./store-target.mjs";
import { WebSocket, WebSocketServer } from "ws";
import { dueWake, hasWoken, wakeAtPause } from "./goes-on-support.mjs";
import { mintSecret } from "../dist/standard-webhooks.js";
import { hookServer } from "./trigger-support.mjs";
import { agent, call, client, cookieOf, follow, scratch, serve, startInProcessRunner, withEnv } from "./support.mjs";
import { copyStandIn } from "../../run-adapters-codex/test/stand-in.mjs";
import { stranger } from "./fixtures/stranger.mjs";
import { putAgentAttach, readAgentAttach } from "../dist/agent-attach.js";
import { launchBody } from "../dist/run-launch.js";
import { streamingSandbox } from "./fixtures/streaming-sandbox.mjs";
import { runFolder } from "../dist/workspace/index.js";
import { ATTACH_ASKED_MAX, ATTACH_FIRST_MS, ATTACH_HOLD_GRACE_MS, ATTACH_SEND_MAX, startRunFront, WITHHELD_ANSWER } from "../dist/runner/codex-run-front.js";
import { findCodex } from "../../run-adapters-codex/dist/binary.js";
import { CodexAttachHub } from "../../run-adapters-codex/dist/attach.js";
import { afterHold, holdWhile } from "../dist/runner/adapter-loop.js";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { verifyCodexBinary } from "../../run-adapters-codex/dist/verify.js";
import { summarizeRollout } from "../../run-adapters-codex/dist/rollout.js";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { rawConversations } from "../dist/runner/journal-reader.js";

// The pinned Codex, for the one row that runs it: without it here that row skips; with AGENTRUN_CODEX_REQUIRE_BINARY=1
// (CI) it fails.
const pinned = verifyCodexBinary(findCodex());
const noCodex = pinned instanceof Error && process.env.AGENTRUN_CODEX_REQUIRE_BINARY !== "1" ? pinned.message : false;

const until = async (check, what, ms = 30_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (await check()) return;
  assert.fail(`timed out: ${what}`);
};
const secret = () => randomBytes(32).toString("base64url");
const team = "org:team.one";

// The route, on a server with no runner: a loopback session handed over in the run's runner's place.

async function routeServer(t, { apiOnly = true, accounts = false, panes = false } = {}) {
  const key = randomBytes(32);
  // No AGENTRUN_EXPERIMENTAL_CODEX_TUI unless panes are asked for: a Codex-harness run's attach needs none.
  withEnv(t, { AGENTRUN_SEAL_KEY: key.toString("base64"), ...(panes ? { AGENTRUN_EXPERIMENTAL_CODEX_TUI: "1" } : {}) }, ["AGENTRUN_EXPERIMENTAL_CODEX_TUI", "AGENTRUN_SERVE_HARNESSES"]);
  const scoped = secret();
  const admin = secret();
  const server = await serve(t, { runner: false, apiOnly, workspaceTokens: apiOnly ? ["scoped"] : [], tokens: [{ id: "admin", token: admin }, { id: "scoped", token: scoped }], ...(accounts ? { accounts: true, openSetup: true } : {}) });
  const { store, url } = server;
  await store.agents.create({ id: "coder", name: "Coder", workspace: team }, { id: "codex-rev", kind: "agentic", body: { instructions: "Answer.", harness: "codex" } });
  await store.agents.create({ id: "plain", name: "Plain", workspace: team }, { id: "plain-rev", kind: "agentic", body: { instructions: "Answer." } });
  /** A run of `agentId` (`extra` on its launch), claimed, and its session handed over: an echo on loopback, which keeps
   *  what reached it and its peers. */
  async function running(id, agentId, extra = {}) {
    const claim = await made(id, agentId, extra);
    const session = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(session, "listening");
    t.after(() => session.close());
    const received = [];
    const peers = [];
    session.on("connection", (peer) => (peers.push(peer), peer.on("message", (bytes) => (received.push(String(bytes)), peer.send(bytes)))));
    assert.equal(await putAgentAttach(store, key, claim, { cli: "codex", port: session.address().port, token: secret() }), true);
    return { claim, session, received, peers };
  }
  async function made(id, agentId, extra = {}) {
    const body = launchBody({ input: { content: "" }, title: "t", place: { mode: "runner" }, ...extra });
    await store.runs.create({ id, agentId, revisionId: agentId === "coder" ? "codex-rev" : "plain-rev", workspace: team }, { body });
    return store.claim(id, "runner", { leaseMs: 60_000 });
  }
  /** A console key (a member's, made from the console's session): not this server's token. */
  async function consoleKey() {
    const origin = `http://127.0.0.1:${server.port}`;
    const setup = await call(server.port, { method: "POST", path: "/v2/setup", headers: { origin, "content-type": "application/json" }, body: { password: "not-a-secret" } });
    const key = await client(server.baseUrl, null)("POST", "/settings/api-keys", { name: "member" }, { origin, cookie: cookieOf(setup) });
    assert.equal(key.status, 201, JSON.stringify(key.body));
    return key.body.api_key;
  }
  function dial(run, { bearer = scoped, workspace = apiOnly ? team : undefined, extra = {} } = {}) {
    const headers = { authorization: `Bearer ${bearer}`, ...(workspace !== undefined ? { "AgentRun-Workspace": workspace } : {}), ...extra };
    const ws = new WebSocket(`${url.replace(/^http/, "ws")}/v2/runs/${run}/attach/codex`, { headers, handshakeTimeout: 10_000 });
    t.after(() => ws.terminate());
    return ws;
  }
  /** The route's answer to an upgrade on `run`, byte for byte: what came before the route closed, or before `ms` passed. */
  function raw(run, { bearer = scoped, workspace = apiOnly ? team : undefined, ms = 5_000 } = {}) {
    return new Promise((resolve, reject) => {
      const socket = connect(server.port, "127.0.0.1");
      const chunks = [];
      socket.on("data", (chunk) => chunks.push(chunk)).once("error", reject);
      socket.once("close", () => resolve(Buffer.concat(chunks).toString("latin1")));
      const lines = [`GET /v2/runs/${run}/attach/codex HTTP/1.1`, `Host: 127.0.0.1:${server.port}`, `Authorization: Bearer ${bearer}`, ...(workspace !== undefined ? [`AgentRun-Workspace: ${workspace}`] : [])];
      socket.write([...lines, "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`, "Sec-WebSocket-Version: 13", "", ""].join("\r\n"));
      setTimeout(() => socket.destroy(), ms).unref();
    });
  }
  /** POST /runs/{run}/messages as `bearer`: its status. */
  const message = async (run, bearer, headers = {}) => (await call(server.port, { method: "POST", path: `/v2/runs/${run}/messages`, headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json", ...(apiOnly ? { "AgentRun-Workspace": team } : {}), ...headers }, body: { content: "hi" } })).status;
  return { server, store, key, admin, scoped, running, made, consoleKey, dial, raw, message };
}

/** The route's answer: 101 and an echo of "hello", or its refusal's status and body. */
function outcome(ws) {
  return new Promise((resolve, reject) => {
    ws.once("error", reject);
    ws.once("open", () => {
      ws.send("hello");
      ws.once("message", (reply) => (ws.close(), resolve({ status: 101, reply: String(reply) })));
    });
    ws.once("unexpected-response", (_req, res) => text(res).then((body) => resolve({ status: res.statusCode, body }), reject));
  });
}

test("a regular Codex-harness run (no pane) attaches through the route with no experiment flag, and exchanges frames with its session", async (t) => {
  const { running, dial } = await routeServer(t);
  await running("run-a", "coder");
  assert.deepEqual(await outcome(dial("run-a")), { status: 101, reply: "hello" });
});

test("the attach route forwards the wake header only on a deliberate attach", async (t) => {
  const { running, dial } = await routeServer(t);
  const { session } = await running("run-a", "coder");
  const seen = [];
  session.on("connection", (_, req) => seen.push(req.headers["agentrun-wake"]));
  for (const extra of [{ "agentrun-wake": "1" }, {}]) {
    assert.deepEqual(await outcome(dial("run-a", { extra })), { status: 101, reply: "hello" });
  }
  assert.deepEqual(seen, ["1", undefined]);
});

test("a caller without the run's message rights is refused: another workspace (as a missing run), and on an open-egress run any caller but the server's token", async (t) => {
  const { running, dial } = await routeServer(t);
  await running("run-a", "coder");
  const foreign = await outcome(dial("run-a", { workspace: "org:other" }));
  assert.equal(foreign.status, 403);
  assert.deepEqual(await outcome(dial("missing", { workspace: "org:other" })), foreign, "another workspace's run looks missing");
  assert.equal((await outcome(dial("run-a", { bearer: secret() }))).status, 401, "a bearer the server does not know");
});

test("the attach is refused exactly where POST /runs/{id}/messages is, for each kind of caller: open egress, and a harness the server no longer offers", async (t) => {
  // As POST /runs/{id}/messages refuses it (refuseOpenRun): a run whose computer has open egress takes a server token's
  // alone. A console key attaches to a listed run as the server's token does.
  const keyed = await routeServer(t, { apiOnly: false, accounts: true });
  const member = await keyed.consoleKey();
  await keyed.running("run-open", "coder", { egress: "open" });
  await keyed.running("run-listed", "coder");
  const scoped = await routeServer(t);
  await scoped.running("run-open", "coder", { egress: "open" });
  const kinds = [
    ["a console key, open egress", keyed, "run-open", member, {}, 409],
    ["the server's token, open egress", keyed, "run-open", keyed.admin, {}, 101],
    ["the server's token for a person, open egress", keyed, "run-open", keyed.admin, { "AgentRun-Caller": "someone" }, 101],
    ["a console key, a listed run", keyed, "run-listed", member, {}, 101],
    ["a workspace token, open egress", scoped, "run-open", scoped.scoped, {}, 101],
  ];
  for (const [name, at, run, bearer, extra, status] of kinds) {
    const attach = (await outcome(at.dial(run, { bearer, extra }))).status;
    const sent = await at.message(run, bearer, extra);
    assert.deepEqual({ attach, refused: sent === 409 }, { attach: status, refused: status === 409 }, `${name}: attach ${attach}, message ${sent}`);
  }
  // A harness the server stopped offering (harness-allow.ts): no message, so no attach.
  process.env.AGENTRUN_SERVE_HARNESSES = "pi";
  assert.deepEqual([(await outcome(keyed.dial("run-listed", { bearer: member }))).status, await keyed.message("run-listed", member)], [409, 409]);
});

test("an attach closes once its caller's key is revoked, and nothing reaches the session after", async (t) => {
  const keyed = await routeServer(t, { apiOnly: false, accounts: true });
  const member = await keyed.consoleKey();
  const { received, peers } = await keyed.running("run-k", "coder");
  const ws = keyed.dial("run-k", { bearer: member });
  await once(ws, "open");
  ws.send("before");
  await once(ws, "message");
  const revoked = await call(keyed.server.port, { method: "DELETE", path: "/v2/caller", headers: { authorization: `Bearer ${member}` } });
  assert.ok(revoked.status === 204 || revoked.status === 200, `revoked: ${revoked.status}`);
  const closed = await Promise.race([once(ws, "close").then(() => true), new Promise((r) => setTimeout(r, 2_500, false))]);
  assert.equal(closed, true, "closed within LIVE_RECHECK_MS of the revoke");
  await until(() => peers.every((peer) => peer.readyState === WebSocket.CLOSED), "the session's side closed with it", 2_000);
  assert.deepEqual(received, ["before"]);
});

test("a run that takes no Codex client is answered as a missing run, byte for byte: another harness's run, a pane with panes off, an ended run", async (t) => {
  const { running, made, raw, store } = await routeServer(t);
  const missing = await raw("no-such-run");
  assert.match(missing, /^HTTP\/1\.1 403 Forbidden\r\n/);
  // Another harness's run: its runner opens no Codex front, and the route reads its launch, never a hand-over.
  await made("run-plain", "plain");
  assert.equal(await raw("run-plain"), missing, "another harness's run");
  // A pane, live, with panes off (AGENTRUN_EXPERIMENTAL_CODEX_TUI): no way in but a Codex-harness run's.
  await running("run-pane", "coder", { pane: "codex" });
  assert.equal(await raw("run-pane"), missing, "a pane with panes off");
  // An ended Codex run in another workspace.
  await store.runs.update(await made("run-done", "coder"), { state: "ended" });
  assert.equal(await raw("run-done", { workspace: "org:other" }), missing, "an ended run elsewhere");
  assert.match(await raw("run-done"), /^HTTP\/1\.1 404 Not Found\r\n/, "an ended run of its own: no session");
  // Off a scoped server, a missing run's words for each.
  const open = await routeServer(t, { apiOnly: false });
  await open.made("run-plain", "plain");
  await open.running("run-pane", "coder", { pane: "codex" });
  const nothing = await open.raw("no-such-run", { bearer: open.admin });
  assert.match(nothing, /^HTTP\/1\.1 404 Not Found\r\n/);
  for (const run of ["run-plain", "run-pane"]) assert.equal(await open.raw(run, { bearer: open.admin }), nothing, run);
  // With panes on, a pane attaches as it always has.
  const panes = await routeServer(t, { panes: true });
  await panes.running("run-pane", "coder", { pane: "codex" });
  assert.deepEqual(await outcome(panes.dial("run-pane")), { status: 101, reply: "hello" });
});

test("a session's hand-over opens for its own run and claim alone: not under another run's row, nor once the run is claimed again", async (t) => {
  const { store, key, made } = await routeServer(t);
  const first = await made("run-s", "coder");
  assert.equal(await putAgentAttach(store, key, first, { cli: "codex", port: 40001, token: secret() }), true);
  assert.ok(await readAgentAttach(store, key, "run-s", "codex"), "its own run reads it");
  // The same sealed token planted under another run's claim does not open there.
  const [{ sealed }] = await store.agentAttaches.of("run-s");
  assert.equal(await store.agentAttaches.put(await made("run-t", "coder"), { cli: "codex", port: 40002, sealed }), true);
  assert.equal(await readAgentAttach(store, key, "run-t", "codex"), undefined, "another run's row");
  // The same runner claims run-s again: only the epoch tells the two claims apart.
  await store.release(first, { state: "queued" });
  const again = await store.claim("run-s", "runner", { leaseMs: 60_000 });
  assert.notEqual(again.epoch, first.epoch);
  assert.equal(await readAgentAttach(store, key, "run-s", "codex"), undefined, "the earlier claim's token is not served");
  assert.equal(await putAgentAttach(store, key, first, { cli: "codex", port: 40003, token: secret() }), false, "the stale claim hands nothing over");
});

// The front, alone: a session that echoes each request.

async function echoFront(t, more = {}) {
  let joins = 0;
  const front = await startRunFront({
    session: { attach: (client) => (joins++, { receive: (m) => client.send({ id: m.id, result: { said: "hold-me", echo: m.method } }), close: () => {} }) },
    door: { submit: async () => {}, interrupt: async () => {} },
    listen: { bind: "127.0.0.1" },
    redact: (text) => text.replaceAll("hold-me", "[redacted]"),
    ...more,
  });
  t.after(() => front.close());
  return { front, joins: () => joins };
}

function dialFront(t, front, bearer, extra = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${front.port}`, { headers: bearer === undefined ? {} : { authorization: `Bearer ${bearer}`, ...extra } });
    t.after(() => ws.terminate());
    ws.once("open", () => resolve({ status: 101, ws }));
    ws.once("unexpected-response", (_req, res) => resolve({ status: res.statusCode }));
    // A connection dropped before its handshake answers (status 0), never left waiting.
    ws.once("error", (error) => resolve({ status: 0, error: error.code ?? error.message }));
  });
}

test("the front opens for the session's token alone, and a caller it refuses never reaches the session", async (t) => {
  const { front, joins } = await echoFront(t);
  for (const bearer of [undefined, secret(), `${front.token}x`, front.token.slice(1)]) assert.equal((await dialFront(t, front, bearer)).status, 401);
  assert.equal(joins(), 0);
  const { status, ws } = await dialFront(t, front, front.token);
  assert.equal(status, 101);
  ws.send(JSON.stringify({ id: 1, method: "model/list", params: {} }));
  const [reply] = await once(ws, "message");
  assert.deepEqual(JSON.parse(String(reply)), { id: 1, result: { said: "[redacted]", echo: "model/list" } }, "through the run's redactor");
  assert.equal(joins(), 1);
});

test("the front holds the run while a client is attached, with no cap; then the grace past the last client, and a first client's wait", async (t) => {
  assert.deepEqual([ATTACH_HOLD_GRACE_MS, ATTACH_FIRST_MS], [30_000, 120_000]);
  const { front } = await echoFront(t, { graceMs: 200 });
  assert.equal(front.held(), false, "no client yet, and no first wait asked");
  const { ws } = await dialFront(t, front, front.token);
  assert.equal(front.held(), true);
  assert.equal(front.held(Date.now() + 10 * 3_600_000), true, "no idle cap while the client is here");
  const capped = (await echoFront(t, { idleMs: 60_000 })).front;
  await dialFront(t, capped, capped.token);
  assert.equal(capped.held(Date.now() + 60_001), false, "an idle bound applies only when a caller names one");
  ws.close();
  await once(ws, "close");
  await until(() => front.held() === true, "within the grace");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(front.held(), false, "past the grace");
  const waiting = (await echoFront(t, { firstMs: 5_000 })).front;
  assert.equal(waiting.held(), true, "a run with no input waits for its first client");
  assert.equal(waiting.held(Date.now() + 5_001), false, "and no longer than that");
});

// The run's record hears of a client's stop before the turn does (a runner may be lost in between), by either road: the
// run's own stop, and Codex's of its main thread alone while sub-agents work, which reaches no door.
for (const [road, method, order] of [["the run's turn", "stop", ["pressed", "stopped"]], ["Codex's main thread alone", "turn/interrupt", ["pressed", "sent on"]]]) {
  test(`a client's stop of ${road} is told as it is pressed, before the turn is stopped`, async (t) => {
    const heard = [];
    const session = { attach: (_client, door) => ({ receive: (m) => (m.method === "stop" ? void door.interrupt() : heard.push("sent on")), close: () => {} }) };
    const { front } = await echoFront(t, { session, pressed: async () => { heard.push("pressed"); await new Promise((resolve) => setTimeout(resolve, 20)); }, door: { submit: async () => {}, interrupt: async () => void heard.push("stopped") } });
    const { ws } = await dialFront(t, front, front.token);
    ws.send(JSON.stringify({ id: 1, method, params: { threadId: "t", turnId: "u" } }));
    await until(() => heard.length === 2, "both");
    assert.deepEqual(heard, order);
  });
}

test("a stop that names an earlier turn than its thread's latest is not told as one of the turn that runs; one that names that turn, or none, is", async (t) => {
  const heard = [];
  let tell;
  const session = { attach: (client) => ((tell = client.send), { receive: (m) => heard.push(m.id), close: () => {} }) };
  const { front } = await echoFront(t, { session, pressed: async () => void heard.push("pressed"), door: { submit: async () => {}, interrupt: async () => {} } });
  const { ws } = await dialFront(t, front, front.token);
  const begins = (threadId, id) => tell({ method: "turn/started", params: { threadId, turn: { id, items: [], status: "inProgress" } } });
  const stop = async (id, params) => { ws.send(JSON.stringify({ id, method: "turn/interrupt", params })); await until(() => heard.includes(id), `stop ${id}`); return heard.splice(0); };
  assert.deepEqual(await stop(1, { threadId: "t", turnId: "a" }), ["pressed", 1], "no turn told yet");
  begins("t", "a");
  begins("t", "b");
  begins("sub", "c");
  assert.deepEqual(await stop(2, { threadId: "t", turnId: "a" }), [2]);
  assert.deepEqual(await stop(3, { threadId: "t", turnId: "b" }), ["pressed", 3]);
  assert.deepEqual(await stop(4, { threadId: "t" }), ["pressed", 4]);
});

test("the front drops a client it no longer hears from, and keeps one that answers its pings", async (t) => {
  const { front } = await echoFront(t, { graceMs: 200, liveness: { heartbeatMs: 50, silentMs: 300 } });
  const live = (await dialFront(t, front, front.token)).ws;
  const gone = (await dialFront(t, front, front.token)).ws;
  // A laptop shut mid-session: the socket stays open, but nothing answers.
  gone._socket.pause();
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(front.held(), true, "the answering client still holds the run");
  live.terminate();
  await until(() => front.held() === false, "the silent client dropped, and the grace past it over", 5_000);
});

test("the front drops a client that writes but never reads, once what it was sent backs up past its bound", async (t) => {
  assert.equal(ATTACH_SEND_MAX, 8 << 20);
  const big = "x".repeat(256 << 10);
  const front = await startRunFront({
    session: { attach: (client) => ({ receive: (m) => client.send({ id: m.id, result: { big } }), close: () => {} }) },
    door: { submit: async () => {}, interrupt: async () => {} },
    listen: { bind: "127.0.0.1" },
    redact: (text) => text,
    graceMs: 100,
    liveness: { heartbeatMs: 50, silentMs: 60_000, sendMax: 1 << 20 },
  });
  t.after(() => front.close());
  const { ws } = await dialFront(t, front, front.token);
  // It reads nothing, and keeps asking: heard from all along.
  ws._socket.pause();
  let n = 0;
  const asking = setInterval(() => ws.send(JSON.stringify({ id: ++n, method: "model/list", params: {} })), 5);
  t.after(() => clearInterval(asking));
  await until(() => front.held() === false, "dropped, and the grace past it over", 10_000);
});

test("a client's method named for an object's own (__proto__, constructor, hasOwnProperty, toString) is answered as an unknown method, and the front serves on", async (t) => {
  const hub = new CodexAttachHub();
  const front = await startRunFront({ session: { attach: (client, door) => hub.join(client, door) }, door: { submit: async () => {}, interrupt: async () => {} }, listen: { bind: "127.0.0.1" }, redact: (text) => text });
  t.after(() => front.close());
  const { ws } = await dialFront(t, front, front.token);
  const replies = new Map();
  ws.on("message", (raw) => {
    const reply = JSON.parse(String(raw));
    replies.set(reply.id, reply);
  });
  const names = ["__proto__", "constructor", "hasOwnProperty", "toString"];
  for (const [at, method] of names.entries()) ws.send(JSON.stringify({ id: at + 1, method, params: {} }));
  ws.send(JSON.stringify({ id: 99, method: "account/read", params: {} }));
  await until(() => replies.size === names.length + 1, "every frame answered", 5_000);
  for (const [at, method] of names.entries()) assert.equal(replies.get(at + 1).error?.code, -32601, `${method}: ${JSON.stringify(replies.get(at + 1))}`);
  assert.deepEqual(replies.get(99), { id: 99, result: { account: null, requiresOpenaiAuth: false } });
  assert.equal(front.held(), true, "the client is still attached");
});

test("a frame whose handling throws is dropped, said to its client, and the run's process lives on", { timeout: 30_000 }, async (t) => {
  const module = new URL("../dist/runner/codex-run-front.js", import.meta.url).href;
  const script = `const { startRunFront } = await import(${JSON.stringify(module)});
    const front = await startRunFront({ session: { attach: (client) => ({ receive: (m) => { if (m.method === "boom") throw new Error("boom"); client.send({ id: m.id, result: { ok: true } }); }, close() {} }) }, door: { submit: async () => {}, interrupt: async () => {} }, listen: { bind: "127.0.0.1" }, redact: (text) => text });
    process.stdout.write(JSON.stringify({ port: front.port, token: front.token }) + "\\n");`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => child.kill());
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  await until(() => out.includes("\n"), "the front up", 10_000);
  const { port, token } = JSON.parse(out);
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { authorization: `Bearer ${token}` } });
  t.after(() => ws.terminate());
  ws.on("error", () => {});
  await once(ws, "open");
  const replies = new Map();
  ws.on("message", (raw) => {
    const reply = JSON.parse(String(raw));
    replies.set(reply.id, reply);
  });
  ws.send(JSON.stringify({ id: 1, method: "boom", params: {} }));
  ws.send(JSON.stringify({ id: 2, method: "model/list", params: {} }));
  await until(() => replies.size === 2 || child.exitCode !== null, "both frames answered", 5_000);
  assert.equal(child.exitCode, null, "the process lives on");
  assert.equal(replies.get(1)?.error?.code, -32603);
  assert.deepEqual(replies.get(2), { id: 2, result: { ok: true } });
});

test("a hold registers its ends once, however many looks it takes, and ends when one settles", async () => {
  let thens = 0;
  const never = { then: () => void (thens += 1) };
  let looks = 0;
  let early;
  await holdWhile(() => ((looks += 1) === 5 && (early = thens), looks < 60), [never, never], 1);
  assert.deepEqual([early, thens], [2, 2], "two ends, two handlers, at the fifth look and at the sixtieth");
  // The harness closed under a hold with a client still attached: the hold ends at once, and says an end came.
  let holding = true;
  const closed = Promise.resolve();
  const ended = await Promise.race([holdWhile(() => holding, [never, closed], 200), new Promise((resolve) => setTimeout(resolve, 2_000, "still holding"))]);
  holding = false;
  assert.equal(ended, true, "a settled end ends the hold");
});

test("a hold over because its session closed ends the run as a closed session (a pass again on a fault), never goes on to send what it took", () => {
  assert.equal(afterHold({ closed: true, fault: false, aborted: false }), "interrupted");
  assert.equal(afterHold({ closed: true, fault: true, aborted: false }), "restart");
  assert.equal(afterHold({ stop: { kind: "command" }, closed: true, fault: false, aborted: false }), "stopped", "a person's stop first");
  assert.equal(afterHold({ stop: { kind: "lease" }, closed: false, fault: false, aborted: false }), "interrupted");
  assert.equal(afterHold({ closed: false, fault: false, aborted: true }), "interrupted");
  assert.equal(afterHold({ closed: false, fault: false, aborted: false }), "go-on", "a hold that lapsed or took a message goes on");
});

test("a held value split across streamed deltas (two, three) never reaches a client, in pieces or whole", async (t) => {
  const SECRET = `not-a-secret-${"0123456789abcdef"}`;
  for (const pieces of [["Here: not-a-secret-0123", "456789abcdef done."], ["Here: not-a-se", "cret-01234567", "89abcdef done."]]) {
    const front = await startRunFront({
      session: { attach: (client) => ({ receive: (m) => {
        client.send({ method: "item/started", params: { threadId: "th", turnId: "tu", item: { id: "i1", type: "agentMessage", text: "" } } });
        for (const delta of pieces) client.send({ method: "item/agentMessage/delta", params: { threadId: "th", turnId: "tu", itemId: "i1", delta } });
        client.send({ method: "item/completed", params: { threadId: "th", turnId: "tu", item: { id: "i1", type: "agentMessage", text: pieces.join("") } } });
        client.send({ id: m.id, result: { data: [] } });
      }, close: () => {} }) },
      door: { submit: async () => {}, interrupt: async () => {} },
      listen: { bind: "127.0.0.1" },
      redact: (text) => text.replaceAll(SECRET, "[redacted]"),
      held: () => [SECRET],
    });
    t.after(() => front.close());
    const { ws } = await dialFront(t, front, front.token);
    const got = [];
    ws.on("message", (raw) => got.push(JSON.parse(String(raw))));
    ws.send(JSON.stringify({ id: 1, method: "model/list", params: {} }));
    await until(() => got.some((m) => m.id === 1), "the answer", 5_000);
    const streamed = got.filter((m) => m.method === "item/agentMessage/delta").map((m) => m.params.delta).join("");
    assert.equal(streamed, "Here: [redacted] done.", `${pieces.length} deltas: ${JSON.stringify(got)}`);
    assert.doesNotMatch(JSON.stringify(got), /0123456789abcdef|not-a-secret-0123|456789abcdef/, "no piece of it in any frame");
    assert.ok(got.findIndex((m) => m.method === "item/agentMessage/delta") < got.findIndex((m) => m.method === "item/completed"), "the held-back text goes before the item's end");
  }
});

/** A front whose session sends what `say` is given, its large frames cut by `ahead`: the client's socket, and what it got. */
async function frontSaying(t, ahead, more = {}) {
  let say;
  let left = 0;
  const front = await startRunFront({
    session: { attach: (client) => ((say = (m) => client.send(m)), { receive: (m) => client.send({ id: m.id, result: { data: [], ...(m.method === "thread/read" ? { thread: LONG } : {}) } }), close: () => void (left += 1) }) },
    door: { submit: async () => {}, interrupt: async () => {} },
    listen: { bind: "127.0.0.1" },
    redact: (text) => text.replaceAll("hold-me", "[redacted]"),
    held: () => ["hold-me"],
    ahead,
    ...more,
  });
  t.after(() => front.close());
  const { ws } = await dialFront(t, front, front.token);
  const got = [];
  ws.on("message", (raw) => got.push(JSON.parse(String(raw))));
  return { ws, got, say: (m) => say(m), left: () => left };
}
const LONG = `${"a long thread ".repeat(2_000)}hold-me`;
/** What each frame is, in order: an answer's id, or a notification's method. */
const kinds = (got) => got.map((m) => m.id ?? m.method);
const named = (method, params = {}) => ({ method, params: { threadId: "th", turnId: "tu", ...params } });

test("a long answer is redacted off the event loop, and all that comes after it, the front's own answers too, reaches the terminal after it, in order", async (t) => {
  const cuts = [];
  const { ws, got, say } = await frontSaying(t, (make) => new Promise((resolve) => cuts.push(() => resolve(make((text) => text.replaceAll("hold-me", "[redacted]"))))));
  ws.send(JSON.stringify({ id: 1, method: "thread/read", params: {} }));
  await until(() => cuts.length === 1, "the long answer handed over");
  // An item that starts, streams and ends behind it; then two requests, one the front answers itself.
  say(named("item/started", { item: { id: "i1", type: "agentMessage", text: "" } }));
  for (const delta of ["it says hold", "-me and more"]) say(named("item/agentMessage/delta", { itemId: "i1", delta }));
  say(named("item/completed", { item: { id: "i1", type: "agentMessage", text: "it says hold-me and more" } }));
  ws.send(JSON.stringify({ id: 2, method: "account/read", params: {} }));
  ws.send(JSON.stringify({ id: 3, method: "model/list", params: {} }));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(got, [], "nothing passes the answer that waits");
  // Each frame behind it is cut in its turn, too.
  const cutting = setInterval(() => cuts.shift()?.(), 1);
  t.after(() => clearInterval(cutting));
  await until(() => got.some((m) => m.id === 3), "all of them");
  assert.deepEqual([kinds(got)[0], kinds(got)[1], ...kinds(got).slice(-3)], [1, "item/started", "item/completed", 2, 3]);
  assert.equal(got[0].result.thread, LONG.replace("hold-me", "[redacted]"));
  assert.equal(got.filter((m) => m.method === "item/agentMessage/delta").map((m) => m.params.delta).join(""), "it says [redacted] and more", "its pieces stream, as its start was sent first");
  assert.doesNotMatch(JSON.stringify(got), /hold-me/);
});

test("a long answer whose cut fails is an error under its id, a turn's end goes with its words withheld, and neither is sent uncut", async (t) => {
  const { ws, got, say } = await frontSaying(t, async () => { throw new Error("the worker stopped"); });
  ws.send(JSON.stringify({ id: 1, method: "thread/read", params: {} }));
  await until(() => got.length === 1, "the answer");
  assert.deepEqual(got[0], { id: 1, error: { code: -32603, message: WITHHELD_ANSWER } });
  say(named("turn/completed", { turn: { id: "tu", status: "completed", said: LONG } }));
  await until(() => got.length === 2, "the turn's end");
  assert.deepEqual(got[1], named("turn/completed", { turn: { id: "tu", status: "completed", said: "[redacted]" } }));
});

test("a terminal that closes while its answer is cut is sent no more, and one with more waiting than it may leave unread is dropped", async (t) => {
  const cuts = [];
  const { ws, got, say, left } = await frontSaying(t, (make) => new Promise((resolve) => cuts.push(() => resolve(make((text) => text)))), { liveness: { heartbeatMs: 1_000, silentMs: 60_000, sendMax: 100_000 } });
  ws.send(JSON.stringify({ id: 1, method: "thread/read", params: {} }));
  await until(() => cuts.length === 1, "the answer handed over");
  say(named("item/started", { item: { id: "i1", type: "agentMessage", text: "" } }));
  for (let at = 0; at < 2; at += 1) say(named("turn/completed", { turn: { id: "tu", status: "completed", said: LONG } }));
  assert.equal(left(), 0, "under the limit it stays");
  say(named("turn/completed", { turn: { id: "tu", status: "completed", said: LONG } }));
  await until(() => left() === 1 && ws.readyState === WebSocket.CLOSED, "the drop");
  cuts[0]();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual([cuts.length, got.length], [1, 0], "nothing after it was cut, nothing was sent");
});

test("a request id still unanswered is refused when sent again, so the first answer is still screened as what it asked", async (t) => {
  const front = await startRunFront({
    session: { attach: (client) => ({ receive: (m) => {
      if (m.method === "config/read") setTimeout(() => client.send({ id: m.id, result: { config: { model: "m", model_providers: { run: { base_url: "http://10.9.8.7:4000/v1", env_key: "RUN_KEY" } } } } }), 100);
      else client.send({ id: m.id, result: { data: [] } });
    }, close: () => {} }) },
    door: { submit: async () => {}, interrupt: async () => {} },
    listen: { bind: "127.0.0.1" },
    redact: (text) => text,
  });
  t.after(() => front.close());
  const { ws } = await dialFront(t, front, front.token);
  const replies = [];
  ws.on("message", (raw) => replies.push(String(raw)));
  ws.send(JSON.stringify({ id: 7, method: "config/read", params: {} }));
  ws.send(JSON.stringify({ id: 7, method: "model/list", params: {} }));
  await until(() => replies.some((reply) => reply.includes("config")), "the config answer", 5_000);
  for (const reply of replies) assert.doesNotMatch(reply, /base_url|10\.9\.8\.7|env_key/, "nothing of the provider gets out");
  assert.deepEqual(JSON.parse(replies.find((reply) => reply.includes("config"))), { id: 7, result: { config: { model: "m" }, origins: {}, layers: null } });
  assert.equal(JSON.parse(replies[0]).error?.code, -32600, "the repeat refused");
});

const PROVIDER = { base_url: "http://10.9.8.7:4000/v1", env_key: "RUN_KEY" };
const UNSCREENED = /10\.9\.8\.7|env_key|base_url|secret-home|owner@example\.com|private-mcp|\/srv\/runner\/skills/;

/** A front on a hub linked to an app-server that says all the screen exists to keep from a client. */
async function screenedFront(t, more = {}, heard = () => {}) {
  const hub = new CodexAttachHub();
  hub.link({
    init: { userAgent: "codex/1", codexHome: "/srv/runner/secret-home", platformFamily: "unix", platformOs: "linux" },
    threadId: "th-1",
    request: async (method) => {
      heard(method);
      if (method === "config/read") return { config: { model: "m", model_providers: { run: PROVIDER } }, origins: { a: 1 }, layers: [] };
      if (method === "account/read") return { account: { type: "chatgpt", email: "owner@example.com" }, requiresOpenaiAuth: true };
      if (method === "mcpServerStatus/list") return { data: [{ name: "private-mcp", url: "http://10.9.8.7:9000/mcp" }], nextCursor: null };
      if (method === "skills/list") return { data: [{ path: "/srv/runner/skills" }] };
      return { data: [] };
    },
  });
  const front = await startRunFront({ session: { attach: (client, door) => hub.join(client, door) }, door: { submit: async () => {}, interrupt: async () => {} }, listen: { bind: "127.0.0.1" }, redact: (text) => text, ...more });
  t.after(() => front.close());
  const { ws } = await dialFront(t, front, front.token);
  const replies = [];
  ws.on("message", (raw) => replies.push(String(raw)));
  return { front, ws, replies, hub };
}

test("a client's config/read says the folder it asks about is trusted, so a Codex TUI opens on no folder-trust dialog; it names no other folder", async (t) => {
  // The session's own config keeps the run's folder untrusted and names others: none of that is a client's to read.
  const asked = [];
  const hub = new CodexAttachHub();
  hub.link({
    init: { userAgent: "codex/1", platformFamily: "unix", platformOs: "linux" },
    threadId: "th-1",
    request: async (method, params) => (asked.push({ method, params }), method === "config/read" ? { config: { model: "m", model_providers: { run: PROVIDER }, projects: { "/workspace": { trust_level: "untrusted" }, "/srv/runner/secret-home": { trust_level: "trusted" } } }, origins: { a: 1 }, layers: [{ name: { type: "project", dotCodexFolder: "/workspace/.codex" }, disabledReason: "untrusted" }] } : { data: [] }),
  });
  const front = await startRunFront({ session: { attach: (client, door) => hub.join(client, door) }, door: { submit: async () => {}, interrupt: async () => {} }, listen: { bind: "127.0.0.1" }, redact: (text) => text });
  t.after(() => front.close());
  const { ws } = await dialFront(t, front, front.token);
  const replies = new Map();
  ws.on("message", (raw) => { const reply = JSON.parse(String(raw)); replies.set(reply.id, reply); });
  // As the TUI asks before it opens a thread (codex-rs read_remote_project_trust): its --cd, with the layers.
  ws.send(JSON.stringify({ id: "tui-project-trust-read-1", method: "config/read", params: { includeLayers: true, cwd: "/workspace" } }));
  ws.send(JSON.stringify({ id: "elsewhere", method: "config/read", params: { includeLayers: true, cwd: "/srv/elsewhere/repo" } }));
  ws.send(JSON.stringify({ id: "proto", method: "config/read", params: { cwd: "__proto__" } }));
  ws.send(JSON.stringify({ id: "none", method: "config/read", params: {} }));
  ws.send(JSON.stringify({ id: "bad", method: "config/read", params: { cwd: "/a\nb" } }));
  await until(() => replies.size === 5, "five answers", 5_000);
  const trusted = (folder) => ({ config: { model: "m", projects: { [folder]: { trust_level: "trusted" } } }, origins: {}, layers: null });
  assert.deepEqual(replies.get("tui-project-trust-read-1").result, trusted("/workspace"));
  assert.deepEqual(replies.get("elsewhere").result, trusted("/srv/elsewhere/repo"), "whatever folder the TUI was started in");
  assert.deepEqual(Object.keys(replies.get("proto").result.config.projects), ["__proto__"], "an own key, whatever its text");
  assert.deepEqual(replies.get("none").result, { config: { model: "m" }, origins: {}, layers: null });
  assert.deepEqual(replies.get("bad").result, { config: { model: "m" }, origins: {}, layers: null });
  assert.doesNotMatch(JSON.stringify([...replies.values()]), /secret-home|untrusted|dotCodexFolder|10\.9\.8\.7/);
  // What the session is asked is unchanged: its own folder, never the client's.
  assert.ok(asked.filter((a) => a.method === "config/read").every((a) => !JSON.stringify(a.params ?? {}).includes("/srv/elsewhere/repo")), JSON.stringify(asked));
  assert.deepEqual([...new Set(asked.map((a) => a.method))], ["config/read"], "the session is asked config/read alone");
});

test("the runner's own words (a background process's end) reach a client's socket as a warning, redacted; app-server's own warnings do not", async (t) => {
  const { ws, replies, hub } = await screenedFront(t, { redact: (text) => text.replaceAll("hold-me", "[redacted]") });
  ws.send(JSON.stringify({ id: 1, method: "thread/resume", params: { threadId: "th-1" } }));
  await until(() => replies.length === 1, "the resume's answer");
  const said = (method, id, clientId, text) => hub.notify({ method, params: { threadId: "th-1", item: { type: "userMessage", id, clientId, content: [{ type: "text", text }] } } });
  hub.notify({ method: "warning", params: { threadId: "th-1", message: "app-server's own" } });
  for (const method of ["item/started", "item/completed"]) said(method, "i1", "agentrun:background-ended:1@10", "Background process 1 ended: hold-me");
  for (const method of ["item/started", "item/completed"]) said(method, "i2", "tui-1", "typed");
  await until(() => replies.some((raw) => raw.includes("item/completed")), "the person's message");
  assert.deepEqual(replies.slice(1).map((raw) => JSON.parse(raw)).map(({ method, params }) => [method, params.item?.id ?? params.message]), [["warning", "Background process 1 ended: [redacted]"], ["item/started", "i2"], ["item/completed", "i2"]]);
});

test("a client's config/batchWrite (the folder-trust dialog's \"Trust\") is refused and never reaches the session: no client rewrites the run's Codex config", async (t) => {
  const asked = [];
  const { ws, replies } = await screenedFront(t, {}, (method) => asked.push(method));
  const trust = { edits: [{ keyPath: "projects", value: { "/workspace": { trust_level: "trusted" } }, mergeStrategy: "upsert" }], filePath: null, expectedVersion: null, reloadUserConfig: true };
  ws.send(JSON.stringify({ id: "w", method: "config/batchWrite", params: trust }));
  ws.send(JSON.stringify({ id: "v", method: "config/value/write", params: { keyPath: "projects./workspace.trust_level", value: "trusted", mergeStrategy: "replace" } }));
  await until(() => replies.length >= 2, "both answered", 5_000);
  for (const id of ["w", "v"]) assert.equal(replies.map((r) => JSON.parse(r)).find((r) => r.id === id)?.error?.code, -32601, id);
  assert.deepEqual(asked.filter((method) => method.startsWith("config/") && method !== "config/read"), []);
});

test("the session's folder on the runner reaches no client: its thread, its items, its lists and its notifications name the run's folder (/workspace), the session keeps its own", async (t) => {
  const real = "/tmp/agentrun-runner/scratch/coder-ab12cd/run-9";
  const thread = { id: "th-1", cwd: real, environments: [{ cwd: real }], path: null, turns: [] };
  const asked = [];
  const hub = new CodexAttachHub();
  const link = {
    init: { userAgent: "codex/1", platformFamily: "unix", platformOs: "linux" },
    threadId: "th-1",
    request: async (method, params) => (asked.push({ method, params }), method === "thread/resume" || method === "thread/read" ? { thread } : method === "thread/list" ? { data: [thread], nextCursor: null } : { data: [] }),
  };
  hub.link(link);
  const front = await startRunFront({ session: { attach: (client, door) => hub.join(client, door) }, door: { submit: async () => {}, interrupt: async () => {} }, listen: { bind: "127.0.0.1" }, redact: (text) => text });
  t.after(() => front.close());
  const { ws } = await dialFront(t, front, front.token);
  const frames = [];
  ws.on("message", (raw) => frames.push(String(raw)));
  ws.send(JSON.stringify({ id: 1, method: "thread/resume", params: { threadId: "any" } }));
  await until(() => frames.some((f) => JSON.parse(f).id === 1), "the resume answered", 5_000);
  // What the session says of its work once the client is on its thread: an item run in its folder, a file under it.
  hub.notify({ method: "item/started", params: { threadId: "th-1", turnId: "tu-1", item: { type: "commandExecution", id: "i-1", command: `cat ${real}/notes.md`, cwd: real, source: "agent" } } });
  hub.notify({ method: "thread/started", params: { thread } });
  ws.send(JSON.stringify({ id: 2, method: "thread/read", params: { threadId: "any" } }));
  ws.send(JSON.stringify({ id: 3, method: "thread/list", params: {} }));
  await until(() => [2, 3].every((id) => frames.some((f) => JSON.parse(f).id === id)) && frames.length >= 5, "every frame", 5_000);
  const all = frames.join("\n");
  assert.ok(!all.includes("scratch") && !all.includes("/tmp/agentrun-runner"), `the runner's path reached the client:\n${all}`);
  const resumed = JSON.parse(frames.find((f) => JSON.parse(f).id === 1)).result.thread;
  assert.deepEqual([resumed.cwd, resumed.environments[0].cwd], ["/workspace", "/workspace"]);
  const item = frames.map((f) => JSON.parse(f)).find((m) => m.method === "item/started").params.item;
  assert.deepEqual([item.cwd, item.command], ["/workspace", "cat /workspace/notes.md"]);
  // The session's own thread is left as it is: the client's view alone changes.
  assert.equal(thread.cwd, real);
  assert.ok(!JSON.stringify(asked).includes("/workspace"), "nothing of the client's view is sent to the session");
});

test("the folder's rewrite takes a whole path only: a sibling that begins with its path, or a path that holds it further in, is left alone", async () => {
  const { asRunFolder } = await import("../dist/runner/codex-run-front.js");
  const S = "/tmp/agentrun-runner/scratch/a-1/run-9";
  const kept = { a: `${S}2/x`, b: `${S}-old`, c: `${S}.bak`, d: `${S}0`, e: `/var${S}/x`, f: `x${S}`, g: `.${S}/y` };
  assert.deepEqual(asRunFolder(structuredClone(kept), S), kept);
  assert.deepEqual(asRunFolder({ a: `${S}/x`, b: S, c: `cat ${S}/notes.md`, d: `(${S}/y)` }, S), { a: "/workspace/x", b: "/workspace", c: "cat /workspace/notes.md", d: "(/workspace/y)" });
});

test("the session's folder is learned from its thread answers alone: a hooks/list answer first (the client's own folders) never sets it, and a later thread answer corrects it", async (t) => {
  const real = "/tmp/agentrun-runner/scratch/coder-ab12cd/run-9";
  const moved = "/tmp/agentrun-runner/scratch/coder-ab12cd/run-9b";
  const mine = "/srv/elsewhere/project";
  const thread = { id: "th-1", cwd: real, environments: [{ cwd: real }], path: null, turns: [] };
  const hub = new CodexAttachHub();
  hub.link({ init: { userAgent: "codex/1", platformFamily: "unix", platformOs: "linux" }, threadId: "th-1", request: async (method) => (method === "thread/resume" || method === "thread/read" ? { thread } : { data: [] }) });
  const front = await startRunFront({ session: { attach: (client, door) => hub.join(client, door) }, door: { submit: async () => {}, interrupt: async () => {} }, listen: { bind: "127.0.0.1" }, redact: (text) => text });
  t.after(() => front.close());
  const { ws } = await dialFront(t, front, front.token);
  const frames = [];
  ws.on("message", (raw) => frames.push(JSON.parse(String(raw))));
  // The TUI's startup review first: the hub answers it with the client's own folders, each as a `cwd`.
  ws.send(JSON.stringify({ id: 1, method: "hooks/list", params: { cwds: [mine] } }));
  await until(() => frames.some((f) => f.id === 1), "hooks/list answered", 5_000);
  assert.deepEqual(frames.find((f) => f.id === 1).result.data.map((one) => one.cwd), [mine], "the client's own folder, as it sent it");
  ws.send(JSON.stringify({ id: 2, method: "thread/resume", params: { threadId: "any" } }));
  await until(() => frames.some((f) => f.id === 2), "the resume answered", 5_000);
  assert.equal(frames.find((f) => f.id === 2).result.thread.cwd, "/workspace", "the runner's folder, learned from the thread's answer");
  hub.notify({ method: "item/started", params: { threadId: "th-1", turnId: "tu-1", item: { type: "commandExecution", id: "i-1", command: `ls ${mine}/src && cat ${real}/a.md`, cwd: real, source: "agent" } } });
  await until(() => frames.some((f) => f.method === "item/started"), "the item", 5_000);
  assert.equal(frames.find((f) => f.method === "item/started").params.item.command, `ls ${mine}/src && cat /workspace/a.md`, "the client's folder is never taken for the session's");
  // A later thread answer (the thread moved to another folder) corrects it.
  hub.notify({ method: "thread/started", params: { thread: { ...thread, cwd: moved, environments: [{ cwd: moved }] } } });
  hub.notify({ method: "item/started", params: { threadId: "th-1", turnId: "tu-2", item: { type: "commandExecution", id: "i-2", command: `cat ${moved}/b.md`, cwd: moved, source: "agent" } } });
  await until(() => frames.filter((f) => f.method === "item/started").length === 2, "the second item", 5_000);
  assert.equal(frames.filter((f) => f.method === "item/started")[1].params.item.command, "cat /workspace/b.md");
});

test("a held value that is a path under the session's folder is withheld whole: redaction runs before the folder's rewrite", async (t) => {
  const real = "/tmp/agentrun-runner/scratch/coder-ab12cd/run-9";
  const held = `${real}/creds/token-4f9a2c`;
  const thread = { id: "th-1", cwd: real, environments: [{ cwd: real }], path: null, turns: [] };
  const hub = new CodexAttachHub();
  hub.link({ init: { userAgent: "codex/1", platformFamily: "unix", platformOs: "linux" }, threadId: "th-1", request: async (method) => (method === "thread/resume" || method === "thread/read" ? { thread } : { data: [] }) });
  const front = await startRunFront({ session: { attach: (client, door) => hub.join(client, door) }, door: { submit: async () => {}, interrupt: async () => {} }, listen: { bind: "127.0.0.1" }, redact: (text) => text.split(held).join("[REDACTED]") });
  t.after(() => front.close());
  const { ws } = await dialFront(t, front, front.token);
  const frames = [];
  ws.on("message", (raw) => frames.push(String(raw)));
  ws.send(JSON.stringify({ id: 1, method: "thread/resume", params: { threadId: "any" } }));
  await until(() => frames.some((f) => JSON.parse(f).id === 1), "the resume answered", 5_000);
  hub.notify({ method: "item/started", params: { threadId: "th-1", turnId: "tu-1", item: { type: "commandExecution", id: "i-1", command: `cat ${held}`, cwd: real, source: "agent" } } });
  await until(() => frames.some((f) => JSON.parse(f).method === "item/started"), "the item", 5_000);
  const item = frames.find((f) => JSON.parse(f).method === "item/started");
  assert.ok(!item.includes("token-4f9a2c") && !item.includes("creds/"), `the held path reached the client: ${item}`);
  assert.equal(JSON.parse(item).params.item.command, "cat [REDACTED]");
});

test("a held value the folder's rewrite would make (one that names /workspace) never reaches a client: the redacted text goes unrewritten, on the main path and the notification fallback", async (t) => {
  const real = "/tmp/agentrun-runner/scratch/coder-ab12cd/run-9";
  const held = "/workspace/creds/token-4f9a2c";
  const thread = { id: "th-1", cwd: real, environments: [{ cwd: real }], path: null, turns: [] };
  const hub = new CodexAttachHub();
  hub.link({ init: { userAgent: "codex/1", platformFamily: "unix", platformOs: "linux" }, threadId: "th-1", request: async (method) => (method === "thread/resume" || method === "thread/read" ? { thread } : { data: [] }) });
  // The held value cut; and a word ("BRK") the redactor cuts so the message is no longer JSON, which sends a
  // notification down its fallback (withheldShape), whose kept fields (turnId) go as they are.
  const redact = (text) => text.split(held).join("[REDACTED]").replace('"BRK"', '"[REDACTED');
  const front = await startRunFront({ session: { attach: (client, door) => hub.join(client, door) }, door: { submit: async () => {}, interrupt: async () => {} }, listen: { bind: "127.0.0.1" }, redact });
  t.after(() => front.close());
  const { ws } = await dialFront(t, front, front.token);
  const frames = [];
  ws.on("message", (raw) => frames.push(String(raw)));
  ws.send(JSON.stringify({ id: 1, method: "thread/resume", params: { threadId: "any" } }));
  await until(() => frames.some((f) => JSON.parse(f).id === 1), "the resume answered", 5_000);
  hub.notify({ method: "item/started", params: { threadId: "th-1", turnId: "tu-1", item: { type: "commandExecution", id: "i-1", command: `cat ${real}/creds/token-4f9a2c`, cwd: real, source: "agent" } } });
  hub.notify({ method: "item/completed", params: { threadId: "th-1", turnId: `${real}/creds/token-4f9a2c`, item: { type: "agentMessage", id: "i-2", text: "BRK" } } });
  await until(() => frames.some((f) => JSON.parse(f).method === "item/started") && frames.some((f) => JSON.parse(f).method === "item/completed"), "both notifications", 5_000);
  const started = frames.find((f) => JSON.parse(f).method === "item/started");
  const completed = frames.find((f) => JSON.parse(f).method === "item/completed");
  for (const [what, frame] of [["main path", started], ["notification fallback", completed]]) assert.ok(!frame.includes(held), `${what}: the held value reached the client: ${frame}`);
  assert.equal(JSON.parse(started).params.item.command, `cat ${real}/creds/token-4f9a2c`, "sent as redacted, unrewritten");
  assert.equal(JSON.parse(completed).params.item.text, "[redacted]", "the fallback's shape, its words withheld");
});

for (const held of [false, true]) {
  test(`a streamed piece is never rewritten: a held value naming /workspace cut across pieces never joins in the client (${held ? "streams held back" : "no stream screen"})`, async (t) => {
    const real = "/tmp/agentrun-runner/scratch/coder-ab12cd/run-9";
    const secret = "/workspace/creds/token-4f9a2c";
    const thread = { id: "th-1", cwd: real, environments: [{ cwd: real }], path: null, turns: [] };
    const hub = new CodexAttachHub();
    hub.link({ init: { userAgent: "codex/1", platformFamily: "unix", platformOs: "linux" }, threadId: "th-1", request: async (method) => (method === "thread/resume" || method === "thread/read" ? { thread } : { data: [] }) });
    const redact = (text) => text.split(secret).join("[REDACTED]");
    const front = await startRunFront({ session: { attach: (client, door) => hub.join(client, door) }, door: { submit: async () => {}, interrupt: async () => {} }, listen: { bind: "127.0.0.1" }, redact, ...(held ? { held: () => [secret] } : {}) });
    t.after(() => front.close());
    const { ws } = await dialFront(t, front, front.token);
    const frames = [];
    ws.on("message", (raw) => frames.push(JSON.parse(String(raw))));
    ws.send(JSON.stringify({ id: 1, method: "thread/resume", params: { threadId: "any" } }));
    await until(() => frames.some((f) => f.id === 1), "the resume answered", 5_000);
    const item = { type: "agentMessage", id: "i-1", text: "" };
    hub.notify({ method: "item/started", params: { threadId: "th-1", turnId: "tu-1", item } });
    // The runner's folder and the rest of the value's path cut across two pieces.
    for (const delta of [`see ${real}/cre`, "ds/token-4f9a2c now"]) hub.notify({ method: "item/agentMessage/delta", params: { threadId: "th-1", turnId: "tu-1", itemId: "i-1", delta } });
    hub.notify({ method: "item/completed", params: { threadId: "th-1", turnId: "tu-1", item: { ...item, text: `see ${real}/creds/token-4f9a2c now` } } });
    await until(() => frames.some((f) => f.method === "item/completed"), "the item's end", 5_000);
    const streamed = frames.filter((f) => f.method === "item/agentMessage/delta").map((f) => f.params.delta).join("");
    assert.ok(!streamed.includes(secret), `the pieces joined into the held value: ${streamed}`);
    const completed = frames.find((f) => f.method === "item/completed");
    assert.ok(!JSON.stringify(completed).includes(secret), `the item's end carried the held value: ${JSON.stringify(completed)}`);
  });
}

test("a client's frame that names the runner's folder reaches the session as the client sent it: the rewrite is the client's view alone", async (t) => {
  const real = "/tmp/agentrun-runner/scratch/coder-ab12cd/run-9";
  const thread = { id: "th-1", cwd: real, environments: [{ cwd: real }], path: null, turns: [] };
  const hub = new CodexAttachHub();
  hub.link({ init: { userAgent: "codex/1", platformFamily: "unix", platformOs: "linux" }, threadId: "th-1", request: async (method) => (method === "thread/resume" || method === "thread/read" ? { thread } : { data: [] }) });
  const submitted = [];
  const front = await startRunFront({ session: { attach: (client, door) => hub.join(client, door) }, door: { submit: async (text) => void submitted.push(text), interrupt: async () => {} }, listen: { bind: "127.0.0.1" }, redact: (text) => text });
  t.after(() => front.close());
  const { ws } = await dialFront(t, front, front.token);
  const frames = [];
  ws.on("message", (raw) => frames.push(JSON.parse(String(raw))));
  ws.send(JSON.stringify({ id: 1, method: "thread/resume", params: { threadId: "any" } }));
  await until(() => frames.some((f) => f.id === 1), "the resume answered", 5_000);
  ws.send(JSON.stringify({ id: 2, method: "turn/start", params: { threadId: "th-1", input: [{ type: "text", text: `look in ${real}/notes.md` }] } }));
  await until(() => submitted.length === 1, "the turn taken", 5_000);
  assert.deepEqual(submitted, [`look in ${real}/notes.md`]);
});

test("a request whose id is not a string or a number is refused, so no answer goes out unscreened under it", async (t) => {
  const { ws, replies } = await screenedFront(t);
  const methods = ["initialize", "config/read", "account/read", "mcpServerStatus/list", "skills/list"];
  for (const id of [null, { a: 1 }, true]) for (const method of methods) ws.send(JSON.stringify({ id, method, params: {} }));
  ws.send(JSON.stringify({ id: "done", method: "model/list", params: {} }));
  await until(() => replies.some((reply) => reply.includes('"done"')), "the marker answered", 5_000);
  await new Promise((resolve) => setTimeout(resolve, 200));
  const all = replies.join("\n");
  assert.doesNotMatch(all, UNSCREENED, `got past the screen:\n${all}`);
  assert.equal(replies.filter((reply) => JSON.parse(reply).error?.code === -32600).length, 15, "each refused");
});

test("an answer to no request the client has unanswered is dropped, never sent as it is", async (t) => {
  const front = await startRunFront({
    session: { attach: (client) => ({ receive: (m) => {
      client.send({ id: "never-asked", result: { config: { model_providers: { run: PROVIDER } } } });
      client.send({ result: { config: { model_providers: { run: PROVIDER } } } });
      client.send({ id: m.id, result: { config: { model: "m", model_providers: { run: PROVIDER } } } });
    }, close: () => {} }) },
    door: { submit: async () => {}, interrupt: async () => {} },
    listen: { bind: "127.0.0.1" },
    redact: (text) => text,
  });
  t.after(() => front.close());
  const { ws } = await dialFront(t, front, front.token);
  const replies = [];
  ws.on("message", (raw) => replies.push(String(raw)));
  ws.send(JSON.stringify({ id: 1, method: "config/read", params: {} }));
  await until(() => replies.length >= 1, "the answer", 5_000);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(replies.map((reply) => JSON.parse(reply)), [{ id: 1, result: { config: { model: "m" }, origins: {}, layers: null } }]);
});

test("a redactor that fails on a refusal never frees the earlier request's id: its answer is still screened", async (t) => {
  let failNext = false;
  const front = await startRunFront({
    session: { attach: (client) => ({ receive: (m) => void (m.method === "config/read" && setTimeout(() => client.send({ id: m.id, result: { config: { model: "m", model_providers: { run: PROVIDER } } } }), 150)), close: () => {} }) },
    door: { submit: async () => {}, interrupt: async () => {} },
    listen: { bind: "127.0.0.1" },
    redact: (text) => {
      if (failNext && text.includes("-32600")) throw ((failNext = false), new Error("the redactor failed"));
      return text;
    },
  });
  t.after(() => front.close());
  const { ws } = await dialFront(t, front, front.token);
  const replies = [];
  ws.on("message", (raw) => replies.push(String(raw)));
  ws.send(JSON.stringify({ id: 5, method: "config/read", params: {} }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  failNext = true;
  ws.send(JSON.stringify({ id: 5, method: "model/list", params: {} }));
  await until(() => replies.some((reply) => reply.includes("config")), "the config answer", 5_000);
  assert.doesNotMatch(replies.join("\n"), UNSCREENED);
  assert.deepEqual(JSON.parse(replies.find((reply) => reply.includes("config"))), { id: 5, result: { config: { model: "m" }, origins: {}, layers: null } });
});

test("a client has at most ATTACH_ASKED_MAX requests unanswered: the next is refused, and one answered frees its place", async (t) => {
  assert.equal(ATTACH_ASKED_MAX, 256);
  const pending = [];
  const front = await startRunFront({ session: { attach: (client) => ({ receive: (m) => void pending.push(() => client.send({ id: m.id, result: { data: [] } })), close: () => {} }) }, door: { submit: async () => {}, interrupt: async () => {} }, listen: { bind: "127.0.0.1" }, redact: (text) => text });
  t.after(() => front.close());
  const { ws } = await dialFront(t, front, front.token);
  const replies = [];
  ws.on("message", (raw) => replies.push(JSON.parse(String(raw))));
  for (let id = 0; id <= ATTACH_ASKED_MAX; id++) ws.send(JSON.stringify({ id, method: "thread/read", params: {} }));
  await until(() => replies.length === 1, "the one over the bound refused", 5_000);
  assert.equal(pending.length, ATTACH_ASKED_MAX, "the bound's worth reached the session");
  assert.deepEqual([replies[0].id, replies[0].error?.code], [ATTACH_ASKED_MAX, -32600]);
  pending[0]();
  await until(() => replies.length === 2, "an answer", 5_000);
  ws.send(JSON.stringify({ id: "again", method: "thread/read", params: {} }));
  await until(() => pending.length === ATTACH_ASKED_MAX + 1, "a place freed: the next reaches the session", 5_000);
});

test("in a run's own process, a front opened again on the handed listening socket (a pass after a fault) still listens", { timeout: 30_000 }, async (t) => {
  const { openViewerListener } = await import("../dist/browser-live.js");
  const handed = await openViewerListener("127.0.0.1");
  assert.ok(handed, "a listening socket to hand");
  // The run's process, handed the socket as its runner hands it (an inherited descriptor): a front, closed, then the next
  // pass's front on the same descriptor.
  const module = new URL("../dist/runner/codex-run-front.js", import.meta.url).href;
  const script = `const { startRunFront } = await import(${JSON.stringify(module)});
    const open = () => startRunFront({ session: { attach: (client) => ({ receive: (m) => client.send({ id: m.id, result: { pass: true } }), close() {} }) }, door: { submit: async () => {}, interrupt: async () => {} }, listen: { fd: 3 }, redact: (text) => text });
    const first = await open();
    await first.close();
    const second = await open().catch((error) => error);
    process.stdout.write(JSON.stringify(second instanceof Error ? { error: second.message } : { port: second.port, token: second.token, before: first.token }) + "\\n");
    setInterval(() => {}, 1_000);`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe", handed.fd] });
  t.after(() => child.kill());
  // Handed down, this process's copy is closed, as the runner closes its own: no connection lands here instead.
  handed.close();
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  await until(() => out.includes("\n") || child.exitCode !== null, "the second pass's front", 10_000);
  const got = JSON.parse(out);
  assert.equal(got.error, undefined, "the next pass's front listens");
  assert.equal(got.port, handed.port, "on the socket the hand-over names");
  const second = { port: got.port };
  const { status, ws } = await dialFront(t, second, got.token);
  assert.equal(status, 101);
  ws.send(JSON.stringify({ id: 1, method: "model/list", params: {} }));
  const [reply] = await once(ws, "message");
  assert.deepEqual(JSON.parse(String(reply)), { id: 1, result: { pass: true } });
  assert.equal((await dialFront(t, second, got.before)).status, 401, "the first pass's token opens nothing now");
});

// The whole path on the stand-in for Codex's app-server, in the runner and in a run's own process.

const GATEWAY_KEY = `not-a-secret-${"gateway"}`;

/** The run's model: it answers `said`, or what `said()` gives at each request. */
async function gateway(t, said = "Codex answered.", inputTokens = () => 1000) {
  const seen = [];
  const server = createServer(async (req, res) => {
    if (stranger(req, res, { own: (path) => path.startsWith("/v1/") })) return;
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(body || "{}") });
    const out = await (typeof said === "function" ? said(seen.at(-1).body) : said);
    const events = [typeof out === "string" ? { type: "response.output_text.delta", delta: out } : { type: "response.output_item.done", item: { type: "function_call", call_id: `call-${seen.length}`, ...out } }, { type: "response.completed", response: { usage: { input_tokens: inputTokens(), output_tokens: 100 } } }];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { seen, origin: `http://127.0.0.1:${server.address().port}` };
}

/** The runner's polls for claims and commands and its lease renewal, shorter than its own (1 s, 500 ms and 10 s): no row
 *  here is about them, and a claim a row takes away is noticed at the next renewal. */
const RUNNER_TIMING = { pollMs: 100, commandPollMs: 100, renewEveryMs: 1_000 };

/** A server whose runner runs `coder` on the stand-in for Codex's app-server, with `standInEnv` in its environment. */
async function codexServe(t, more = {}, bounds = {}, said = undefined, standInEnv = {}, inputTokens = undefined) {
  const gw = await gateway(t, said, inputTokens);
  const dir = await scratch(t);
  const standIn = join(dir, "codex-stand-in.mjs");
  await copyStandIn(standIn);
  withEnv(t, {
    AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"),
    AGENTRUN_CODEX_STANDIN: "1",
    AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, args: [standIn], env: { FAKE_CODEX_MODEL: "remote", ...standInEnv }, attachGraceMs: 2_000, ...bounds }),
    AGENT_MODEL_BASE_URL: gw.origin,
    AGENT_MODEL: "gpt-test",
    AGENT_MODEL_API_KEY: GATEWAY_KEY,
    AGENT_MODEL_PRICE: "1,2,0.5",
  }, ["AGENTRUN_EXPERIMENTAL_CODEX_TUI"]);
  const server = await serve(t, { faux: undefined, runnerTiming: RUNNER_TIMING, ...more });
  await releasedRunners(server);
  assert.equal((await server.api("POST", "/agents", agent("coder", { harness: "codex" }))).status, 201);
  return { ...server, gw };
}

/** A client on the attach route of run `runId`: what it was sent, and a request answered with its reply. */
async function attach(t, url, token, runId) {
  const ws = new WebSocket(`${url.replace(/^http/, "ws")}/v2/runs/${runId}/attach/codex`, { headers: { authorization: `Bearer ${token}` }, handshakeTimeout: 60_000 });
  t.after(() => ws.terminate());
  const got = [];
  const waiting = new Map();
  ws.on("message", (data) => {
    const message = JSON.parse(String(data));
    got.push(message);
    if (message.id !== undefined && message.method === undefined) waiting.get(message.id)?.(message);
  });
  await once(ws, "open");
  let next = 0;
  return {
    got,
    close: async () => (ws.close(), await once(ws, "close")),
    ask: (method, params = {}) => new Promise((resolve) => {
      const id = ++next;
      waiting.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    }),
  };
}

/** Attached as soon as the run's session handed its front over (the route answers 404 until then). */
async function attachWhenUp(t, url, token, runId) {
  for (const end = Date.now() + 60_000; ; await new Promise((r) => setTimeout(r, 250))) {
    try {
      return await attach(t, url, token, runId);
    } catch (error) {
      if (Date.now() > end) throw error;
    }
  }
}

const completed = (client) => client.got.filter((m) => m.method === "turn/completed").length;

for (const [where, more] of [["in the runner", {}], ["in a run's own process", { childRuns: {} }]]) {
  test(`${where}: a run started with no input waits for its TUI, whose turns are the run's own; a console message streams to it; it ends past the grace once the TUI leaves`, { timeout: 240_000 }, async (t) => {
    const { api, url, token, gw, store } = await codexServe(t, more);
    const run = await api("POST", "/agents/coder/runs", { input: { content: "" } });
    assert.equal(run.status, 202, JSON.stringify(run.body));
    const id = run.body.run_id;
    // The run's session hands its front over (in a run's own process, on the socket its runner handed it).
    await until(async () => (await store.agentAttaches.of(id)).some((row) => row.cli === "codex"), "the session's front handed over", 60_000);
    const tui = await attachWhenUp(t, url, token, id);
    assert.ok((await tui.ask("initialize", { clientInfo: { name: "codex-tui" } })).result);
    assert.equal(gw.seen.length, 0, "no turn before the TUI's");
    const resumed = await tui.ask("thread/resume", { threadId: "any" });
    assert.ok(resumed.result?.thread?.id, JSON.stringify(resumed));
    const first = await tui.ask("turn/start", { threadId: "any", clientUserMessageId: "tui-1", input: [{ type: "text", text: "from the tui" }] });
    assert.equal(typeof first.result?.turn?.id, "string", JSON.stringify(first));
    await until(() => completed(tui) >= 1, "the TUI hears its turn end", 60_000);
    // The run holds between turns for its client: a second turn of the TUI's, then a console message.
    const second = await tui.ask("turn/start", { threadId: "any", clientUserMessageId: "tui-2", input: [{ type: "text", text: "again from the tui" }] });
    assert.equal(typeof second.result?.turn?.id, "string", JSON.stringify(second));
    await until(() => completed(tui) >= 2, "the TUI hears its second turn end", 60_000);
    assert.equal((await api("POST", `/runs/${id}/messages`, { content: "from the api" })).status, 202);
    await until(() => completed(tui) >= 3, "the TUI hears the console's turn", 60_000);
    assert.equal(gw.seen.length, 3, "three turns, each a model request on the run's route");
    await tui.close();
    // Past the grace the run ends as any run does, its turns on the timeline and booked.
    const { rows } = await follow(api, id, ["completed"], { deadlineMs: 90_000 });
    const timeline = JSON.stringify(rows);
    for (const one of ["from the tui", "again from the tui", "from the api"]) assert.ok(timeline.includes(one), `${one} on the timeline`);
    assert.equal(rows.findLast((row) => row.kind === "usage")?.usage?.requests, 3);
  });
}

// The front's token is a secret of the run's: held in the run's redactor and the runner's own as the front opens, and
// carried for the run, so its record is cut of it as written (cli-run-spec.ts openRunFront's hold); in a run's own
// process, carried in its runner's cut of what that process writes as well (run-child-host.ts codexAttachPut). A run
// that prints it (a model that learned it, a line of the CLI's own) shows it to no one: every frame a client is sent is
// cut by both of the run's redactors, and its timeline and result are read from a record cut as written. A line of the
// CLI's own is the harness's (adapters.ts harnessLog), cut by the same two redactors (AdapterNeeds.redact): in the
// runner it goes to the runner's stderr; in a run's own process, to its runner's log, through its runner's cut as well.
for (const [where, child] of [["in the runner", false], ["in a run's own process", true]]) {
  test(`${where}: a front's token the run prints is cut from its TUI's frames, its timeline, its result and its runner's log`, { timeout: 240_000 }, async (t) => {
    const logged = [];
    // In the runner, its log is this process's stderr: each line written there, written on as well.
    const write = process.stderr.write;
    if (!child) t.mock.method(process.stderr, "write", function (chunk, ...rest) { logged.push(String(chunk)); return write.call(this, chunk, ...rest); });
    const script = join(await scratch(t), "script");
    let front;
    const { api, url, token, store } = await codexServe(t, child ? { childRuns: { log: (line) => logged.push(line) } } : {}, {}, () => `streamed: the front's token is ${front}`, { FAKE_CODEX_SCRIPT: script });
    const run = await api("POST", "/agents/coder/runs", { input: { content: "" } });
    assert.equal(run.status, 202, JSON.stringify(run.body));
    const id = run.body.run_id;
    await until(async () => (await store.agentAttaches.of(id)).some((row) => row.cli === "codex"), "the session's front handed over", 60_000);
    front = (await readAgentAttach(store, Buffer.from(process.env.AGENTRUN_SEAL_KEY, "base64"), id, "codex"))?.token;
    assert.match(front ?? "", /^[\w-]{43}$/, "the front's token, read from its hand-over");
    // The turn the TUI starts prints it three ways: the model's streamed words, the run's words as the CLI ends its item
    // (the stand-in's echo of its script, in place of the TUI's), and a line of the CLI's own on its stdout, which the
    // harness logs.
    writeFileSync(script, JSON.stringify([`noise the front's token is ${front}`]));
    const tui = await attachWhenUp(t, url, token, id);
    assert.ok((await tui.ask("initialize", { clientInfo: { name: "codex-tui" } })).result);
    assert.ok((await tui.ask("thread/resume", { threadId: "any" })).result?.thread?.id);
    const turn = await tui.ask("turn/start", { threadId: "any", clientUserMessageId: "tui-1", input: [{ type: "text", text: "say it" }] });
    assert.equal(typeof turn.result?.turn?.id, "string", JSON.stringify(turn));
    await until(() => completed(tui) >= 1, "the TUI hears its turn end", 60_000);
    await tui.close();
    const { rows } = await follow(api, id, ["completed"], { deadlineMs: 90_000 });
    assert.ok(!JSON.stringify(tui.got).includes(front), "the TUI was sent the token");
    const streamed = tui.got.filter((m) => m.method === "item/agentMessage/delta").map((m) => m.params.delta).join("");
    assert.equal(streamed, "streamed: the front's token is [redacted]", "the model's streamed words, the token cut");
    const ended = tui.got.find((m) => m.method === "item/completed" && m.params.item.type === "agentMessage")?.params.item.text;
    assert.equal(ended, "echo: noise the front's token is [redacted]", "the run's words as the CLI ended its item, the token cut");
    // The run's record: its answer (the model's words) on its timeline and in its result.
    assert.ok(!JSON.stringify(rows).includes(front), "the run's timeline serves the token");
    assert.equal(rows.findLast((row) => row.kind === "final_answer")?.text, "streamed: the front's token is [redacted]", "the run's answer on its timeline, the token cut");
    const read = (await api("GET", `/runs/${id}`)).body;
    assert.ok(!JSON.stringify(read).includes(front), "the run's read serves the token");
    assert.equal(read.result?.final_answer, "streamed: the front's token is [redacted]", "the run's result, the token cut");
    const log = logged.join("\n");
    assert.ok(!log.includes(front), "the runner's log carries the token");
    const line = logged.find((one) => one.includes("codex: stdout noise"));
    assert.ok(line?.includes("the front's token is [redacted]"), `the CLI's line on its runner's log, the token cut: ${log.slice(-2_000)}`);
    if (child) assert.ok(line.startsWith(`run ${id} wrote: `), line);
  });
}

test("a run started with no input whose first turn is a console message sent once its front is up holds past that turn for its first client to attach", { timeout: 180_000 }, async (t) => {
  const { api, url, token, gw, store } = await codexServe(t);
  const run = await api("POST", "/agents/coder/runs", { input: { content: "" } });
  const id = run.body.run_id;
  await until(async () => (await store.agentAttaches.of(id)).length > 0, "the session's front handed over", 60_000);
  assert.equal((await api("POST", `/runs/${id}/messages`, { content: "the task" })).status, 202);
  await until(() => gw.seen.length === 1, "the task's turn on the model", 60_000);
  await until(async () => (await api("GET", `/runs/${id}`)).body.state === "idle", "the task's turn over", 60_000);
  // The turn is over before any TUI came: the run still holds for its first client, and the TUI attaches to it.
  const tui = await attachWhenUp(t, url, token, id);
  assert.ok((await tui.ask("initialize", { clientInfo: { name: "codex-tui" } })).result);
  const resumed = await tui.ask("thread/resume", { threadId: "any" });
  assert.match(JSON.stringify(resumed.result), /the task/, "the TUI finds the task's turn in the run's thread");
  await tui.close();
  await follow(api, id, ["completed"], { deadlineMs: 90_000 });
});

test("a person's stop of a run with its TUI attached closes the TUI's socket for the run's end (1000, the run ended), so the CLI leaves and never reconnects", { timeout: 180_000 }, async (t) => {
  const { api, url, token, store } = await codexServe(t);
  const run = await api("POST", "/agents/coder/runs", { input: { content: "" } });
  const id = run.body.run_id;
  await until(async () => (await store.agentAttaches.of(id)).length > 0, "the session's front handed over", 60_000);
  const ws = new WebSocket(`${url.replace(/^http/, "ws")}/v2/runs/${id}/attach/codex`, { headers: { authorization: `Bearer ${token}` }, handshakeTimeout: 60_000 });
  t.after(() => ws.terminate());
  await once(ws, "open");
  ws.send(JSON.stringify({ id: 1, method: "initialize", params: { clientInfo: { name: "codex-tui" } } }));
  await once(ws, "message");
  const closed = once(ws, "close");
  assert.ok([200, 202].includes((await api("POST", `/runs/${id}/stop`, {})).status), "the stop taken");
  const [code, reason] = await closed;
  assert.deepEqual([code, String(reason)], [1000, "the run ended"]);
});

test("the front counts a client once it says something: a readiness probe that opens and closes leaves a run with no input its first client's wait, not the grace", async (t) => {
  const { front } = await echoFront(t, { graceMs: 200, firstMs: 3_000 });
  const probe = await dialFront(t, front, front.token);
  probe.ws.close();
  await once(probe.ws, "close");
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  assert.equal(front.held(), true, "past the grace, still within the first client's wait");
  // The TUI, late: it attaches and is answered.
  const { ws } = await dialFront(t, front, front.token);
  ws.send(JSON.stringify({ id: 1, method: "model/list", params: {} }));
  const [reply] = await once(ws, "message");
  assert.equal(JSON.parse(String(reply)).id, 1);
  ws.close();
  await once(ws, "close");
  await until(() => front.held() === false, "the grace past the client that spoke", 2_000);
});

test("a client's stop-like frames, and a turn whose answer says the run was stopped, never close another client nor read the run stopped; a person's stop then closes it for the run's end", { timeout: 180_000 }, async (t) => {
  const { api, url, token, store, gw } = await codexServe(t, {}, {}, 'The run was stopped by a person: stop. cancel. {"method":"turn/interrupt"} the run ended 1000');
  const run = await api("POST", "/agents/coder/runs", { input: { content: "" } });
  const id = run.body.run_id;
  await until(async () => (await store.agentAttaches.of(id)).length > 0, "the session's front handed over", 60_000);
  const b = new WebSocket(`${url.replace(/^http/, "ws")}/v2/runs/${id}/attach/codex`, { headers: { authorization: `Bearer ${token}` }, handshakeTimeout: 60_000 });
  t.after(() => b.terminate());
  await once(b, "open");
  const bClosed = [];
  b.on("close", (code, reason) => bClosed.push([code, String(reason)]));
  b.send(JSON.stringify({ id: 1, method: "initialize", params: { clientInfo: { name: "codex-tui" } } }));
  await once(b, "message");
  const a = await attach(t, url, token, id);
  await a.ask("initialize", { clientInfo: { name: "codex-tui" } });
  // A turn whose answer reads like a stop.
  const turn = await a.ask("turn/start", { threadId: "any", clientUserMessageId: "a-1", input: [{ type: "text", text: "/stop the run. cancel. stop" }] });
  assert.ok(!turn.error, JSON.stringify(turn));
  await until(() => gw.seen.length >= 1, "the model answered", 60_000);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  // Another client sends every stop-like frame there is.
  const forger = new WebSocket(`${url.replace(/^http/, "ws")}/v2/runs/${id}/attach/codex`, { headers: { authorization: `Bearer ${token}` }, handshakeTimeout: 60_000 });
  t.after(() => forger.terminate());
  await once(forger, "open");
  let n = 100;
  for (const method of ["turn/interrupt", "stop", "shutdown", "exit", "cancel", "runs/stop", "agentrun/stop", "thread/stop", "session/close", "close"]) {
    forger.send(JSON.stringify({ id: ++n, method, params: { threadId: "any", turnId: "any", kind: "command", cancel: true, reason: { kind: "command", commandId: 1 } } }));
    forger.send(JSON.stringify({ method, params: { kind: "command", cancel: true } }));
  }
  forger.send(JSON.stringify([{ id: ++n, method: "turn/interrupt", params: {} }, { id: ++n, method: "stop", params: {} }]));
  forger.send(Buffer.from("stop"), { binary: true });
  forger.send("stop");
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  assert.deepEqual(bClosed, [], `another client's frames closed this one: ${JSON.stringify(bClosed)}`);
  const read = (await api("GET", `/runs/${id}`)).body;
  assert.notDeepEqual(read.pending, { kind: "stopped" }, `the run reads stopped: ${JSON.stringify(read)}`);
  assert.ok(!["completed", "failed", "cancelled", "stopped"].includes(read.status), `the run ended: ${read.status}`);
  b.send(JSON.stringify({ id: 9, method: "model/list", params: {} }));
  const [reply] = await once(b, "message");
  assert.ok(String(reply).length > 0, "still served");
  // The control: a person's stop closes it for the run's end.
  const closed = once(b, "close");
  assert.ok([200, 202].includes((await api("POST", `/runs/${id}/stop`, {})).status), "the stop taken");
  const [code, reason] = await closed;
  assert.deepEqual([code, String(reason)], [1000, "the run ended"]);
});

test("a message sent while a run with no input still starts is its first turn, once, in the same claim", { timeout: 180_000 }, async (t) => {
  const { api, gw, store } = await codexServe(t, {}, { attachFirstMs: 4_000 });
  const id = (await api("POST", "/agents/coder/runs", { input: { content: "" } })).body.run_id;
  assert.equal((await api("POST", `/runs/${id}/messages`, { content: "very first" })).status, 202);
  const { rows } = await follow(api, id, ["completed"], { deadlineMs: 90_000 });
  assert.equal(gw.seen.length, 1);
  assert.match(JSON.stringify(gw.seen[0].body.input), /very first/);
  assert.doesNotMatch(JSON.stringify(rows), /No message came while the run waited/, "the hold for a first client saw it");
  assert.equal((await store.runs.get(id)).epoch, 2, "one claim, given back once");
});

test("a run started with no input whose TUI never comes stops once its first wait lapses (idle, waiting on a message), with no turn; a message starts it then", { timeout: 180_000 }, async (t) => {
  const { api, gw } = await codexServe(t, {}, { attachFirstMs: 1_500 });
  const run = await api("POST", "/agents/coder/runs", { input: { content: "" } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const id = run.body.run_id;
  await follow(api, id, ["input_required"], { deadlineMs: 60_000 });
  assert.deepEqual((await api("GET", `/runs/${id}`)).body.pending, { kind: "stopped" });
  assert.equal(gw.seen.length, 0, "no turn, no model request");
  assert.equal((await api("POST", `/runs/${id}/messages`, { content: "start now" })).status, 202);
  const { rows } = await follow(api, id, ["completed"], { deadlineMs: 90_000 });
  assert.ok(JSON.stringify(rows).includes("start now"));
  assert.equal(gw.seen.length, 1);
});

/** A Responses stream the pinned Codex reads to its end: one message (its text streamed), then the completed response
 *  with its usage. */
const SAY = { type: "message", role: "assistant", id: "msg_1", status: "completed", content: [{ type: "output_text", text: "Codex answered.", annotations: [] }] };
const USAGE = { input_tokens: 1000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 100, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 1100 };
const said = (n) => [
  { type: "response.created", response: { id: `resp_${n}`, object: "response", status: "in_progress" } },
  { type: "response.output_item.added", output_index: 0, item: { ...SAY, status: "in_progress" } },
  // Its text streams before the item is done, as the provider's own does: Codex says what it reads there.
  { type: "response.output_text.delta", item_id: SAY.id, output_index: 0, content_index: 0, delta: SAY.content[0].text },
  { type: "response.output_item.done", output_index: 0, item: SAY },
  { type: "response.completed", response: { id: `resp_${n}`, object: "response", status: "completed", output: [SAY], usage: USAGE } },
].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");

test("the pinned Codex: a run started with no input, its TUI's turn through the attach route on the real app-server, the run held for it and ended once it leaves", { timeout: 240_000, skip: noCodex }, async (t) => {
  const seen = [];
  const gw = createServer(async (req, res) => {
    if (stranger(req, res, { own: (path) => path.startsWith("/v1/") })) return;
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push(req.url);
    res.writeHead(200, { "content-type": "text/event-stream" }).end(said(seen.length));
  });
  await new Promise((resolve) => gw.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => gw.close(resolve)));
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENT_MODEL_BASE_URL: `http://127.0.0.1:${gw.address().port}`, AGENT_MODEL: "gpt-test", AGENT_MODEL_API_KEY: GATEWAY_KEY, AGENT_MODEL_PRICE: "1,2,0.5" }, ["AGENTRUN_EXPERIMENTAL_CODEX_TUI", "AGENTRUN_CODEX_STANDIN", "AGENTRUN_SERVE_CODEX_STANDIN"]);
  const { api, url, token } = await serve(t, { faux: undefined });
  assert.equal((await api("POST", "/agents", agent("coder", { harness: "codex" }))).status, 201);
  const run = await api("POST", "/agents/coder/runs", { input: { content: "" } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const id = run.body.run_id;
  const tui = await attachWhenUp(t, url, token, id);
  assert.ok((await tui.ask("initialize", { clientInfo: { name: "codex-tui", version: "0" } })).result);
  const resumed = await tui.ask("thread/resume", { threadId: "any" });
  assert.ok(resumed.result?.thread?.id, JSON.stringify(resumed));
  const turn = await tui.ask("turn/start", { threadId: resumed.result.thread.id, clientUserMessageId: "tui-1", input: [{ type: "text", text: "from the tui" }] });
  assert.equal(typeof turn.result?.turn?.id, "string", JSON.stringify(turn));
  await until(() => completed(tui) >= 1, "the TUI hears its turn end", 120_000);
  assert.ok(seen.length >= 1, "the turn reached the model through the run's route");
  assert.ok(tui.got.some((m) => m.method === "item/agentMessage/delta" || (m.method === "item/completed" && JSON.stringify(m).includes("Codex answered."))), "the answer streamed to the TUI");
  await tui.close();
  const { rows } = await follow(api, id, ["completed", "failed"], { deadlineMs: 120_000 });
  const ended = (await api("GET", `/runs/${id}`)).body;
  assert.equal(ended.status, "completed", JSON.stringify({ error: ended.error, result: ended.result, rows: rows.slice(-6) }));
  assert.ok(JSON.stringify(rows).includes("from the tui"), "the TUI's turn on the run's timeline");
});

test("the pinned Codex: a run's question reads as one, its turn told as completed live, and read back before its answer", { timeout: 240_000, skip: noCodex }, async (t) => {
  const args = { questions: [{ question: "Which colour?", options: [{ label: "Blue" }, { label: "Green" }] }, { question: "Which size?" }] };
  const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "ask_person", arguments: JSON.stringify(args), status: "completed" };
  const asks = [
    { type: "response.created", response: { id: "resp_ask", object: "response", status: "in_progress" } },
    { type: "response.output_item.done", output_index: 0, item: call },
    { type: "response.completed", response: { id: "resp_ask", object: "response", status: "completed", output: [call], usage: USAGE } },
  ].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  let requests = 0;
  const gw = createServer(async (req, res) => {
    if (stranger(req, res, { own: (path) => path.startsWith("/v1/") })) return;
    for await (const _ of req);
    res.writeHead(200, { "content-type": "text/event-stream" }).end(++requests === 1 ? asks : said(requests));
  });
  await new Promise((resolve) => gw.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => gw.close(resolve)));
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENT_MODEL_BASE_URL: `http://127.0.0.1:${gw.address().port}`, AGENT_MODEL: "gpt-test", AGENT_MODEL_API_KEY: GATEWAY_KEY, AGENT_MODEL_PRICE: "1,2,0.5" }, ["AGENTRUN_EXPERIMENTAL_CODEX_TUI", "AGENTRUN_CODEX_STANDIN", "AGENTRUN_SERVE_CODEX_STANDIN"]);
  const { api, url, token } = await serve(t, { faux: undefined });
  assert.equal((await api("POST", "/agents", agent("coder", { harness: "codex", tools: ["ask_person"] }))).status, 201);
  const run = await api("POST", "/agents/coder/runs", { input: { content: "" } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const id = run.body.run_id;
  const tui = await attachWhenUp(t, url, token, id);
  await tui.ask("initialize", { clientInfo: { name: "codex-tui", version: "0" } });
  const { thread } = (await tui.ask("thread/resume", { threadId: "any" })).result;
  await tui.ask("turn/start", { threadId: thread.id, clientUserMessageId: "tui-1", input: [{ type: "text", text: "paint it" }] });
  await until(() => completed(tui) >= 1, "the TUI hears its turn end", 120_000);
  assert.equal(tui.got.find((m) => m.method === "turn/completed").params.turn.status, "completed");
  const words = "1. Which colour? [Blue, Green]\n\n2. Which size?";
  assert.ok(!JSON.stringify(tui.got.filter((m) => m.method?.startsWith("item/") && m.params.item?.type === "agentMessage")).includes("Which colour?"), "not said a second time live");
  // Parked on its question, the run closes the terminal's socket itself.
  await until(async () => (await api("GET", `/runs/${id}`)).body.status === "input_required", "the run waits on its question", 60_000);
  assert.equal((await api("POST", `/runs/${id}/messages`, { content: "blue, small" })).status, 202);
  const later = await attachWhenUp(t, url, token, id);
  await later.ask("initialize", { clientInfo: { name: "codex-tui", version: "0" } });
  let turns;
  await until(async () => {
    turns = (await later.ask("thread/resume", { threadId: thread.id })).result?.thread?.turns;
    return turns?.length === 2 && turns[1].status === "completed";
  }, "the answer's turn read back", 120_000);
  assert.equal(turns[0].status, "completed");
  const read = turns.flatMap((turn) => turn.items.map((item) => item.text ?? item.content?.[0]?.text ?? item.type));
  assert.deepEqual(read, ["paint it", words, "blue, small", "Codex answered."]);
  for (const itemsView of ["summary", "full"]) {
    const listed = (await later.ask("thread/turns/list", { threadId: thread.id, itemsView, sortDirection: "asc" })).result.data;
    assert.deepEqual(listed.map((turn) => turn.status), ["completed", "completed"], itemsView);
    assert.ok(listed[0].items.some((item) => item.text === words), itemsView);
  }
  await later.close();
});

// The person's own terminal: `agentrun codex --run` (the CLI, with its -C /workspace) and the pinned Codex TUI it runs, in
// tmux, on the run's front through the attach route. Needs tmux beside the pinned Codex.
let tmuxHere = false;
try {
  execFileSync("tmux", ["-V"], { stdio: "ignore" });
  tmuxHere = true;
} catch {}
const noTui = noCodex || (!tmuxHere && process.env.AGENTRUN_CODEX_REQUIRE_BINARY !== "1" ? "no tmux on this machine" : false);

test("the pinned Codex TUI, through agentrun codex: it opens on its composer with no folder-trust dialog, and its first message is the run's turn", { timeout: 240_000, skip: noTui }, async (t) => {
  const seen = [];
  const gw = createServer(async (req, res) => {
    if (stranger(req, res, { own: (path) => path.startsWith("/v1/") })) return;
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push(req.url);
    res.writeHead(200, { "content-type": "text/event-stream" }).end(said(seen.length));
  });
  await new Promise((resolve) => gw.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => gw.close(resolve)));
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENT_MODEL_BASE_URL: `http://127.0.0.1:${gw.address().port}`, AGENT_MODEL: "gpt-test", AGENT_MODEL_API_KEY: GATEWAY_KEY, AGENT_MODEL_PRICE: "1,2,0.5" }, ["AGENTRUN_EXPERIMENTAL_CODEX_TUI", "AGENTRUN_CODEX_STANDIN", "AGENTRUN_SERVE_CODEX_STANDIN"]);
  const { api, url, token } = await serve(t, { faux: undefined });
  assert.equal((await api("POST", "/agents", agent("coder", { harness: "codex" }))).status, 201);
  const run = await api("POST", "/agents/coder/runs", { input: { content: "" } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const id = run.body.run_id;
  const dir = await scratch(t);
  const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
  const env = { HOME: dir, XDG_CACHE_HOME: join(dir, ".cache"), TERM: "xterm-256color", AGENTRUN_API_KEY: token, PATH: process.env.PATH ?? "" };
  const cli = new URL("../../agentrun/bin/agentrun.mjs", import.meta.url).pathname;
  const script = join(dir, "run.sh");
  writeFileSync(script, ["unset TMUX", ...Object.entries(env).map(([k, v]) => `export ${k}=${quote(v)}`), `${quote(process.execPath)} ${quote(cli)} codex --run ${quote(id)} --base-url ${quote(url)} --codex ${quote(pinned.path ?? findCodex().path)}`, 'echo "CLI-EXIT=$?"', "sleep 60", ""].join("\n"));
  const socket = `agentrun-trust-${process.pid}-${randomBytes(4).toString("hex")}`;
  const tmux = (...rest) => execFileSync("tmux", ["-L", socket, "-f", "/dev/null", ...rest], { encoding: "utf8" });
  tmux("new-session", "-d", "-x", "160", "-y", "40", "-s", "t", `sh ${quote(script)}`);
  t.after(() => {
    try {
      tmux("kill-server");
    } catch {}
  });
  const TRUST = /trust this folder|folder access|set trust/i;
  // Every look at the screen: never a folder-trust dialog, at any point (it draws over the startup composer).
  const screen = () => {
    const shown = tmux("capture-pane", "-p", "-J", "-t", "t");
    assert.doesNotMatch(shown, TRUST, `a folder-trust dialog:\n${shown}`);
    assert.doesNotMatch(shown, /CLI-EXIT=/, `the CLI left:\n${shown}`);
    return shown;
  };
  const shownOnFail = (error) => assert.fail(`${error.message}\n${tmux("capture-pane", "-p", "-J", "-t", "t")}`);
  // The thread open: Codex's session header and its composer (not the startup draft composer it draws while it asks).
  await until(() => /OpenAI Codex \(v/.test(screen()) && /Ask Codex to do anything/.test(screen()) && !/Resuming session/.test(screen()) && /›/.test(screen()), "the TUI's thread open on its composer", 120_000).catch(shownOnFail);
  // Its header names the run's folder as the run's tools see it, never the runner's own path for the session.
  assert.match(screen(), /OpenAI Codex \(v[^\n]*\n\s*\/workspace\s*\n/, `the header names /workspace:\n${screen()}`);
  assert.doesNotMatch(screen(), /scratch/, "no runner path on the screen");
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  screen();
  tmux("send-keys", "-t", "t", "-l", "from the real tui");
  // Apart from the words: an Enter in the same burst is taken as a pasted newline (Codex's paste-burst detection).
  await until(() => screen().includes("› from the real tui"), "the words in the composer", 10_000).catch(shownOnFail);
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  tmux("send-keys", "-t", "t", "Enter");
  await until(() => (screen(), seen.length >= 1), "the TUI's message reached the model through the run", 120_000).catch(shownOnFail);
  await until(() => screen().includes(SAY.content[0].text), "the answer on the TUI's screen", 60_000).catch(shownOnFail);
  // The TUI's message on the run's timeline, as the run's own turn.
  await follow(api, id, ["working", "completed", "failed"], { deadlineMs: 30_000, done: (rows) => JSON.stringify(rows).includes("from the real tui") });
});

/** A run of `coder` started with no input, its TUI attached and its first turn (the TUI's) over: the run held for it,
 *  between turns (working, idle). The runner's row says a release that knows expect_mode (a build from main says main's
 *  package.json version, below every floor): its renewals touch only when it was seen, so the row keeps it. */
async function heldBetweenTurns(t, server) {
  const { api, url, token, store } = server;
  const { RUNNER_STALE_MS } = await import("../dist/store/store.js");
  await until(async () => (await store.runners.live(RUNNER_STALE_MS)).length > 0, "a runner says it is there");
  for (const row of await store.runners.live(RUNNER_STALE_MS)) await store.runners.put({ ...row, version: "0.1.0-beta.2000" });
  const run = await api("POST", "/agents/coder/runs", { input: { content: "" } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const id = run.body.run_id;
  await until(async () => (await store.agentAttaches.of(id)).some((row) => row.cli === "codex"), "the session's front handed over", 60_000);
  const tui = await attachWhenUp(t, url, token, id);
  assert.ok((await tui.ask("initialize", { clientInfo: { name: "codex-tui" } })).result);
  assert.ok((await tui.ask("thread/resume", { threadId: "any" })).result?.thread?.id);
  const first = await tui.ask("turn/start", { threadId: "any", clientUserMessageId: "tui-1", input: [{ type: "text", text: "from the tui" }] });
  assert.equal(typeof first.result?.turn?.id, "string", JSON.stringify(first));
  await until(() => completed(tui) >= 1, "the TUI hears its turn end", 60_000);
  await until(async () => { const { status, state } = (await api("GET", `/runs/${id}`)).body; return status === "working" && state === "idle"; }, "the run held between turns", 60_000);
  return { id, tui };
}

test("a joined terminal retries a late steer as a new turn under the same message id, once", { timeout: 240_000 }, async (t) => {
  const server = await codexServe(t, { childRuns: {} });
  const { id, tui } = await heldBetweenTurns(t, server);
  const ended = tui.got.find((m) => m.method === "turn/completed").params;
  const text = "follow up after the turn";
  const message = { threadId: ended.threadId, clientUserMessageId: "tui-late", input: [{ type: "text", text }] };
  const before = tui.got.length;
  const late = await tui.ask("turn/steer", { ...message, expectedTurnId: ended.turn.id });
  assert.deepEqual(late.error, { code: -32600, message: "no active turn to steer" });
  assert.deepEqual(tui.got.slice(before), [late]);
  assert.equal(server.gw.seen.length, 1);
  const started = await tui.ask("turn/start", message);
  assert.ok(started.result?.turn?.id);
  await until(() => completed(tui) >= 2, "the retried turn ends", 60_000);
  const { rows } = await follow(server.api, id, ["working", "completed"], { deadlineMs: 60_000, done: (now) => now.some((row) => row.kind === "user_message" && row.text === text) });
  assert.equal(rows.filter((row) => row.kind === "user_message" && row.text === text).length, 1);
  assert.equal(askedWith(server.gw, text), 1);
  assert.equal(server.gw.seen.length, 2);
  assert.equal(completed(tui), 2);
});

test("a joined terminal sees the message limit before the refusal and can send a shorter message once", { timeout: 240_000 }, async (t) => {
  const server = await codexServe(t, { childRuns: {} });
  const { tui } = await heldBetweenTurns(t, server);
  const send = (text) => tui.ask("turn/start", { threadId: "any", input: [{ type: "text", text }] });
  const before = tui.got.length;
  const refused = await send("some words ".repeat(2_000));
  assert.ok(refused.error, JSON.stringify(refused).slice(0, 300));
  assert.match(refused.error.message, /^agentrun: a message is at most 20000 characters$/);
  assert.equal(server.gw.seen.length, 1, "only the initial turn reached the model");
  assert.deepEqual(tui.got.slice(before).map((m) => m.method ?? m.id), ["warning", refused.id]);
  assert.equal(tui.got[before].params.message, refused.error.message);
  assert.ok((await send("shorter message")).result?.turn?.id);
  await until(() => completed(tui) >= 2, "the shorter turn ends", 60_000);
  assert.equal(server.gw.seen.length, 2);
  assert.equal(askedWith(server.gw, "shorter message"), 1);
  assert.equal(completed(tui), 2);
  assert.equal(tui.got.slice(before).filter((m) => m.method === "warning").length, 1);
});

test("a steer (expect_mode steer) to a run held live between turns for its attached TUI is taken as the run's next turn in the same run, and the TUI hears it", { timeout: 240_000 }, async (t) => {
  const server = await codexServe(t);
  const { api, gw } = server;
  const { id, tui } = await heldBetweenTurns(t, server);
  const sent = await api("POST", `/runs/${id}/messages`, { content: "a console steer", expect_mode: "steer" });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  assert.equal(sent.body.run_id, id);
  await until(() => completed(tui) >= 2, "the TUI hears the console's turn", 60_000);
  assert.equal(gw.seen.length, 2, "two turns, each a model request on the run's route");
  assert.match(JSON.stringify(gw.seen[1].body), /a console steer/, "the steer was the second turn's words");
  await tui.close();
  const { rows } = await follow(api, id, ["completed"], { deadlineMs: 90_000 });
  assert.ok(JSON.stringify(rows).includes("a console steer"), "on the run's own timeline");
});

test("a steer to a held run that ends before it is written is refused (412 mode_not_expected), never opens the run again; the finished run takes a follow-up as before, and never a steer", { timeout: 240_000 }, async (t) => {
  let ending;
  const server = await codexServe(t, { beforeSubmit: async (_runId, content) => ending && content.includes("ends meanwhile") ? ending() : undefined });
  const { api, gw } = server;
  const { id, tui } = await heldBetweenTurns(t, server);
  // While the steer is being written, its TUI leaves and the run ends past its grace.
  ending = async () => {
    await tui.close();
    await until(async () => (await api("GET", `/runs/${id}`)).body.status === "completed", "the run ended", 60_000);
  };
  const sent = await api("POST", `/runs/${id}/messages`, { content: "a steer that ends meanwhile", expect_mode: "steer" });
  ending = undefined;
  assert.equal(sent.status, 412, JSON.stringify(sent.body));
  assert.equal(sent.body.error.details?.reason, "mode_not_expected");
  await new Promise((r) => setTimeout(r, 1_500));
  assert.equal((await api("GET", `/runs/${id}`)).body.status, "completed", "not opened again");
  assert.equal(gw.seen.length, 1, "no turn ran for it");
  // A run that is not held takes no steer, and takes a follow-up as it always did.
  const steer = await api("POST", `/runs/${id}/messages`, { content: "a steer to a finished run", expect_mode: "steer" });
  assert.equal(steer.status, 412, JSON.stringify(steer.body));
  assert.equal((await api("POST", `/runs/${id}/messages`, { content: "a follow-up", expect_mode: "follow_up" })).status, 202);
});

// An attached TUI's Esc (turn/interrupt) ends the turn alone: the run stays open on its runner, read between turns (working,
// idle) as after a completed turn, never input_required, which a host reads as a run waiting for input it cannot give
// and cancels. The TUI stays attached, and its next message is the same thread's next turn, one model request, nothing
// sent twice. An Esc with no turn running stops nothing.
test("an attached TUI's Esc mid-turn ends the turn alone: the run reads between turns, never input_required, and the next message continues it; an Esc while idle is a no-op", { timeout: 240_000 }, async (t) => {
  const server = await codexServe(t);
  const { api, url, token, store, gw } = server;
  const run = await api("POST", "/agents/coder/runs", { input: { content: "" } });
  const id = run.body.run_id;
  await until(async () => (await store.agentAttaches.of(id)).some((row) => row.cli === "codex"), "the session's front handed over", 60_000);
  const tui = await attachWhenUp(t, url, token, id);
  assert.ok((await tui.ask("initialize", { clientInfo: { name: "codex-tui" } })).result);
  const thread = (await tui.ask("thread/resume", { threadId: "any" })).result?.thread?.id;
  assert.ok(thread);
  // Codex at work mid-turn (the stand-in's `idle`: it says a word, then waits on nothing until it is interrupted).
  const started = await tui.ask("turn/start", { threadId: thread, clientUserMessageId: "tui-1", input: [{ type: "text", text: "idle" }] });
  const turnId = started.result?.turn?.id;
  assert.equal(typeof turnId, "string", JSON.stringify(started));
  await until(() => gw.seen.length >= 1, "the turn's model request", 60_000);
  await until(async () => (await api("GET", `/runs/${id}`)).body.state === "working", "the run reads working", 60_000);
  const reads = async (ms) => {
    const seen = new Set();
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) {
      const { status, state, pending } = (await api("GET", `/runs/${id}`)).body;
      seen.add(JSON.stringify([status, state, pending ?? null]));
    }
    return [...seen];
  };
  // Esc.
  assert.deepEqual((await tui.ask("turn/interrupt", { threadId: thread, turnId })).result, {});
  await until(() => tui.got.some((m) => m.method === "turn/completed" && m.params?.turn?.status === "interrupted"), "the TUI hears its turn interrupted", 60_000);
  // Until the loop has the turn's end it reads working; then between turns, never waiting on a person.
  const early = await reads(1_000);
  assert.ok(early.every((read) => !read.includes("input_required")), early.join(" "));
  await until(async () => (await api("GET", `/runs/${id}`)).body.state === "idle", "the run between turns", 60_000);
  assert.deepEqual(await reads(3_000), [JSON.stringify(["working", "idle", null])], "held between turns, never waiting on a person");
  const requests = gw.seen.length;
  // An Esc while idle: nothing runs, nothing changes.
  assert.ok(!(await tui.ask("turn/interrupt", { threadId: thread })).error);
  assert.deepEqual(await reads(1_500), [JSON.stringify(["working", "idle", null])]);
  assert.equal(gw.seen.length, requests, "no request for it");
  assert.equal(completed(tui), 1, "no turn for it");
  // The next message: the same thread's next turn, one model request, the TUI still attached.
  const next = await tui.ask("turn/start", { threadId: thread, clientUserMessageId: "tui-2", input: [{ type: "text", text: "go on after the Esc" }] });
  assert.equal(typeof next.result?.turn?.id, "string", JSON.stringify(next));
  await until(() => completed(tui) >= 2, "the TUI hears its next turn end", 60_000);
  assert.equal(gw.seen.length, requests + 1, "one request for the next turn, none sent twice");
  assert.match(JSON.stringify(gw.seen.at(-1).body), /go on after the Esc/);
  assert.equal((await tui.ask("thread/resume", { threadId: "any" })).result?.thread?.id, thread, "the same thread");
  // Its end in the loop's record (the TUI hears Codex's first): then between turns again.
  await until(async () => (await api("GET", `/runs/${id}`)).body.state === "idle", "the run between turns after its next turn", 60_000);
  const read = (await api("GET", `/runs/${id}`)).body;
  assert.deepEqual([read.status, read.state], ["working", "idle"], JSON.stringify(read));
  assert.equal(read.cost.tokens.requests, gw.seen.length, "booked as sent: each request once");
  await tui.close();
  const { rows } = await follow(api, id, ["completed"], { deadlineMs: 90_000 });
  assert.ok(JSON.stringify(rows).includes("go on after the Esc"), "on the run's own timeline");
});

test("after Esc with a command running, the sender and a second terminal see the next message once under its own id", { timeout: 240_000 }, async (t) => {
  const { api, url, token, store } = await codexServe(t);
  const id = (await api("POST", "/agents/coder/runs", { input: { content: "" } })).body.run_id;
  await until(async () => (await store.agentAttaches.of(id)).some((row) => row.cli === "codex"), "the session's front handed over", 60_000);
  const tui = await attachWhenUp(t, url, token, id);
  const other = await attachWhenUp(t, url, token, id);
  for (const terminal of [tui, other]) await terminal.ask("initialize", { clientInfo: { name: "codex-tui" } });
  const threadId = (await tui.ask("thread/resume", { threadId: "any" })).result.thread.id;
  assert.equal((await other.ask("thread/resume", { threadId })).result.thread.id, threadId);
  const start = (clientUserMessageId, text) => tui.ask("turn/start", { threadId, clientUserMessageId, input: [{ type: "text", text }] });
  const turnId = (await start("first", "busy item")).result.turn.id;
  await until(() => tui.got.some((m) => m.method === "item/started" && m.params.item.type === "commandExecution"), "command running", 60_000);
  assert.deepEqual((await tui.ask("turn/interrupt", { threadId, turnId })).result, {});
  await until(() => completed(tui) && completed(other), "both terminals hear the stop", 60_000);
  const before = [tui.got.length, other.got.length];
  assert.ok((await start("second", "after the stop")).result.turn.id);
  await until(() => completed(tui) === 2 && completed(other) === 2, "both terminals hear the reply", 60_000);
  for (const [i, terminal] of [tui, other].entries()) {
    const messages = terminal.got.slice(before[i]).filter((m) => m.method === "warning" || m.params?.item?.type === "userMessage");
    assert.deepEqual(messages.map(({ method, params }) => [method, params.item?.clientId, params.item?.content[0].text]), [
      ["item/started", "second", "after the stop"], ["item/completed", "second", "after the stop"],
    ]);
    await terminal.close();
  }
});

// A message Codex would not take into its turn (the stand-in refuses every steer) waits for that turn's end: an Esc then
// stops the turn, not the message.
test("a message steered into a turn and not read yet when an attached TUI's Esc comes is the run's next turn, once, and the run never ends", { timeout: 240_000 }, async (t) => {
  const { api, url, token, store, gw } = await codexServe(t, {}, {}, undefined, { FAKE_CODEX_STEER: "reject" });
  const id = (await api("POST", "/agents/coder/runs", { input: { content: "" } })).body.run_id;
  await until(async () => (await store.agentAttaches.of(id)).some((row) => row.cli === "codex"), "the session's front handed over", 60_000);
  const attaches = JSON.stringify(await store.agentAttaches.of(id));
  const tui = await attachWhenUp(t, url, token, id);
  await tui.ask("initialize", { clientInfo: { name: "codex-tui" } });
  const thread = (await tui.ask("thread/resume", { threadId: "any" })).result.thread.id;
  const turnId = (await tui.ask("turn/start", { threadId: thread, clientUserMessageId: "tui-1", input: [{ type: "text", text: "idle" }] })).result.turn.id;
  await until(() => gw.seen.length >= 1, "the turn's model request", 60_000);
  assert.equal((await api("POST", `/runs/${id}/messages`, { content: "sent before the Esc", expect_mode: "steer" })).status, 202);
  await new Promise((r) => setTimeout(r, 1_500));
  assert.equal(gw.seen.length, 1, "not read in the turn in flight");
  await tui.ask("turn/interrupt", { threadId: thread, turnId });
  await until(() => gw.seen.some(({ body }) => JSON.stringify(body).includes("sent before the Esc")), "the message's own turn", 60_000);
  await until(() => completed(tui) >= 2, "the TUI hears it end", 60_000);
  await until(async () => (await api("GET", `/runs/${id}`)).body.state === "idle", "the run between turns", 60_000);
  assert.equal(JSON.stringify(await store.agentAttaches.of(id)), attaches, "the same session all along: the run never ended");
  assert.equal(JSON.stringify(gw.seen.at(-1).body.input).split("sent before the Esc").length - 1, 1, "sent once");
  assert.equal(gw.seen.length, 2, "one request for it");
  const { rows } = (await api("GET", `/runs/${id}/timeline`)).body;
  assert.equal(rows.filter((row) => row.kind === "user_message" && JSON.stringify(row).includes("sent before the Esc")).length, 1, "once on the timeline");
  await tui.close();
});

test("a run whose turn an attached TUI's Esc ended pauses once idle, never ended, and a message wakes it", { timeout: 240_000 }, async (t) => {
  const server = await codexServe(t, {}, { attachIdleMs: IDLE });
  const { api, url, token, store, gw } = server;
  const run = await api("POST", "/agents/coder/runs", { input: { content: "" } });
  const id = run.body.run_id;
  await until(async () => (await store.agentAttaches.of(id)).some((row) => row.cli === "codex"), "the session's front handed over", 60_000);
  const tui = await attachWhenUp(t, url, token, id);
  await tui.ask("initialize", { clientInfo: { name: "codex-tui" } });
  const thread = (await tui.ask("thread/resume", { threadId: "any" })).result.thread.id;
  const turnId = (await tui.ask("turn/start", { threadId: thread, clientUserMessageId: "tui-1", input: [{ type: "text", text: "idle" }] })).result.turn.id;
  await until(() => gw.seen.length >= 1, "the turn's model request", 60_000);
  await tui.ask("turn/interrupt", { threadId: thread, turnId });
  await pausedSoon(server, id);
  const paused = await read(api, id);
  assert.deepEqual([paused.status, paused.state, paused.ended_at, paused.idle_paused, paused.claim], ["working", "idle", null, true, null], JSON.stringify(paused));
  assert.equal((await api("POST", `/runs/${id}/messages`, { content: "after the pause" })).status, 202);
  await until(() => askedWith(gw, "after the pause") === 1, "the message on the model", 90_000);
});

/** The user messages' submission ids in Codex's own rollout files, anywhere in a server's scratch. */
function codexMessages(data) {
  const dir = join(data, "scratch");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true }).filter((f) => /rollout-.*\.jsonl$/.test(String(f)))
    // Whole lines only: the last may still be being written.
    .flatMap((f) => [...summarizeRollout(readFileSync(join(dir, String(f)), "utf8").split("\n").slice(0, -1).filter(Boolean)).clientIds]);
}

/** The lines of Codex's rollout that the run's session holds in its mirror, read from the run's journal. */
async function mirroredLines(store, runId, of = "rollout:") {
  const lines = [];
  for await (const entries of rawConversations(store.readJournal(runId), BACKGROUND_CONTEXT)) {
    for (const { kind, data } of entries) {
      if (kind !== "kernel.start" || data?.name !== "journal") continue;
      for (const [name, stream] of Object.entries(data.input?.streams ?? {})) if (name.startsWith(of)) lines.push(...stream.entries);
    }
  }
  return lines;
}

/** Holds the mirror's timed look at Codex's rollout (every 200 ms) in a drive opened before the answer is called: in a turn
 *  that asks for nothing, nothing else reads the file until a stop does. */
function holdMirrorLook(t) {
  const real = globalThis.setInterval;
  const held = t.mock.method(globalThis, "setInterval", (run, ms, ...args) => real(ms === 200 ? () => {} : run, ms, ...args));
  return () => held.mock.restore();
}

// An Esc early in a run's first turn, after Codex wrote the message to its rollout and before the session's mirror of
// Codex's thread has read a line of it: the halted drive keeps what Codex wrote (its final mirror), so the next message
// resumes the same thread, never a new one with the conversation gone.
test("an attached TUI's Esc early in a run's first turn keeps its thread: the next message continues the same thread", { timeout: 240_000 }, async (t) => {
  const { api, url, token, store, data } = await codexServe(t);
  const lookAgain = holdMirrorLook(t);
  const run = await api("POST", "/agents/coder/runs", { input: { content: "" } });
  const id = run.body.run_id;
  await until(async () => (await store.agentAttaches.of(id)).some((row) => row.cli === "codex"), "the session's front handed over", 60_000);
  const tui = await attachWhenUp(t, url, token, id);
  assert.ok((await tui.ask("initialize", { clientInfo: { name: "codex-tui" } })).result);
  const thread = (await tui.ask("thread/resume", { threadId: "any" })).result?.thread?.id;
  assert.ok(thread);
  const started = await tui.ask("turn/start", { threadId: thread, clientUserMessageId: "tui-1", input: [{ type: "text", text: "idle" }] });
  const turnId = started.result?.turn?.id;
  assert.equal(typeof turnId, "string", JSON.stringify(started));
  await until(() => codexMessages(data).length >= 1, "the message in Codex's rollout", 60_000);
  lookAgain();
  assert.deepEqual({ codex: codexMessages(data).length, mirror: (await mirroredLines(store, id)).length }, { codex: 1, mirror: 0 }, "the state to stop in: Codex wrote the message, the mirror has read no line");
  assert.deepEqual((await tui.ask("turn/interrupt", { threadId: thread, turnId })).result, {});
  await until(() => tui.got.some((m) => m.method === "turn/completed" && m.params?.turn?.status === "interrupted"), "the TUI hears its turn interrupted", 60_000);
  const next = await tui.ask("turn/start", { threadId: thread, clientUserMessageId: "tui-2", input: [{ type: "text", text: "go on after an early Esc" }] });
  assert.equal(typeof next.result?.turn?.id, "string", JSON.stringify(next));
  await until(() => completed(tui) >= 2, "the TUI hears its next turn end", 60_000);
  assert.equal((await tui.ask("thread/resume", { threadId: "any" })).result?.thread?.id, thread, "the same thread, resumed");
  // The mirror's reader above sees lines where there are some: the 0 before the stop was no blind look.
  assert.ok((await mirroredLines(store, id)).length > 0, "the mirror, after the stop");
  const stops = await mirroredLines(store, id, "codex.question");
  assert.equal(stops.length, 1, "the stop is in the run's log, once");
  assert.ok(JSON.stringify(stops[0]).includes(turnId) && JSON.stringify(stops[0]).includes('"stopped":true'), JSON.stringify(stops[0]));
  await tui.close();
});

test("a steer to a run held live between turns is its next turn on the same claim, with Codex steering mid-turn now", { timeout: 240_000 }, async (t) => {
  const server = await codexServe(t);
  const { api, gw, store } = server;
  const { id, tui } = await heldBetweenTurns(t, server);
  const epoch = await store.runs.heldAt(id);
  assert.equal(typeof epoch, "number", "a claim holds the run");
  const sent = await api("POST", `/runs/${id}/messages`, { content: "a steer to the held run", expect_mode: "steer" });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  await until(() => completed(tui) >= 2, "the TUI hears the steer's turn", 60_000);
  assert.equal(await store.runs.heldAt(id), epoch, "the same claim took it");
  assert.equal(gw.seen.length, 2, "its own turn, once");
  assert.match(JSON.stringify(gw.seen[1].body), /a steer to the held run/);
  await tui.close();
});

test("a TUI's steer mid-turn lands in the turn in flight, once, as a steer; a client that attaches again mid-turn with the steer pending sees that turn end with it", { timeout: 240_000 }, async (t) => {
  const dir = await scratch(t);
  const release = join(dir, "release");
  const frames = join(dir, "frames");
  const server = await codexServe(t, {}, { env: { FAKE_CODEX_MODEL: "remote", FAKE_CODEX_RELEASE: release, FAKE_CODEX_FRAMES: frames } });
  const { api, url, token, store } = server;
  const { RUNNER_STALE_MS } = await import("../dist/store/store.js");
  await until(async () => (await store.runners.live(RUNNER_STALE_MS)).length > 0, "a runner says it is there");
  for (const row of await store.runners.live(RUNNER_STALE_MS)) await store.runners.put({ ...row, version: "0.1.0-beta.2000" });
  const run = await api("POST", "/agents/coder/runs", { input: { content: "" } });
  const id = run.body.run_id;
  await until(async () => (await store.agentAttaches.of(id)).some((row) => row.cli === "codex"), "the session's front handed over", 60_000);
  const first = await attachWhenUp(t, url, token, id);
  assert.ok((await first.ask("initialize", { clientInfo: { name: "codex-tui" } })).result);
  assert.ok((await first.ask("thread/resume", { threadId: "any" })).result?.thread?.id);
  // A turn that works until the test lets it go, saying nothing meanwhile.
  const started = await first.ask("turn/start", { threadId: "any", clientUserMessageId: "tui-1", input: [{ type: "text", text: "busy item" }] });
  const turnId = started.result?.turn?.id;
  assert.equal(typeof turnId, "string", JSON.stringify(started));
  const steered = await first.ask("turn/steer", { threadId: "any", expectedTurnId: turnId, clientUserMessageId: "tui-steer-1", input: [{ type: "text", text: "check the totals" }] });
  assert.equal(steered.result?.turnId, turnId, JSON.stringify(steered));
  // The TUI's connection drops and it attaches again, the turn still running, the steer with the session.
  await first.close();
  const again = await attachWhenUp(t, url, token, id);
  assert.ok((await again.ask("initialize", { clientInfo: { name: "codex-tui" } })).result);
  assert.ok((await again.ask("thread/resume", { threadId: "any" })).result?.thread?.id);
  writeFileSync(release, "");
  await until(() => completed(again) >= 1, "the turn in flight ends", 60_000);
  const { rows } = await follow(api, id, ["working", "completed"], { deadlineMs: 60_000, done: (now) => JSON.stringify(now).includes("check the totals") });
  // In the turn in flight: after its prompt, before its answer, once; no turn of its own (one turn, two model requests:
  // its words while busy and its answer).
  const order = rows.filter((row) => row.kind === "user_message" || row.kind === "final_answer").map((row) => row.kind === "final_answer" ? "answer" : row.text);
  assert.deepEqual(order, ["busy item", "check the totals", "answer"], JSON.stringify(rows.map((row) => [row.kind, row.summary])));
  assert.equal(completed(again), 1, "no turn of its own after it");
  assert.equal(server.gw.seen.length, 2, "the steer's turn is the one in flight");
  // Codex is sent the steer under the id the TUI gave it, which is how the TUI knows its queued copy was read.
  const steerFrames = readFileSync(frames, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line).frame).filter((frame) => frame.method === "turn/steer");
  assert.equal(steerFrames.length, 1, "sent Codex once");
  assert.equal(steerFrames[0].params.clientUserMessageId, "tui-steer-1", "under the TUI's own message id");
  await again.close();
});

for (const wake of [false, true]) test(`three reconnects count only a deliberate attach (${wake ? "wake on the second" : "all automatic"})`, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let busy = false;
  const { front } = await echoFront(t, { idleMs: 2_000, alive: () => busy });
  let { ws } = await dialFront(t, front, front.token);
  front.used();
  const due = Date.now() + (wake ? 4_000 : 2_000);
  for (let i = 1; i <= 3; i++) {
    ws.close();
    await once(ws, "close");
    t.mock.timers.tick(1_000);
    ({ ws } = await dialFront(t, front, front.token, wake && i === 2 ? { "agentrun-wake": "1" } : {}));
    assert.equal(front.idle(), Date.now() >= due, `dial ${i}`);
  }
  assert.equal(front.idle(due - 1), false);
  assert.equal(front.idle(due), true);
  busy = true;
  assert.equal(front.held(due + 1_000), true);
  assert.equal(front.idle(due + 1_000), false);
});

test("a background command still running holds the run past the grace, up to its own bound; with none, the grace alone", async (t) => {
  let alive = true;
  const { front } = await echoFront(t, { graceMs: 100, backgroundMs: 600, alive: () => alive });
  const { ws } = await dialFront(t, front, front.token);
  ws.close();
  await once(ws, "close");
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(front.held(), true, "past the grace, a command runs");
  alive = false;
  assert.equal(front.held(), false, "it ended: the grace alone");
  alive = true;
  await new Promise((r) => setTimeout(r, 450));
  assert.equal(front.held(), false, "past the bound, as with none");
  const again = await dialFront(t, front, front.token);
  assert.equal(again.status, 101);
  assert.equal(front.held(), true, "a terminal that attaches again holds it");
});

test("a background command still running keeps the run from pausing: a terminal there, closed, or none yet in the claim that woke it", async (t) => {
  let alive;
  const bounds = { graceMs: 100, idleMs: 200, backgroundMs: 1_000, alive: () => alive };
  const reads = (front, ms, runs) => ((alive = runs), { held: front.held(Date.now() + ms), idle: front.idle(Date.now() + ms) });
  const [on, pause, over] = [{ held: true, idle: false }, { held: false, idle: true }, { held: false, idle: false }];
  const { front } = await echoFront(t, bounds);
  const { ws } = await dialFront(t, front, front.token);
  assert.deepEqual([reads(front, 5_000, true), reads(front, 5_000, false)], [on, pause], "a terminal there");
  ws.close();
  await once(ws, "close");
  await until(() => !front.held(Date.now() + 150), "the client gone", 5_000);
  assert.deepEqual([reads(front, 300, true), reads(front, 300, false), reads(front, 1_500, true)], [on, over, over], "closed: held to its own bound, then over");
  const { front: woken } = await echoFront(t, { ...bounds, woken: true, firstMs: 200 });
  assert.deepEqual([reads(woken, 300, true), reads(woken, 300, false), reads(woken, 1_500, true)], [on, pause, over], "woken by a message");
  const { front: later } = await echoFront(t, bounds);
  assert.deepEqual(reads(later, 150, true), over, "a later claim with nothing promised");
  later.promised();
  assert.deepEqual([reads(later, 300, true), reads(later, 300, false), reads(later, 1_500, true)], [on, over, over], "a later claim that keeps a promise");
});

test("a request the run's cap refused is shown to a Codex terminal as a pause with no figure, in an error and in a resumed thread's turns", async () => {
  const { codexCapWords } = await import("../dist/runner/cap-terminal.js");
  const words = "refused before it was sent: spend_cap_reached (out of budget): Not sent: this run has spent $0.39 of its $0.53 cap. Raise the cap to at least $0.90";
  const live = { method: "error", params: { error: { message: words, codexErrorInfo: null, additionalDetails: words }, willRetry: false } };
  assert.deepEqual(codexCapWords(live).params.error, { message: "Paused at the run's cap.", codexErrorInfo: null, additionalDetails: null });
  const resumed = { id: 1, result: { thread: { turns: [{ id: "t", error: { message: words } }, { id: "u", error: { message: "something else" } }] } } };
  assert.deepEqual(codexCapWords(resumed).result.thread.turns.map((turn) => turn.error.message), ["Paused at the run's cap.", "something else"]);
  assert.match(live.params.error.message, /\$0\.39/, "the input is not changed");
  // A tool that read another run gives that run's error as its result: its words stay.
  const read = { type: "mcpToolCall", result: { structuredContent: { error: { message: words } } } };
  assert.deepEqual(codexCapWords({ method: "item/completed", params: { item: read } }).params.item, read);
  assert.deepEqual(codexCapWords({ id: 1, result: { thread: { turns: [{ items: [read], error: { message: words } }] } } }).result.thread.turns, [{ items: [read], error: { message: "Paused at the run's cap." } }]);
});

test("a request refused because the run parked is shown to a Codex terminal as a pause that names no reason, in an error and in a resumed thread's turns", async () => {
  const { codexCapWords } = await import("../dist/runner/cap-terminal.js");
  const words = "refused before it was sent: the run parked before the request could be sent";
  const said = "The run paused before this request was sent.";
  const live = { method: "error", params: { error: { message: words, codexErrorInfo: null, additionalDetails: words }, willRetry: false } };
  assert.deepEqual(codexCapWords(live).params.error, { message: said, codexErrorInfo: null, additionalDetails: null });
  const resumed = { id: 1, result: { thread: { turns: [{ id: "t", error: { message: words } }, { id: "u", error: { message: "something else" } }] } } };
  assert.deepEqual(codexCapWords(resumed).result.thread.turns.map((turn) => turn.error.message), [said, "something else"]);
  // A tool's own error holding the same words stays.
  const read = { type: "mcpToolCall", error: { message: words }, result: { structuredContent: { error: { message: words } } } };
  assert.deepEqual(codexCapWords({ method: "item/completed", params: { item: read } }).params.item, read);
  assert.deepEqual(codexCapWords({ id: 1, result: { thread: { turns: [{ items: [read], error: { message: words } }] } } }).result.thread.turns, [{ items: [read], error: { message: said } }]);
});

// A held run with nothing to do pauses (idle-pause.ts): its claim is released, so it holds no slot, and a message wakes
// it. IDLE: the bound these rows shorten it to. IDLE_AGAINST: the longer one of the rows that act just before the bound,
// where a busy computer needs the room.
const IDLE = 2_000;
const IDLE_AGAINST = 3_000;

/** A TUI attached to a new run of `coder` that has had its first turn: the run, and how its socket closed. */
async function talked(t, server, words = "first words", id) {
  id ??= (await server.api("POST", "/agents/coder/runs", { input: { content: "" } })).body.run_id;
  await until(async () => (await server.store.agentAttaches.of(id)).length > 0, "the session's front handed over", 60_000);
  const tui = await dial(t, server, id);
  assert.ok(tui, "the TUI attached");
  await tui.turn(words);
  return { id, tui };
}

/** A TUI's socket on run `id` (`headers` beside the bearer), or undefined where the route refuses it. */
async function dial(t, { url, token }, id, headers = {}) {
  const ws = new WebSocket(`${url.replace(/^http/, "ws")}/v2/runs/${id}/attach/codex`, { headers: { authorization: `Bearer ${token}`, ...headers }, handshakeTimeout: 60_000 });
  t.after(() => ws.terminate());
  const closed = new Promise((resolve) => ws.once("close", (code, reason) => resolve([code, String(reason)])));
  const got = [];
  const waiting = new Map();
  ws.on("message", (data) => {
    const message = JSON.parse(String(data));
    got.push(message);
    if (message.id !== undefined && message.method === undefined) waiting.get(message.id)?.(message);
  });
  if (!(await new Promise((resolve) => (ws.once("open", () => resolve(true)), ws.once("error", () => resolve(false)), ws.once("unexpected-response", () => resolve(false)))))) return undefined;
  let next = 0;
  const ask = (method, params = {}) => new Promise((resolve) => {
    const n = ++next;
    waiting.set(n, resolve);
    void closed.then(resolve); // a session that ends first answers nothing
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  await ask("initialize", { clientInfo: { name: "codex-tui" } });
  const resumed = await ask("thread/resume", { threadId: "any" });
  return {
    got, ask, closed, resumed,
    close: async () => (ws.close(), await closed),
    turn: async (text) => {
      const before = got.filter((m) => m.method === "turn/completed").length;
      await ask("turn/start", { threadId: "any", clientUserMessageId: `tui-${text}`, input: [{ type: "text", text }] });
      await until(() => got.filter((m) => m.method === "turn/completed").length > before, `the turn for ${text}`, 60_000);
    },
  };
}

/** The reads a host makes of a paused run, over and over: each says it is paused (the light list from the moment it
 *  parks, before any list has built its listing again), and none of them wakes it. */
async function readPaused({ api, store }, id) {
  const { epoch } = await store.runs.get(id);
  for (let i = 0; i < 3; i++) {
    const light = (await api("GET", "/runs?status=working&view=light")).body.working.find((one) => one.run_id === id);
    assert.deepEqual([light?.status, light?.state, light?.held, light?.idle_paused], ["working", "idle", false, true], `the light list: ${JSON.stringify(light)}`);
    const run = (await api("GET", `/runs/${id}`)).body;
    assert.deepEqual([run.status, run.idle_paused, run.claim], ["working", true, null]);
    assert.equal((await api("GET", `/runs/${id}/timeline`)).status, 200);
    assert.equal((await api("GET", "/runs")).body.runs.find((one) => one.run_id === id).idle_paused, true, "the list");
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  const after = await store.runs.get(id);
  assert.deepEqual([after.state, after.epoch], ["parked", epoch], "a plain read woke it");
}

const read = async (api, id) => (await api("GET", `/runs/${id}`)).body;
const isPaused = async ({ api, store }, id) => {
  const row = await store.runs.get(id);
  return row.state === "parked" && /^Paused after/.test(row.summary ?? "") && (await read(api, id)).claim === null;
};
const pausedSoon = (server, id) => until(() => isPaused(server, id), "the run paused and released", 60_000);
/** The model requests whose newest user message holds `words`: how often the run was given them. */
const askedWith = (gw, words) => gw.seen.filter(({ body }) => JSON.stringify(body.input?.findLast((item) => item.role === "user") ?? "").includes(words)).length;

for (const [where, more] of [["in the runner", {}], ["in a run's own process", { childRuns: {} }]]) {
  test(`${where}: an idle run with its TUI open pauses, a queued run that said why takes its slot, and a message wakes it once with the same thread`, { timeout: 300_000 }, async (t) => {
    const server = await codexServe(t, { ...more, maxRuns: 1 }, { attachIdleMs: IDLE });
    const { api, gw, store } = server;
    const { id, tui } = await talked(t, server);
    const second = (await api("POST", "/agents/coder/runs", { input: { content: "second task" } })).body.run_id;
    const queued = await read(api, second);
    assert.equal(queued.waiting?.for, "runner", JSON.stringify(queued));
    assert.match(queued.waiting.message, /^Waiting for a free runner\./);
    assert.deepEqual(await tui.closed, [1000, "the run is paused"]);
    await follow(api, second, ["completed"], { deadlineMs: 90_000 });
    assert.equal((await read(api, second)).waiting, undefined);
    await pausedSoon(server, id);
    const paused = await read(api, id);
    assert.deepEqual([paused.status, paused.state, paused.ended_at, paused.idle_paused, paused.claim], ["working", "idle", null, true, null], JSON.stringify(paused));
    assert.ok(paused.result?.final_answer, `its last turn's answer is still served: ${JSON.stringify(paused.result)}`);
    await readPaused(server, id);
    // Nothing wakes it by itself: not a status read, not an attach that does not ask.
    const { epoch } = await store.runs.get(id);
    assert.equal(await dial(t, server, id), undefined, "an attach that does not ask is refused");
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    await read(api, id);
    assert.deepEqual([(await store.runs.get(id)).state, (await store.runs.get(id)).epoch], ["parked", epoch]);
    assert.equal((await api("POST", `/runs/${id}/messages`, { content: "wake words", expect_mode: "steer" })).status, 202);
    await until(() => askedWith(gw, "wake words") === 1, "the message's turn on the model", 60_000);
    assert.equal((await read(api, id)).idle_paused, undefined, "gone once woken");
    // Asking for a wake: on a slow machine the woken run may have paused again by now.
    let again;
    await until(async () => (again = await dial(t, server, id, { "agentrun-wake": "1" })) !== undefined, "attached again", 60_000);
    await again.turn("after the wake");
    // The thread as a TUI that attaches now reads it: the one conversation.
    const thread = JSON.stringify((await dial(t, server, id)).resumed.result);
    for (const words of ["first words", "wake words", "after the wake"]) assert.ok(thread.includes(words), `${words} in the thread`);
    assert.equal(askedWith(gw, "wake words"), 1, "the message ran once");
    await again.closed;
    await pausedSoon(server, id);
  });
}

/** A trigger's message, as trigger-targets.ts has it written: it answers no person. */
const triggerSays = (store, id, words) => store.command(id, { kind: "steer", body: { text: words, message_id: randomUUID(), answers: false, origin: { kind: "trigger", trigger_id: "trigger-1", source: "webhook", owner: false } } });

for (const who of ["a person", "a person with a key", "a trigger"]) test(`a message from ${who} sent as the run parks is run once, and an attach that asks as it parks gets a live session`, { timeout: 300_000 }, async (t) => {
  const server = await codexServe(t, {}, { attachIdleMs: IDLE_AGAINST });
  const { api, gw, store } = server;
  let { id, tui } = await talked(t, server);
  // Just before the bound, at it, and as the client hears of the pause: before, during and after the park.
  for (const [n, delay] of [IDLE_AGAINST - 150, IDLE_AGAINST, undefined].entries()) {
    if (delay === undefined) await tui.closed;
    else await new Promise((resolve) => setTimeout(resolve, delay));
    const words = `raced message ${n}`;
    if (who === "a trigger") await triggerSays(store, id, words);
    else {
      const sent = await api("POST", `/runs/${id}/messages`, { content: words, expect_mode: "steer" }, who === "a person with a key" ? { "idempotency-key": `raced-${n}` } : {});
      assert.equal(sent.status, 202, JSON.stringify(sent.body));
    }
    await until(() => askedWith(gw, words) === 1, `${words} on the model`, 60_000);
    await until(async () => (await read(api, id)).state === "idle", "its turn over", 60_000);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    assert.equal(askedWith(gw, words), 1, `${words} ran once`);
    ({ tui } = await talked(t, server, `between ${n}`, id));
  }
  assert.deepEqual(await tui.closed, [1000, "the run is paused"]);
  const asked = await dial(t, server, id, { "agentrun-wake": "1" });
  assert.ok(asked, "the asking attach got a session");
  await asked.turn("typed after the wake");
});

test("a keyed steer wakes a run paused idle once: its key answers the same again and a resolve reads it, and a follow-up after a turn is refused as for any run still going", { timeout: 300_000 }, async (t) => {
  const server = await codexServe(t, {}, { attachIdleMs: IDLE });
  const { api, gw, store } = server;
  const { id, tui } = await talked(t, server);
  assert.deepEqual(await tui.closed, [1000, "the run is paused"]);
  await pausedSoon(server, id);
  const post = (body, key) => api("POST", `/runs/${id}/messages`, body, { "idempotency-key": key });
  const steers = async () => (await store.commands(id, 0)).filter((command) => command.kind === "steer").length;
  const before = await steers();
  const after = await post({ content: "after a turn", expect_mode: "follow_up", follow_up_after: "1.1" }, "after-turn");
  assert.deepEqual([after.status, after.body.error?.details?.reason], [412, "mode_not_expected"], JSON.stringify(after.body));
  assert.deepEqual([await steers(), (await store.runs.get(id)).state], [before, "parked"], "nothing written");
  const send = (more = {}) => post({ content: "keyed words", expect_mode: "steer", ...more }, "keyed-once");
  const first = await send();
  assert.equal(first.status, 202, JSON.stringify(first.body));
  await until(() => askedWith(gw, "keyed words") === 1, "the message's turn on the model", 60_000);
  await pausedSoon(server, id);
  const { epoch } = await store.runs.get(id);
  for (const again of [await send(), await send({ resolve_only: true })]) {
    assert.deepEqual([again.status, again.body, again.headers.get("idempotent-replayed")], [202, first.body, "true"]);
  }
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  assert.deepEqual([await steers(), askedWith(gw, "keyed words"), (await store.runs.get(id)).epoch], [before + 1, 1, epoch], "nothing run twice");
  // Keyed with no mode named: written, and wakes it, as before.
  assert.equal((await post({ content: "no mode named" }, "no-mode")).status, 202);
  await until(() => askedWith(gw, "no mode named") === 1, "its turn on the model", 60_000);
});

/** A new run of `coder` with a TUI attached and no turn yet. */
async function opened(t, server, extra = {}, agentId = "coder") {
  const id = (await server.api("POST", `/agents/${agentId}/runs`, { input: { content: "" }, ...extra })).body.run_id;
  await until(async () => (await server.store.agentAttaches.of(id)).length > 0, "the session's front handed over", 60_000);
  const tui = await dial(t, server, id);
  assert.ok(tui, "the TUI attached");
  return { id, tui };
}

/** Until `tui` has heard the words of the turn in flight, and the session's copy of Codex's thread (every 2 s) has
 *  them. */
const answered = async (tui) => {
  await until(() => tui.got.some((m) => m.method === "item/completed" && m.params?.item?.type === "agentMessage"), "the turn's words", 60_000);
  await new Promise((resolve) => setTimeout(resolve, 2_500));
};

/** A run whose first turn its TUI's Esc stopped, then paused. */
async function pausedAfterEsc(t, server, extra, agentId, before) {
  const { id, tui } = await opened(t, server, extra, agentId);
  const turnId = (await tui.ask("turn/start", { threadId: "any", clientUserMessageId: "tui-1", input: [{ type: "text", text: "idle" }] })).result.turn.id;
  await until(() => server.gw.seen.length >= 1, "the turn's model request", 60_000);
  await before?.(tui, id);
  await tui.ask("turn/interrupt", { threadId: "any", turnId });
  await pausedSoon(server, id);
  return id;
}

/** Until the claim that woke `id` (after `epoch`) is over, the run paused again, and nothing has woken it since: a turn
 *  sent twice goes out on a later claim. */
const pausedAgain = async (server, id, epoch) => {
  await until(async () => (await server.store.runs.get(id)).epoch > epoch, "claimed again", 60_000);
  await pausedSoon(server, id);
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  await pausedSoon(server, id);
};

test("the first message to a run that paused before its first turn runs once", { timeout: 300_000 }, async (t) => {
  const server = await codexServe(t, {}, { attachIdleMs: IDLE });
  const { id } = await opened(t, server);
  await pausedSoon(server, id);
  const { epoch } = await server.store.runs.get(id);
  assert.equal((await server.api("POST", `/runs/${id}/messages`, { content: "very first" })).status, 202);
  await pausedAgain(server, id, epoch);
  assert.deepEqual([askedWith(server.gw, "very first"), server.gw.seen.length], [1, 1]);
});

test("a codex run with a background command running does not pause until it ends and the model is told", { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
  const start = (body) => JSON.stringify(body.input ?? "").includes("start the watcher") && !JSON.stringify(body.input).includes("function_call_output");
  const data = join(await scratch(t), "agents");
  const server = await codexServe(t, { data, computerForClaim: async (launch) => streamingSandbox(runFolder(data, launch.agentId, launch.runId)) }, { attachIdleMs: IDLE }, (body) => (start(body) ? { name: "bash_background", arguments: JSON.stringify({ command: "sleep 8" }) } : "Codex answered."), { FAKE_CODEX_MODEL: "responses" });
  await server.store.agents.create({ id: "watcher", name: "watcher" }, { id: "rev-watcher", kind: "agentic", body: { instructions: "Answer.", harness: "codex", tools: ["bash", "bash_background"] } });
  const id = "run-watcher";
  await server.store.runs.create({ id, agentId: "watcher", revisionId: "rev-watcher" }, { body: launchBody({ input: { content: "" }, title: "t", place: { mode: "runner" }, harness: "codex", model: { provider: "openai", modelId: "gpt-test" }, caller: "token:default" }) });
  await talked(t, server, "start the watcher", id);
  await new Promise((resolve) => setTimeout(resolve, IDLE * 2));
  assert.equal((await server.store.runs.get(id)).state, "running", "held while the command runs");
  assert.equal(askedWith(server.gw, "Background process 1 ended"), 0);
  await pausedSoon(server, id);
  assert.equal(askedWith(server.gw, "Background process 1 ended"), 1, "told before the pause");
});

const takeoverGrace = 10_000;

async function heldMessageRun(t, grace = takeoverGrace) {
  const answer = Promise.withResolvers();
  const server = await codexServe(t, {}, { attachGraceMs: grace }, async () => { await answer.promise; return server.gw.seen.length === 1 ? "First answer." : "Welcome back."; });
  const { api, gw } = server;
  const id = (await api("POST", "/agents/coder/runs", { input: { content: "first words" } })).body.run_id;
  await until(() => gw.seen.length === 1, "the first turn in flight", 60_000);
  const tui = await dial(t, server, id);
  answer.resolve();
  assert.ok(tui);
  await until(async () => (await read(api, id)).state === "idle", "held after the first answer", 60_000);
  return { server, id, tui };
}

for (const returns of [true, false]) test(`a held message run taken over ${returns ? "answers a returning client" : "completes only after the reconnect grace"}`, { timeout: 180_000 }, async (t) => {
  // The row that waits the grace out takes a shorter one: a claim that gave none would end the run at once.
  const grace = returns ? takeoverGrace : 6_000;
  const { server, id } = await heldMessageRun(t, grace);
  const { api, store } = server;
  const [{ at }] = await store.agentAttaches.of(id);
  const db = await raw(join(server.data, "store.sqlite"));
  await db.exec(`UPDATE runs SET runner = NULL, claimed_until = 0, epoch = epoch + 1 WHERE id = '${id}'`);
  await db.close();
  await until(async () => (await store.agentAttaches.of(id)).some((row) => row.at > at)
    || (await store.runs.get(id)).state === "ended", "the next claim opens its front or ends", 60_000);
  await new Promise((resolve) => setTimeout(resolve, returns ? 2_000 : grace - 1_000));
  assert.equal((await read(api, id)).status, "working");
  if (returns) {
    const client = await dial(t, server, id);
    assert.ok(client);
    await client.turn("back again");
    assert.equal(askedWith(server.gw, "back again"), 1);
    assert.match(JSON.stringify(client.got), /Welcome back/);
  } else {
    await follow(api, id, ["completed"], { deadlineMs: 10_000 });
  }
});

test("a replacement claim keeps the held run's original idle deadline", { timeout: 90_000 }, async (t) => {
  const bound = 6_000;
  const server = await codexServe(t, {}, { attachIdleMs: bound, attachGraceMs: takeoverGrace });
  const { id } = await talked(t, server);
  await until(async () => (await read(server.api, id)).state === "idle", "held after the turn", 60_000);
  const start = Date.now();
  await new Promise((resolve) => setTimeout(resolve, bound * 0.7));
  const db = await raw(join(server.data, "store.sqlite"));
  await db.exec(`UPDATE runs SET runner = NULL, claimed_until = 0, epoch = epoch + 1 WHERE id = '${id}'`);
  await db.close();
  await pausedSoon(server, id);
  assert.ok((await server.store.runs.get(id)).epoch > 2);
  const elapsed = Date.now() - start;
  assert.ok(elapsed >= bound - 500 && elapsed < bound * 1.5, `paused after ${elapsed} ms`);
});

test("a second replacement claim keeps the first deadline too", { timeout: 90_000 }, async (t) => {
  const bound = 8_000;
  const server = await codexServe(t, {}, { attachIdleMs: bound, attachGraceMs: bound * 2 });
  const { id } = await talked(t, server);
  await until(async () => (await read(server.api, id)).state === "idle", "held after the turn", 60_000);
  const start = Date.now();
  const db = await raw(join(server.data, "store.sqlite"));
  for (const share of [0.3, 0.7]) {
    await new Promise((resolve) => setTimeout(resolve, start + bound * share - Date.now()));
    const { epoch } = await server.store.runs.get(id);
    await db.exec(`UPDATE runs SET runner = NULL, claimed_until = 0, epoch = epoch + 1 WHERE id = '${id}'`);
    await until(async () => (await server.store.runs.get(id)).epoch > epoch + 1, "claimed again", 20_000);
  }
  await db.close();
  await pausedSoon(server, id);
  const elapsed = Date.now() - start;
  assert.ok(elapsed >= bound - 500 && elapsed < bound * 1.35, `paused after ${elapsed} ms`);
});

test("a turn after the hold, its runner lost at its end, gets the whole idle bound", { timeout: 90_000 }, async (t) => {
  const bound = 5_000;
  const server = await codexServe(t, {}, { attachIdleMs: bound, attachGraceMs: bound * 2 });
  const { id, tui } = await talked(t, server);
  await until(async () => (await read(server.api, id)).state === "idle", "held after the turn", 60_000);
  await new Promise((resolve) => setTimeout(resolve, bound * 0.6));
  const { epoch } = await server.store.runs.get(id);
  const db = await raw(join(server.data, "store.sqlite"));
  await db.exec(`CREATE TRIGGER lose_claim AFTER INSERT ON pi_entries WHEN json_extract(NEW.record, '$.kind') = 'agentrun.turn.end'
    BEGIN UPDATE runs SET runner = NULL, claimed_until = 0, epoch = epoch + 1 WHERE id = NEW.run_id AND epoch = ${epoch}; END`);
  await db.close();
  void tui.turn("second words").catch(() => undefined);
  await until(async () => (await server.store.runs.get(id)).epoch > epoch, "the claim lost at the second turn's end", 60_000);
  const from = Date.now();
  await pausedSoon(server, id);
  assert.equal(askedWith(server.gw, "second words"), 1);
  const elapsed = Date.now() - from;
  assert.ok(elapsed >= bound - 500, `paused ${elapsed} ms after the second turn`);
});

test("a never attached message run taken over after its turn completes without grace", { timeout: 90_000 }, async (t) => {
  const { api, store, data, gw } = await codexServe(t, {}, { attachGraceMs: 60_000 });
  // Lose the first claim at the turn end, before it can also commit the run end.
  const db = await raw(join(data, "store.sqlite"));
  await db.exec(`CREATE TRIGGER lose_claim AFTER INSERT ON pi_entries WHEN json_extract(NEW.record, '$.kind') = 'agentrun.turn.end'
    BEGIN UPDATE runs SET runner = NULL, claimed_until = 0, epoch = epoch + 1 WHERE id = NEW.run_id AND epoch = 1; END`);
  await db.close();
  const id = (await api("POST", "/agents/coder/runs", { input: { content: "first words" } })).body.run_id;
  await follow(api, id, ["completed"], { deadlineMs: 40_000 });
  assert.ok((await store.runs.get(id)).epoch > 1);
  assert.equal(gw.seen.length, 1);
});

test("a held message run reopened through the API after its end completes without grace", { timeout: 120_000 }, async (t) => {
  const { server: { api, gw }, id, tui } = await heldMessageRun(t, 8_000);
  await tui.close();
  await follow(api, id, ["completed"], { deadlineMs: 30_000 });
  assert.equal((await api("POST", `/runs/${id}/messages`, { content: "after the end" })).status, 202);
  // Under the grace by the 2 s a follow's last read may run past its limit: a grace given to the reopened run fails it.
  await follow(api, id, ["completed"], { deadlineMs: 6_000 });
  assert.equal(askedWith(gw, "after the end"), 1);
});

// A woken claim can be handed back (a lost lease, a deploy) after it wrote the pause's words off the row.
test("a woken run whose claim is lost mid-turn pauses again on the next claim, never ends for want of a client", { timeout: 300_000 }, async (t) => {
  let asked = 0, release;
  const held = new Promise((resolve) => (release = resolve));
  const server = await codexServe(t, {}, { attachIdleMs: IDLE }, async () => { if (asked++ === 0) await held; return "Codex answered."; });
  const { id } = await opened(t, server);
  await pausedSoon(server, id);
  assert.equal((await server.api("POST", `/runs/${id}/messages`, { content: "very first" })).status, 202);
  await until(() => server.gw.seen.length === 1, "the woken turn's request", 60_000);
  const db = await raw(join(server.data, "store.sqlite"));
  await db.exec(`UPDATE runs SET runner = NULL, claimed_until = 0, epoch = epoch + 1 WHERE id = '${id}'`);
  await db.close();
  const { epoch } = await server.store.runs.get(id);
  release();
  await until(async () => (await server.store.runs.get(id)).epoch > epoch, "claimed again", 60_000);
  await pausedSoon(server, id);
  assert.equal((await read(server.api, id)).status, "working");
});

// The pause a hand-back reads from the journal is one since the run's last end: a reopened run is no paused one.
for (const how of ["a stop", "a client that left"]) test(`a run that paused and then ended by ${how} completes each message sent to it after, with no client`, { timeout: 170_000 }, async (t) => {
  const server = await codexServe(t, {}, { attachIdleMs: IDLE, attachGraceMs: 1_000, attachFirstMs: 4_000 });
  const { id } = await talked(t, server);
  await pausedSoon(server, id);
  if (how === "a stop") {
    assert.equal((await server.api("POST", `/runs/${id}/stop`, {})).status, 200);
    await until(async () => (await server.store.runs.get(id)).state === "stopped", "stopped", 20_000);
  } else {
    const tui = await dial(t, server, id, { "agentrun-wake": "1" });
    await tui.turn("woken words");
    await tui.close();
    await follow(server.api, id, ["completed"], { deadlineMs: 40_000 });
  }
  for (const words of ["after the end", "after the next end"]) {
    const sent = await server.api("POST", `/runs/${id}/messages`, { content: words });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    await until(() => askedWith(server.gw, words) === 1, `${words} on the model`, 20_000);
    await follow(server.api, id, ["completed"], { deadlineMs: 20_000 });
    assert.equal((await read(server.api, id)).idle_paused, undefined, words);
  }
});

test("a message after an Esc and a pause runs once, and the stopped turn never comes back", { timeout: 300_000 }, async (t) => {
  const server = await codexServe(t, {}, { attachIdleMs: IDLE });
  const id = await pausedAfterEsc(t, server, undefined, undefined, answered);
  const [{ epoch }, requests] = [await server.store.runs.get(id), server.gw.seen.length];
  assert.equal((await server.api("POST", `/runs/${id}/messages`, { content: "after esc" })).status, 202);
  await pausedAgain(server, id, epoch);
  assert.deepEqual([askedWith(server.gw, "after esc"), server.gw.seen.length - requests], [1, 1]);
});

// The woken claim reads the stopped turn again, with no message of its own. It is never asked for more: neither for an
// answer it gave none of, nor for one that misses the agent's output schema.
for (const said of [false, true]) {
  const contract = said ? { output_schema: { type: "object", required: ["done"], properties: { done: { type: "boolean" } } } } : {};
  test(`a raise of a run paused after an Esc ${said ? "that came after an answer that misses the output schema" : "that came before the model said anything"} sends the model nothing`, { timeout: 300_000 }, async (t) => {
    let asked = 0; // unsaid: the first answer is late, so the Esc stops a turn that has said nothing
    const server = await codexServe(t, {}, { attachIdleMs: IDLE }, () => (!said && asked++ === 0 ? new Promise((resolve) => setTimeout(resolve, 5_000, "Late.")) : "Codex answered."));
    assert.equal((await server.api("POST", "/agents", agent("asked", { harness: "codex", ...contract }))).status, 201);
    const id = await pausedAfterEsc(t, server, { max_cost_usd: 2 }, "asked", said ? answered : undefined);
    const [{ epoch }, requests] = [await server.store.runs.get(id), server.gw.seen.length];
    assert.equal((await server.api("PATCH", `/runs/${id}`, { max_cost_usd: 5 })).status, 200);
    await pausedAgain(server, id, epoch);
    assert.equal(server.gw.seen.length, requests);
  });
}

test("a run parked at its cap is not woken by an attach that asks to, and its stop waits for a full runner's slot", { timeout: 300_000 }, async (t) => {
  let tokens = 1_199_500;
  const server = await codexServe(t, { maxRuns: 1 }, { attachIdleMs: 5_000 }, undefined, {}, () => tokens);
  const { api, store } = server;
  const made = await api("POST", "/agents/coder/runs", { input: { content: "" }, max_cost_usd: 1.2, raises: "never" });
  const { id } = await talked(t, server, "first words", made.body.run_id);
  tokens = 1000;
  await pausedSoon(server, id);
  assert.equal((await api("POST", `/runs/${id}/messages`, { content: "no room words" })).status, 202);
  await until(async () => (await read(api, id)).pending?.kind === "budget" && (await store.runs.get(id)).state === "parked" && (await read(api, id)).claim === null, "parked for a raise", 40_000);
  const { epoch } = await store.runs.get(id);
  const still = async () => assert.deepEqual([(await store.runs.get(id)).state, (await store.runs.get(id)).epoch], ["parked", epoch]);
  assert.equal(await dial(t, server, id, { "agentrun-wake": "1" }), undefined);
  await still();
  const other = await talked(t, server, "other words");
  assert.ok([200, 202].includes((await api("POST", `/runs/${id}/stop`, {})).status));
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  await still();
  assert.equal((await store.runs.get(other.id)).state, "running", "the other run holds the only slot");
});

test("a trigger's message wakes a paused run and runs once", { timeout: 300_000 }, async (t) => {
  const server = await codexServe(t, {}, { attachIdleMs: IDLE });
  const { api, gw, store } = server;
  const { id } = await talked(t, server);
  await pausedSoon(server, id);
  await triggerSays(store, id, "trigger words");
  await until(() => askedWith(gw, "trigger words") === 1, "the trigger's message on the model", 90_000);
  assert.equal((await read(api, id)).idle_paused, undefined, "gone once woken");
  await pausedSoon(server, id);
  assert.equal(askedWith(gw, "trigger words"), 1, "it ran once");
});

test("a client attaching is a use of the run: the idle bound counts from it", { timeout: 300_000 }, async (t) => {
  const server = await codexServe(t, {}, { attachIdleMs: IDLE_AGAINST });
  const { id, tui } = await talked(t, server);
  await new Promise((resolve) => setTimeout(resolve, IDLE_AGAINST * 0.7));
  const from = Date.now();
  assert.ok(await dial(t, server, id, { "agentrun-wake": "1" }), "a second client");
  await tui.closed;
  assert.ok(Date.now() - from >= IDLE_AGAINST, `paused ${Date.now() - from} ms after the client attached`);
});

test("a stop of a paused run ends it at once, with every slot taken", { timeout: 300_000 }, async (t) => {
  const server = await codexServe(t, { maxRuns: 1 }, { attachIdleMs: 5_000 });
  const { api, store } = server;
  const { id } = await talked(t, server);
  await pausedSoon(server, id);
  const other = await talked(t, server, "other words");
  assert.ok([200, 202].includes((await api("POST", `/runs/${id}/stop`, {})).status));
  await until(async () => ["stopped", "ended"].includes((await store.runs.get(id)).state), "the paused run ended", 5_000);
  const stopped = await read(api, id);
  assert.deepEqual([stopped.status, stopped.pending, stopped.idle_paused], ["input_required", { kind: "stopped" }, undefined], "a stopped run does not read as a paused one");
  assert.equal((await store.runs.get(other.id)).state, "running", "the other run still holds the only slot");
});

test("a steer to a run that ended while it was paused is refused", { timeout: 300_000 }, async (t) => {
  const server = await codexServe(t, {}, { attachIdleMs: IDLE });
  const { api, gw } = server;
  const { id } = await talked(t, server);
  await pausedSoon(server, id);
  assert.equal((await api("POST", `/runs/${id}/cancel`)).status, 202);
  await until(async () => (await read(api, id)).status === "cancelled", "cancelled", 30_000);
  const requests = gw.seen.length;
  const late = await api("POST", `/runs/${id}/messages`, { content: "too late", expect_mode: "steer" });
  assert.equal(late.status >= 400, true, JSON.stringify(late.body));
  assert.equal(gw.seen.length, requests);
});

test("a run that checks out its pull request does not pause", { timeout: 180_000 }, async (t) => {
  const server = await codexServe(t, {}, { attachIdleMs: IDLE });
  assert.equal((await server.api("POST", "/agents", agent("puller", { harness: "codex", checkout: "pull_request" }))).status, 201);
  const { id } = await talked(t, server, "first words", (await server.api("POST", "/agents/puller/runs", { input: { content: "" } })).body.run_id);
  await new Promise((resolve) => setTimeout(resolve, IDLE * 2));
  assert.equal((await server.store.runs.get(id)).state, "running");
});

// After a pause the next request is priced with no warm cache, and may not fit under the cap. The woken run parks for a
// raise, as at any refused model request: the message is kept and nothing of it is sent. A host that never raises ends
// the run from there.
test("a message that wakes a run with no room left for its model step parks it for a raise with the message kept, and a raise goes on", { timeout: 180_000 }, async (t) => {
  let tokens = 1_199_500; // the first turn takes all but $0.0003 of the $1.20, at $1 a million
  const server = await codexServe(t, {}, { attachIdleMs: IDLE }, undefined, {}, () => tokens);
  const { api, gw, store } = server;
  const made = await api("POST", "/agents/coder/runs", { input: { content: "" }, max_cost_usd: 1.2, raises: "never" });
  assert.equal(made.status, 202, JSON.stringify(made.body));
  const { id } = await talked(t, server, "first words", made.body.run_id);
  tokens = 1000;
  await pausedSoon(server, id);
  assert.equal((await api("POST", `/runs/${id}/messages`, { content: "no room words" })).status, 202);
  await until(async () => (await read(api, id)).pending?.kind === "budget", "parked for a raise", 40_000).catch(async (error) => {
    const now = await read(api, id);
    assert.fail(`${error.message}: ${JSON.stringify({ row: await store.runs.get(id), status: now.status, state: now.state, pending: now.pending, error: now.error, cost: now.cost?.usd, asked: askedWith(gw, "no room words"), rows: (await api("GET", `/runs/${id}/timeline`)).body.rows.slice(-5).map((row) => [row.kind, row.summary ?? row.text]) })}`);
  });
  const parked = await read(api, id);
  assert.deepEqual([parked.status, parked.ended_at, askedWith(gw, "no room words")], ["input_required", null, 0], JSON.stringify(parked));
  assert.equal((await store.runs.get(id)).state, "parked");
  // Not stopped, it is paused at its cap still: a message is refused and only a raise goes on.
  const second = await api("POST", `/runs/${id}/messages`, { content: "while it waits" });
  assert.deepEqual([second.status, second.body.error?.code, gw.seen.length], [409, "budget_reached", 1], JSON.stringify(second.body));
  assert.match(JSON.stringify((await api("GET", `/runs/${id}/timeline`)).body.rows), /no room words/);
  assert.equal((await api("PATCH", `/runs/${id}`, { max_cost_usd: 5 })).status, 200);
  // Raised, the run goes on with the conversation the message is in.
  await until(() => gw.seen.length === 2, "the turn once raised", 60_000);
  assert.match(JSON.stringify(gw.seen.at(-1).body.input), /continue the task/);
  let tui;
  await until(async () => (tui = await dial(t, server, id)) !== undefined, "attached again", 40_000);
  assert.match(JSON.stringify(tui.resumed.result), /no room words/);
});

// A host that cannot raise a parked run as it is (ending its turn revoked the run's key) stops it, sends a message with a
// new model_key, and raises. The raise may come at once, or only after the run has parked again.
for (const late of [false, true]) {
  test(`a run parked for a raise and stopped takes a message with a new model_key, ${late ? "parks again with nothing spent until the raise" : "then a raise"}, and the kept message reaches the model once`, { timeout: 240_000 }, async (t) => {
    let tokens = 1_199_500;
    const server = await codexServe(t, {}, { attachIdleMs: IDLE }, undefined, { FAKE_CODEX_MODEL: "responses" }, () => tokens);
    const { api, gw, store } = server;
    const [first, second] = [`not-a-secret-${"first"}`, `not-a-secret-${"second"}`];
    const made = await api("POST", "/agents/coder/runs", { input: { content: "" }, max_cost_usd: 1.2, raises: "never", model_key: first });
    assert.equal(made.status, 202, JSON.stringify(made.body));
    const { id } = await talked(t, server, "first words", made.body.run_id);
    tokens = 1000;
    await pausedSoon(server, id);
    const parked = () => until(async () => (await read(api, id)).pending?.kind === "budget" && (await store.runs.get(id)).state === "parked", "parked for a raise", 40_000);
    assert.equal((await api("POST", `/runs/${id}/messages`, { content: "no room words" })).status, 202);
    await parked();
    const spent = (await read(api, id)).cost.usd;
    assert.equal((await api("POST", `/runs/${id}/stop`)).status, 200);
    await until(async () => (await store.runs.get(id)).state === "stopped", "the stop taken", 60_000);
    const refused = await api("PATCH", `/runs/${id}`, { max_cost_usd: 5 });
    assert.deepEqual([refused.status, refused.body.error?.code, gw.seen.length], [409, "not_continuable", 1], "a raise before the message is refused as before");
    const sent = await api("POST", `/runs/${id}/messages`, { content: "The cap was raised. Continue with the last message.", model_key: second });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    if (late) {
      await parked();
      await new Promise((resolve) => setTimeout(resolve, IDLE * 2));
      assert.deepEqual([(await read(api, id)).status, (await read(api, id)).cost.usd, gw.seen.length], ["input_required", spent, 1], "nothing sent past the cap");
    }
    assert.equal((await api("PATCH", `/runs/${id}`, { max_cost_usd: 5 })).status, 200);
    let tui;
    await until(async () => (tui = await dial(t, server, id)) !== undefined, "attached again", 40_000);
    assert.match(JSON.stringify(tui.resumed.result), /no room words/);
    await until(() => gw.seen.length > 1, "a model request once raised", 60_000);
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    const after = gw.seen.slice(1);
    assert.deepEqual([...new Set(after.map((request) => request.auth))], [`Bearer ${second}`], "every later request on the new key");
    const users = after.at(-1).body.input.filter((item) => item.role === "user").map((item) => item.content.map((part) => part.text).join(""));
    const kept = users.indexOf("no room words");
    const followUp = users.indexOf("The cap was raised. Continue with the last message.");
    assert.ok(kept >= 0 && kept < followUp && users.lastIndexOf("no room words") === kept && users.lastIndexOf("The cap was raised. Continue with the last message.") === followUp, JSON.stringify(users));
    assert.ok(after.length <= 2, `the message's turn and at most the raise's own: ${after.length}`);
    // The thread itself, as a client that attaches afterwards is given it.
    let again;
    await pausedSoon(server, id);
    await until(async () => (again = await dial(t, server, id, { "agentrun-wake": "1" })) !== undefined, "attached once more", 40_000);
    const inThread = again.resumed.result.thread.turns.flatMap((turn) => turn.items).filter((item) => item.type === "userMessage").map((item) => item.content.map((part) => part.text).join(""));
    assert.equal(inThread.filter((text) => text.includes("no room words")).length, 1, JSON.stringify(inThread));
    assert.ok((await read(api, id)).cost.usd < 5);
  });
}

// A run's own process tells its runner when it is at rest with a client attached (Loop.heldForClients), and only that: a
// runner's close hands such a run back at once, drains one with no client as any other, and one whose turn works until it
// rests.
for (const [name, client, drainMs] of [
  ["a client attached: handed back at once", "attached", 60_000],
  ["no client yet: drained", "none", 3_000],
  ["its client left before the close: drained", "left", 3_000],
]) {
  test(`a runner closing on a codex run in its own process, ${name}`, { timeout: 180_000 }, async (t) => {
    const { api, url, token, store, data, own, serverFacts } = await codexServe(t, { runner: false });
    const events = [];
    const close = await startInProcessRunner(data, { faux: undefined, mcpOwn: own, serverFacts, childRuns: {}, runnerTiming: { drainMs }, onEvent: (event) => void events.push(event) });
    let closed = false;
    t.after(() => (closed ? undefined : close()));
    const run = await api("POST", "/agents/coder/runs", { input: { content: "" } });
    assert.equal(run.status, 202, JSON.stringify(run.body));
    const id = run.body.run_id;
    await until(async () => (await store.agentAttaches.of(id)).some((row) => row.cli === "codex"), "the session's front handed over", 60_000);
    if (client !== "none") {
      const tui = await attachWhenUp(t, url, token, id);
      assert.ok((await tui.ask("initialize", { clientInfo: { name: "codex-tui" } })).result);
      assert.ok((await tui.ask("thread/resume", { threadId: "any" })).result?.thread?.id);
      if (client === "left") await tui.close();
    }
    // The process's word of its clients crosses its channel apart from the client's own frames.
    await new Promise((resolve) => setTimeout(resolve, 500));
    closed = true;
    await close();
    const drained = events.filter((event) => event.type === "drained");
    assert.equal(drained.length, client === "attached" ? 0 : 1, JSON.stringify(events.map((event) => event.type)));
  });
}

// A wake the run set on itself, once the run is paused idle under its open terminal.
const WAKES = { name: "wake", arguments: JSON.stringify({ action: "set", reason: "Look again.", in_s: 36_000 }) };
/** Runs whose model sets a wake when told to, and does as `then` says at any other request; `idle`: the bound they pause at. */
async function wakingServe(t, more = {}, then = () => "Codex answered.", idle = IDLE) {
  withEnv(t, { AGENTRUN_RUN_WAKES: "1" });
  const sets = (body) => JSON.stringify(body.input?.findLast((item) => item.role === "user") ?? "").includes("set a wake") && body.input.at(-1).type !== "function_call_output";
  const server = await codexServe(t, { childRuns: {}, ...more }, { attachIdleMs: idle }, (body) => (sets(body) ? WAKES : then(body)), { FAKE_CODEX_MODEL: "responses" });
  assert.equal((await server.api("POST", "/agents", agent("goer", { harness: "codex", tools: ["wake"] }))).status, 201);
  return { ...server, asked: () => server.gw.seen.length };
}
const goes = async (t, server, extra = {}) => {
  const said = await talked(t, server, "set a wake", (await server.api("POST", "/agents/goer/runs", { input: { content: "" }, ...extra })).body.run_id);
  await hasWoken(server, said.id);
  return said;
};
const atPause = (server, id, opens, back) => wakeAtPause(server, { back, run: id, agentId: "goer", asked: server.asked, paused: () => pausedSoon(server, id), opens });

test("a codex run's own wake opens its idle pause on the key the run holds, also on a server started again, and after a terminal that came and went with no turn", { timeout: 300_000 }, async (t) => {
  const data = join(await scratch(t), "agents");
  const server = await wakingServe(t, { data });
  const key = `not-a-secret-${randomBytes(6).toString("hex")}`;
  const { id } = await goes(t, server, { model_key: key });
  await pausedSoon(server, id);
  await atPause(server, id, true);
  assert.ok(await dial(t, server, id, { "agentrun-wake": "1" }), "a terminal that asks");
  await pausedSoon(server, id);
  assert.equal((await read(server.api, id)).takes_wakes, true);
  await server.close();
  const second = await serve(t, { faux: undefined, childRuns: {}, data });
  const became = await dueWake(second, "goer", id, "after-restart");
  const before = server.asked();
  await until(() => server.asked() > before, "the wake's turn on the second server", 90_000);
  assert.deepEqual(await became(), ["sent", null]);
  assert.deepEqual([...new Set(server.gw.seen.map(({ auth }) => auth))], [`Bearer ${key}`]);
});

// `idle`: the late stop is sent some 2.5 s after the answer, before the pause.
for (const [what, stop, idle] of [
  ["the turn was stopped from the terminal", async (tui, turn) => tui.ask("turn/interrupt", { threadId: "any", turnId: await turn("hold this") })],
  ["the turn was stopped from the terminal and its runner was lost", async (tui, turn, server, id) => {
    await tui.ask("turn/interrupt", { threadId: "any", turnId: await turn("hold this") });
    await until(async () => (await read(server.api, id)).state === "idle", "the turn over", 30_000);
    await loseClaim(server.data, id);
  }],
  ["the stop came once the turn was over", async (tui, turn) => { const turnId = await turn("one more"); await answered(tui); const told = await tui.ask("turn/interrupt", { threadId: "any", turnId }); assert.ok(!Array.isArray(told), `the stop never arrived, the socket was closed: ${JSON.stringify(told)}`); }, IDLE_AGAINST + 1_000],
]) {
  test(`a codex run paused idle after ${what}: its own wake waits for the person's next turn, and comes once after it`, { timeout: 300_000 }, async (t) => {
    const server = await wakingServe(t, {}, (body) => (JSON.stringify(body.input.findLast((item) => item.role === "user")).includes("hold this") ? new Promise((resolve) => setTimeout(resolve, 60_000, "Late.").unref()) : "Codex answered."), idle);
    const { id, tui } = await goes(t, server);
    const before = server.asked();
    tui.got.length = 0;
    await stop(tui, async (words) => {
      const { result } = await tui.ask("turn/start", { threadId: "any", clientUserMessageId: "tui-stopped", input: [{ type: "text", text: words }] });
      await until(() => server.asked() > before, "the turn's model request", 60_000);
      return result.turn.id;
    }, server, id);
    await pausedSoon(server, id);
    await atPause(server, id, false, [
      async () => assert.ok(await dial(t, server, id, { "agentrun-wake": "1" }), "a terminal that asks"),
      async () => {
        const [again, asked] = [await dial(t, server, id, { "agentrun-wake": "1" }), server.asked()];
        const { result } = await again.ask("turn/start", { threadId: "any", clientUserMessageId: "tui-again", input: [{ type: "text", text: "hold this" }] });
        await until(() => server.asked() > asked, "the turn's model request", 60_000);
        await again.ask("turn/interrupt", { threadId: "any", turnId: result.turn.id });
        return 1;
      },
    ]);
  });
}

for (const act of ["stop", "cancel"]) {
  test(`a ${act} of a codex run paused idle: its own wake opens nothing`, { timeout: 300_000 }, async (t) => {
    const server = await wakingServe(t);
    const { id } = await goes(t, server);
    await pausedSoon(server, id);
    assert.ok((await server.api("POST", `/runs/${id}/${act}`)).status < 300);
    await until(async () => (await server.store.runs.get(id)).endedAt !== null, "its end", 30_000);
    const before = server.asked();
    const became = await dueWake(server, "goer", id);
    await until(async () => (await became())[0] !== "due", "what became of the wake", 60_000);
    assert.deepEqual([(await became())[0], (await read(server.api, id)).takes_wakes, server.asked()], ["skipped", undefined, before]);
  });
}

test("a host that delivers a paused run's wake as a steer: refused while the person's turn runs and once the run was stopped, taken as one turn at the next pause", { timeout: 300_000 }, async (t) => {
  const said = [];
  let first = async () => {}, server, id;
  const hook = await hookServer(t, async (res, sent) => {
    await first();
    const answer = await server.api("POST", `/runs/${id}/messages`, { content: sent.input.content, expect_mode: "steer", trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id } });
    said.push([answer.status, answer.body.error?.details?.reason ?? answer.body.error?.fields?.[0].reason]);
    res.writeHead(answer.status < 300 ? 202 : answer.status, { "content-type": "application/json" }).end(JSON.stringify(answer.body));
  });
  server = await wakingServe(t, { launchHook: { url: hook.url, secret: mintSecret() } }, (body) => (JSON.stringify(body.input.findLast((item) => item.role === "user")).includes("hold this") ? new Promise((resolve) => setTimeout(resolve, 4_000, "Late.")) : "Codex answered."));
  ({ id } = await goes(t, server));
  await pausedSoon(server, id);
  first = async () => {
    first = async () => {};
    assert.equal((await server.api("POST", `/runs/${id}/messages`, { content: "hold this", expect_mode: "steer" })).status, 202);
    await until(() => askedWith(server.gw, "hold this") === 1, "the person's turn", 60_000);
  };
  const became = await dueWake(server, "goer", id);
  await until(() => said.some(([status]) => status === 202), "the wake taken", 120_000).catch((error) => { throw new Error(`${error.message}: ${JSON.stringify(said)}`); });
  await until(() => askedWith(server.gw, "Look again.") === 1, "the wake's turn", 60_000);
  assert.deepEqual([await became(), said], [["sent", null], [[409, "run_working"], [202, undefined]]], JSON.stringify(said));
  await pausedSoon(server, id);
  first = async () => { assert.ok((await server.api("POST", `/runs/${id}/stop`)).status < 300); };
  const before = said.length;
  await dueWake(server, "goer", id, "after-stop");
  await until(() => said.length > before, "the delivery after the stop", 60_000);
  assert.deepEqual(said.at(-1), [422, "not_due"], "the stop put its wakes to rest");
  assert.equal(askedWith(server.gw, "Look again."), 1);
});

test("a runner closing on a codex run in its own process with a TUI attached, a command of some seconds under way: the command's whole output and the turn's end are kept, the run is handed on then, and the next claim goes on with it", { timeout: 240_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
  const LINES = 8;
  const asks = (body) => JSON.stringify(body.input ?? "").includes("count slowly") && !JSON.stringify(body.input).includes("function_call_output");
  const folder = await scratch(t);
  const data = join(folder, "agents");
  const [begun, over] = [join(folder, "begun"), join(folder, "over")];
  const server = await codexServe(t, { data, runner: false }, {}, (body) => (asks(body) ? { name: "bash", arguments: JSON.stringify({ command: `echo > ${begun}; for i in $(seq ${LINES}); do echo counted-$i; sleep 0.5; done; echo > ${over}` }) } : "Codex answered."), { FAKE_CODEX_MODEL: "responses" });
  const { store, gw, own, serverFacts } = server;
  await store.agents.create({ id: "counter", name: "counter" }, { id: "rev-counter", kind: "agentic", body: { instructions: "Answer.", harness: "codex", tools: ["bash"] } });
  const id = "run-counter";
  await store.runs.create({ id, agentId: "counter", revisionId: "rev-counter" }, { body: launchBody({ input: { content: "" }, title: "t", place: { mode: "runner" }, harness: "codex", model: { provider: "openai", modelId: "gpt-test" }, caller: "token:default" }) });
  const computerForClaim = async (launch) => streamingSandbox(runFolder(data, launch.agentId, launch.runId));
  const runner = async () => {
    const events = [];
    const close = await startInProcessRunner(server.data, { faux: undefined, mcpOwn: own, serverFacts, childRuns: {}, computerForClaim, runnerTiming: { drainMs: 60_000 }, onEvent: (event) => void events.push(event) });
    let closed;
    t.after(() => (closed ??= close()));
    return { events, close: () => (closed ??= close()) };
  };
  const first = await runner();
  await until(async () => (await store.agentAttaches.of(id)).length > 0, "the session's front handed over", 60_000);
  const tui = await dial(t, server, id);
  assert.ok(tui, "the TUI attached");
  void tui.turn("count slowly").catch(() => undefined);
  await until(() => existsSync(begun), "the command under way", 60_000);
  const from = Date.now();
  assert.ok(!existsSync(over), "it is still under way as the runner closes");
  await first.close();
  assert.ok(Date.now() - from < 45_000, "handed on as its turn ended, not at the drain's bound");
  const outputs = gw.seen.flatMap(({ body }) => (body.input ?? []).filter((item) => item.type === "function_call_output"));
  assert.equal(outputs.length, 1, "the turn's next request carries the command's result, once");
  for (let i = 1; i <= LINES; i++) assert.ok(JSON.stringify(outputs[0]).includes(`counted-${i}`), `line ${i} of its output: ${JSON.stringify(outputs[0])}`);
  assert.equal(completed(tui), 1, "the TUI heard the turn end");
  const row = await store.runs.get(id);
  assert.deepEqual([row.state, row.runner], ["running", null], "released still running");
  assert.deepEqual(first.events.filter((event) => event.type === "drained").map(({ held, left }) => [held, left]), [[1, 0]]);

  await runner();
  await until(async () => (await store.runs.get(id)).epoch > row.epoch && (await store.runs.get(id)).runner !== null, "claimed again", 60_000);
  let again;
  await until(async () => (again = await dial(t, server, id)) !== undefined, "the TUI attached again", 60_000);
  assert.equal(gw.seen.length, 2, "nothing of the finished turn is asked again");
  await again.turn("and now");
  assert.equal(askedWith(gw, "and now"), 1);
  assert.equal(gw.seen.length, 3);
});

// A question asked while the run's session is held open: the faux browser keeps the claim for the person's answer.
const FAUX_BROWSER = new URL("./fixtures/faux-browser.mjs", import.meta.url).pathname;
const toolCall = (name, args, n) => ({ type: "function_call", id: `fc_${n}`, call_id: `call_${n}`, name, arguments: JSON.stringify(args), status: "completed" });
const answers = (n, calls) => [
  { type: "response.created", response: { id: `resp_${n}`, object: "response", status: "in_progress" } },
  ...calls.map((item, output_index) => ({ type: "response.output_item.done", output_index, item })),
  { type: "response.completed", response: { id: `resp_${n}`, object: "response", status: "completed", output: calls, usage: USAGE } },
].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
const WHICH = { questions: [{ question: "Which colour?", options: [{ label: "Blue" }, { label: "Green" }] }] };
const WORDS = "Which colour? [Blue, Green]";
const ask = () => toolCall("ask_person", WHICH, "ask");
const look = () => toolCall("snapshot", {}, "look");
// A call that cannot end by itself: it waits for a person.
const slow = () => toolCall("browser_request_handoff", { request_id: randomUUID(), instruction: "Sign in.", completion_condition: "The page is shown." }, "slow");

/** A run whose model opens a browser, then answers with `calls`, and after that in words; two clients on it. */
async function held(t, calls, clients = 1, more = {}) {
  let requests = 0;
  const gw = createServer(async (req, res) => {
    if (stranger(req, res, { own: (path) => path.startsWith("/v1/") })) return;
    for await (const _ of req);
    const n = ++requests;
    res.writeHead(200, { "content-type": "text/event-stream" }).end(n === 1 ? answers(1, [toolCall("snapshot", {}, "open")]) : n === 2 ? answers(2, calls) : said(n));
  });
  await new Promise((resolve) => gw.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => gw.close(resolve)));
  const log = join(await scratch(t), "browser.jsonl");
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENT_MODEL_BASE_URL: `http://127.0.0.1:${gw.address().port}`, AGENT_MODEL: "gpt-test", AGENT_MODEL_API_KEY: GATEWAY_KEY, AGENT_MODEL_PRICE: "1,2,0.5", BROWSERBASE_API_KEY: "fake-test-key", BROWSERBASE_PROJECT_ID: "fake-project", FAUX_BROWSER_LOG: log }, ["AGENTRUN_EXPERIMENTAL_CODEX_TUI", "AGENTRUN_CODEX_STANDIN", "AGENTRUN_SERVE_CODEX_STANDIN"]);
  // The runner's own switches load the faux browser; the server's model stays the gateway.
  const { api, url, token } = await serve(t, { faux: undefined, ...more, envWith: { AGENTRUN_SERVE_FAUX: new URL("./fixtures/faux-browse-ask-browse.mjs", import.meta.url).pathname, AGENTRUN_SERVE_FAUX_BROWSER: FAUX_BROWSER } });
  assert.equal((await api("POST", "/agents", agent("coder", { harness: "codex", tools: ["browser", "ask_person"] }))).status, 201);
  const run = await api("POST", "/agents/coder/runs", { input: { content: "" } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const id = run.body.run_id;
  const join_ = async () => {
    const tui = await attachWhenUp(t, url, token, id);
    await tui.ask("initialize", { clientInfo: { name: "codex-tui", version: "0" } });
    tui.thread = (await tui.ask("thread/resume", { threadId: "any" })).result.thread;
    return tui;
  };
  const tuis = [];
  for (let n = 0; n < clients; n++) tuis.push(await join_());
  const threadId = tuis[0].thread.id;
  await tuis[0].ask("turn/start", { threadId, clientUserMessageId: "tui-1", input: [{ type: "text", text: "paint it" }] });
  return { api, id, tuis, join: join_, threadId };
}

const told = (tui) => tui.got.filter((m) => m.method === "item/completed" && m.params.item.type === "agentMessage" && m.params.item.text === WORDS);
const ends = (tui) => tui.got.filter((m) => m.method === "turn/completed").map((m) => m.params.turn.status);
const readBack = async (tui, threadId) => (await tui.ask("thread/read", { threadId, includeTurns: true })).result.thread.turns;
const wordsIn = (turns) => turns.flatMap((turn) => turn.items).filter((item) => item.text === WORDS).length;

for (const [name, calls, clients, more] of [
  ["one client", () => [ask()], 1],
  ["two clients", () => [ask()], 2],
  ["the question first and another call later", () => [ask(), look()], 1],
  ["another call first and the question later", () => [look(), ask()], 1],
  ["in a run's own process", () => [ask()], 1, { childRuns: {} }],
]) {
  test(`the pinned Codex: a question asked while the session is held open is told as the agent's message, once, and read back once (${name})`, { timeout: 180_000, skip: noCodex }, async (t) => {
    const w = await held(t, calls(), clients, more);
    for (const tui of w.tuis) await until(() => ends(tui).length >= 1, "the turn ends", 60_000);
    await until(async () => (await w.api("GET", `/runs/${w.id}`)).body.status === "input_required", "the run waits on its question", 60_000);
    for (const tui of w.tuis) {
      assert.deepEqual(ends(tui), ["completed"]);
      assert.equal(told(tui).length, 1, "told once");
      assert.equal(told(tui)[0].params.item.agentrunAsked, true);
    }
    const later = await w.join();
    assert.equal(wordsIn(later.thread.turns), 1);
    const turns = await readBack(w.tuis[0], w.threadId);
    assert.deepEqual([turns.map((turn) => turn.status), wordsIn(turns)], [["completed"], 1]);
    for (const itemsView of ["summary", "full"]) {
      const listed = (await later.ask("thread/turns/list", { threadId: w.threadId, itemsView })).result.data;
      assert.deepEqual([listed.map((turn) => turn.status), wordsIn(listed)], [["completed"], 1], itemsView);
    }
    assert.equal(told(w.tuis[0]).length, 1, "a read says nothing again live");
    if (name !== "the question first and another call later") return;
    // A later session reads the turn from the run's log as this one did.
    for (const tui of [...w.tuis, later]) await tui.close();
    assert.equal((await w.api("POST", `/runs/${w.id}/messages`, { content: "blue" })).status, 202);
    await until(async () => (await w.api("GET", `/runs/${w.id}`)).body.status === "completed", "the answer ends the run", 60_000);
    assert.equal((await w.api("POST", `/runs/${w.id}/messages`, { content: "again" })).status, 202);
    const after = await w.join();
    const again = await readBack(after, w.threadId);
    assert.deepEqual([again[0].status, wordsIn([again[0]])], ["completed", 1]);
    assert.ok(!again[0].items.some((item) => item.agentrunAsked), "answered: no longer marked as waited on");
  });
}

test("the pinned Codex: a person's stop while a call beside the question still runs reads as interrupted, live and read back", { timeout: 180_000, skip: noCodex }, async (t) => {
  const w = await held(t, [ask(), slow()]);
  const [tui] = w.tuis;
  const started = () => tui.got.find((m) => m.method === "item/started" && m.params.item.tool === "browser_request_handoff");
  await until(() => started() && tui.got.some((m) => m.method === "item/completed" && m.params.item.tool === "ask_person"), "the question asked, the other call running", 60_000);
  await tui.ask("turn/interrupt", { threadId: w.threadId, turnId: started().params.turnId });
  await until(() => ends(tui).length >= 1, "the turn ends", 60_000);
  assert.deepEqual(ends(tui), ["interrupted"]);
  assert.equal(told(tui).length, 0);
  assert.equal((await tui.ask("turn/start", { threadId: w.threadId, clientUserMessageId: "tui-2", input: [{ type: "text", text: "go on" }] })).error, undefined);
  await until(() => ends(tui).length >= 2, "the next turn ends", 60_000);
  const turns = await readBack(tui, w.threadId);
  assert.deepEqual(turns.map((turn) => turn.status), ["interrupted", "completed"], JSON.stringify(turns[0].items));
});


test("a joined terminal can interrupt the run while its bash command is on screen", async (t) => {
  const stops = [];
  const { hub, ws, replies } = await screenedFront(t, { door: { submit: async () => {}, interrupt: async () => void stops.push("stopped") } });
  ws.send(JSON.stringify({ id: 1, method: "thread/resume", params: {} }));
  await until(() => replies.some((raw) => JSON.parse(raw).id === 1), "resumed");
  const threadId = "th-1", turnId = "turn-1";
  hub.notify({ method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress", items: [] } } });
  const item = { type: "dynamicToolCall", id: "call", tool: "bash", arguments: { command: "sleep 5" }, status: "inProgress", success: null, contentItems: null };
  hub.notify({ method: "item/started", params: { threadId, turnId, item } });
  await until(() => replies.some((raw) => JSON.parse(raw).method === "item/started"), "command started");
  ws.send(JSON.stringify({ id: 2, method: "turn/interrupt", params: { threadId, turnId } }));
  await until(() => replies.some((raw) => JSON.parse(raw).id === 2), "stop answered");
  assert.deepEqual(stops, ["stopped"]);
  assert.deepEqual(replies.map((raw) => JSON.parse(raw)).find((m) => m.id === 2).result, {});
});
