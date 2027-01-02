// The laptop shim for `agentrun claude` (lib/claude-shim.mjs): the stock Claude Code TUI as a client of a run. Against a
// stand-in attach socket: the CA, the proxy and its password, the session routes and stubs, the display renames, turns
// and their refusals, resume and dedupe. Then the pinned TUI itself through the shim, in a loopback-only netns.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, randomBytes, randomUUID, sign, X509Certificate } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest, createServer as createHttps } from "node:https";
import { connect as tcpConnect } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { connect } from "node:tls";
import { fileURLToPath } from "node:url";
import { CA_DOMAINS, CLEAR_REFUSAL, EFFORT_KEPT, claudeLaunch, leafFor, localCa, sessionIdOf, shownAs, startClaudeShim, pickable, pickedAnswers } from "../lib/claude-shim.mjs";

const RUN = "0193f3a1-7c2e-7d4b-9a10-5e6f7a8b9c0d";
const SESSION = "session_0193f3a1_7c2e_7d4b_9a10_5e6f7a8b9c0d";
const dirs = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const scratch = () => (dirs.push(mkdtempSync(join(tmpdir(), "claude-shim-"))), dirs.at(-1));
const fixture = (name) => readFileSync(new URL(`./fixtures/claude-shim/${name}`, import.meta.url), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const until = async (check, ms = 3000) => {
  for (const end = Date.now() + ms; !check(); await new Promise((resolve) => setTimeout(resolve, 10))) if (Date.now() > end) throw new Error("timed out");
};

/** A stand-in attach socket: each attach() a fresh one, sent its `history` frame at once. `hub.send(frame)` speaks to the
 *  newest; `hub.got` holds what the shim sent; `hub.drop(code)` closes the newest from the server's side. */
function standIn(history = { history: fixture("history.jsonl"), open: false }) {
  const hub = { sockets: [], got: [], attaches: 0, history };
  hub.attach = async () => {
    hub.attaches += 1;
    const ws = new EventTarget();
    ws.readyState = 1;
    ws.send = (text) => hub.got.push(JSON.parse(text));
    ws.close = (code = 1000, reason = "") => {
      if (ws.readyState !== 1) return;
      ws.readyState = 3;
      ws.dispatchEvent(Object.assign(new Event("close"), { code, reason }));
    };
    hub.sockets.push(ws);
    setImmediate(() => hub.history && hub.send(hub.history));
    return ws;
  };
  hub.bytes = (ws = hub.sockets.at(-1)) => ws.dispatchEvent(new Event("data"));
  hub.send = (frame) => (hub.bytes(), hub.sockets.at(-1).dispatchEvent(Object.assign(new Event("message"), { data: JSON.stringify(frame) })));
  hub.drop = (code) => hub.sockets.at(-1).close(code, "");
  hub.ping = (ws = hub.sockets.at(-1)) => (hub.bytes(ws), ws.dispatchEvent(new Event("ping")));
  return hub;
}

async function shimOf(t, hub = standIn(), options = {}) {
  const log = [];
  const shim = await startClaudeShim({ runId: RUN, attach: hub.attach, log: (line) => log.push(line), redialMs: 10, ...options });
  t.after(() => shim.close());
  const proxy = new URL(shim.proxyUrl);
  const auth = `Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64")}`;
  const ca = shim.caPem;
  /** A CONNECT through the proxy: `{ status, socket }`. */
  const tunnel = (target, headers = { "proxy-authorization": auth }) =>
    new Promise((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port: shim.port, method: "CONNECT", path: target, headers });
      req.on("connect", (res, socket) => (t.after(() => socket.destroy()), resolve({ status: res.statusCode, socket })));
      req.on("error", reject);
      req.end();
    });
  /** An HTTPS request to `host` through the proxy, checked against the CA: `{ status, body, json, res }`. */
  const call = async (method, path, body, { host = "api.anthropic.com", stream = false, raw, headers = {} } = {}) => {
    const { socket } = await tunnel(`${host}:443`);
    return new Promise((resolve, reject) => {
      const req = httpsRequest({ host, path, method, headers: { authorization: "Bearer header-secret", "content-type": "application/json", ...headers }, createConnection: () => connect({ socket, servername: host, ca }) }, (res) => {
        if (stream) return resolve({ status: res.statusCode, res });
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode, body: text, json: text ? JSON.parse(text) : undefined }));
      });
      req.on("error", reject);
      req.end(raw ?? (body === undefined ? undefined : JSON.stringify(body)));
    });
  };
  const events = async (query = "limit=500&sort_order=desc") => (await call("GET", `/v1/code/sessions/${SESSION}/events?${query}`)).json;
  const post = (payload) => call("POST", `/v1/code/sessions/${SESSION}/events`, { events: [{ payload }] });
  return { shim, hub, log, ca, auth, tunnel, call, events, post };
}

test("the CA: one per start, in memory, a CA for leaves alone (no CA under it), limited to the Anthropic domains and to no IP address by name constraints", () => {
  const ca = localCa();
  const cert = new X509Certificate(ca.pem);
  assert.equal(cert.ca, true);
  assert.notEqual(new X509Certificate(localCa().pem).fingerprint256, cert.fingerprint256, "a new one each time");
  // BasicConstraints: CA, path length 0.
  assert.ok(cert.raw.includes(Buffer.from([0x30, 0x06, 0x01, 0x01, 0xff, 0x02, 0x01, 0x00])));
  // NameConstraints (2.5.29.30), critical: each domain a permitted dNSName subtree; all of IPv4 and IPv6 excluded.
  assert.ok(cert.raw.includes(Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x1e, 0x01, 0x01, 0xff])));
  for (const domain of CA_DOMAINS) assert.ok(cert.raw.includes(Buffer.concat([Buffer.from([0x82, domain.length]), Buffer.from(domain)])), domain);
  assert.ok(cert.raw.includes(Buffer.concat([Buffer.from([0xa1, 0x30, 0x30, 0x0a, 0x87, 0x08]), Buffer.alloc(8), Buffer.from([0x30, 0x22, 0x87, 0x20]), Buffer.alloc(32)])), "IPs excluded");
});

test("a leaf the CA signs for a host outside its domains, or for an IP address, is refused by TLS itself; one inside is taken", async (t) => {
  const ca = localCa();
  /** A handshake from a client trusting the CA alone to a server holding `leaf` (and `chain` after it): "ok" or why not. */
  const handshake = async (leaf, servername, chain = "") => {
    const server = createHttps({ ...leaf, cert: leaf.cert + chain }, (req, res) => res.end("ok"));
    server.on("tlsClientError", () => {});
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    return new Promise((resolve) => {
      const socket = connect({ host: "127.0.0.1", port: server.address().port, ca: ca.pem, ...(servername ? { servername } : {}) }, () => (socket.end(), resolve("ok")));
      socket.on("error", (error) => resolve(`${error.code}: ${error.message}`));
    });
  };
  assert.equal(await handshake(leafFor(ca, "api.anthropic.com"), "api.anthropic.com"), "ok");
  assert.equal(await handshake(leafFor(ca, "platform.claude.com"), "platform.claude.com"), "ok");
  for (const host of ["example.org", "xanthropic.com", "anthropic.com.example.org"]) assert.match(String(await handshake(leafFor(ca, host), host)), /permitted subtree violation|NAME_CONSTRAINTS/i, host);
  // Certificates the shim never makes, signed with the CA's key: a leaf for an IP address (dialed with no name), and a CA
  // under it with a leaf of its own.
  const ip = made(ca, "an IP", [ext("2.5.29.17", seq(der(0x87, Buffer.from([127, 0, 0, 1]))))]);
  assert.notEqual(await handshake(ip, undefined), "ok", "an IP address");
  const mid = made(ca, "a CA under it", [ext("2.5.29.19", seq(der(0x01, Buffer.from([0xff]))))]);
  const under = made({ key: mid.privateKey, name: "a CA under it" }, "api.anthropic.com", [ext("2.5.29.17", seq(der(0x82, "api.anthropic.com")))]);
  assert.notEqual(await handshake(under, "api.anthropic.com", mid.cert), "ok", "a CA under it");
});

// A certificate builder of the test's own (DER by hand), for certificates the shim never makes.
const der = (tag, ...parts) => {
  const body = Buffer.concat(parts.map((part) => (typeof part === "string" ? Buffer.from(part) : part)));
  const size = [];
  for (let n = body.length; n > 0; n >>= 8) size.unshift(n & 0xff);
  return Buffer.concat([Buffer.from([tag]), Buffer.from(body.length < 0x80 ? [body.length] : [0x80 | size.length, ...size]), body]);
};
const seq = (...parts) => der(0x30, ...parts);
const oid = (dotted) => {
  const [first, second, ...rest] = dotted.split(".").map(Number);
  const bytes = [40 * first + second];
  for (const n of rest) {
    const part = [n & 0x7f];
    for (let v = n >> 7; v > 0; v >>= 7) part.unshift((v & 0x7f) | 0x80);
    bytes.push(...part);
  }
  return der(0x06, Buffer.from(bytes));
};
const ECDSA_SHA256 = seq(oid("1.2.840.10045.4.3.2"));
const ext = (id, value) => seq(oid(id), der(0x04, value));
const named = (text) => seq(der(0x31, seq(oid("2.5.4.3"), der(0x0c, text))));
/** `subject`'s certificate with `extensions`, signed by `issuer` ({ key, name }, the shim's CA by default): `{ key, cert, privateKey }`, PEM. */
function made(issuer, subject, extensions) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const utc = (ms) => der(0x17, new Date(ms).toISOString().replace(/[-:T]/g, "").slice(2, 14) + "Z");
  const tbs = seq(der(0xa0, der(0x02, Buffer.from([2]))), der(0x02, Buffer.from([0x40, ...randomBytes(15)])), ECDSA_SHA256, named(issuer.name ?? "AgentRun local CA for Claude Code"), seq(utc(Date.now() - 3_600_000), utc(Date.now() + 86_400_000)), named(subject), publicKey.export({ type: "spki", format: "der" }), der(0xa3, seq(...extensions)));
  const body = seq(tbs, ECDSA_SHA256, der(0x03, Buffer.from([0]), sign("sha256", tbs, { key: issuer.key, dsaEncoding: "der" })));
  const cert = `-----BEGIN CERTIFICATE-----\n${body.toString("base64").match(/.{1,64}/g).join("\n")}\n-----END CERTIFICATE-----\n`;
  return { key: privateKey.export({ type: "pkcs8", format: "pem" }), cert, privateKey };
}

test("the proxy: loopback only, its password required (407), other hosts and plain requests refused (403)", async (t) => {
  const { shim, tunnel, log } = await shimOf(t);
  const proxy = new URL(shim.proxyUrl);
  assert.equal(proxy.hostname, "127.0.0.1");
  assert.ok(proxy.password.length >= 32);
  assert.equal((await tunnel("api.anthropic.com:443", {})).status, 407);
  assert.equal((await tunnel("api.anthropic.com:443", { "proxy-authorization": `Basic ${Buffer.from("agentrun:wrong").toString("base64")}` })).status, 407);
  assert.equal((await tunnel("example.org:443")).status, 403);
  assert.equal((await tunnel("anthropic.com.example.org:443")).status, 403);
  assert.equal((await tunnel("api.anthropic.com:80")).status, 403);
  assert.equal((await tunnel("api.anthropic.com:443")).status, 200);
  const plain = await new Promise((resolve) => httpRequest({ host: "127.0.0.1", port: shim.port, path: "http://api.anthropic.com/", headers: { "proxy-authorization": "x" } }, (res) => resolve(res.statusCode)).end());
  assert.equal(plain, 403);
  assert.ok(!log.some((line) => line.includes("example.org")), "a refused host is not logged");
  // Bound to 127.0.0.1 alone: another address of this machine gets no answer.
  const other = Object.values(networkInterfaces()).flat().find((address) => address && !address.internal && address.family === "IPv4");
  if (other) {
    const reached = await new Promise((resolve) => {
      const socket = tcpConnect({ host: other.address, port: shim.port }, () => (socket.destroy(), resolve(true)));
      socket.on("error", () => resolve(false));
    });
    assert.equal(reached, false, other.address);
  }
});

test("inside the tunnel: a TLS name outside the domains, or none, gets no certificate, even from a client that trusts any", async (t) => {
  const { tunnel } = await shimOf(t);
  const shake = async (servername) => {
    const { socket } = await tunnel("api.anthropic.com:443");
    return new Promise((resolve) => {
      const tls = connect({ socket, rejectUnauthorized: false, ...(servername === undefined ? {} : { servername }) }, () => {
        const subject = tls.getPeerCertificate()?.subject?.CN;
        tls.end();
        resolve(`ok:${subject}`);
      });
      tls.on("error", (error) => resolve(error.code ?? error.message));
    });
  };
  assert.equal(await shake("api.anthropic.com"), "ok:api.anthropic.com");
  for (const name of ["example.org", "", undefined]) assert.ok(!(await shake(name)).startsWith("ok:"), `name ${name}`);
});

test("startup stubs: the attach flag on, remote settings none, the quota probe answered, any other model call or path a short 404; nothing that could hold a token is logged", async (t) => {
  const { call, log } = await shimOf(t);
  assert.equal((await call("POST", "/api/eval/sdk-key", {})).json.features.tengu_remote_backend.defaultValue, true);
  assert.equal((await call("GET", "/api/claude_code/settings")).status, 204);
  assert.deepEqual((await call("GET", "/api/claude_code/policy_limits")).json, { restrictions: {} });
  assert.equal((await call("POST", "/api/event_logging/v2/batch", { events: [] })).status, 200);
  assert.equal((await call("GET", "/v1/oauth/hello", undefined, { host: "platform.claude.com" })).status, 200);
  assert.ok((await call("GET", "/api/oauth/profile")).json.organization.uuid);
  assert.equal((await call("POST", "/v1/messages?beta=true", { model: "claude-haiku-4-5", max_tokens: 1, messages: [{ role: "user", content: "quota" }] })).json.type, "message");
  const turn = await call("POST", "/v1/messages", { model: "claude-opus-5-5", max_tokens: 1000, messages: [] });
  assert.equal(turn.status, 404);
  assert.equal(turn.json?.error?.message, "agentrun: not served here");
  assert.equal((await call("GET", "/api/anything/else?token=query-secret")).status, 404);
  assert.ok(!log.join("\n").match(/header-secret|query-secret|Bearer|token=/), log.join("\n"));
});

test("the session: either id spelling, wrapped in {session}; another session's id is 404", async (t) => {
  const { call } = await shimOf(t);
  assert.equal(sessionIdOf(RUN), SESSION);
  for (const id of [SESSION, SESSION.replace("session_", "cse_")]) {
    const { json } = await call("GET", `/v1/code/sessions/${id}`);
    assert.deepEqual([json.session.id, json.session.worker_status, json.session.config.model], [SESSION, "idle", "claude-opus-5-5"]);
  }
  assert.equal((await call("GET", "/v1/code/sessions/session_other/events")).status, 404);
});

test("history: user and assistant messages as the TUI pages them, newest first, renamed for display, with an idle result when no turn is open", async (t) => {
  const { events } = await shimOf(t);
  const page = await events();
  assert.deepEqual(page.data.map((event) => event.payload.type), ["result", "assistant", "user", "assistant", "assistant", "user"]);
  assert.deepEqual(page.data.map((event) => event.sequence_num), [6, 5, 4, 3, 2, 1]);
  assert.equal(page.next_cursor, null);
  const [, , output, call, , prompt] = page.data;
  assert.deepEqual([prompt.source, output.source, call.source], ["client", "worker", "worker"]);
  assert.equal(call.payload.message.content[0].name, "Bash");
  assert.deepEqual(output.payload.tool_use_result, { stdout: "PASS 12 tests (ran in the box)", stderr: "", interrupted: false });
  assert.equal(prompt.payload.session_id, SESSION);
  // Paged: two at a time, back to the start, by next_cursor.
  const first = await events("limit=2&sort_order=desc");
  const second = await events(`limit=2&sort_order=desc&cursor=${first.next_cursor}`);
  assert.deepEqual([...first.data, ...second.data].map((event) => event.sequence_num), [6, 5, 4, 3]);
  assert.deepEqual((await events("sort_order=asc&cursor=4")).data.map((event) => event.sequence_num), [5, 6]);
});

test("a history the run could not read: the shim never starts on an empty conversation; a truncated one says so", async (t) => {
  await assert.rejects(startClaudeShim({ runId: RUN, attach: standIn({ history: [], open: false, error: "agentrun: this run's conversation could not be read" }).attach }), /could not be read/);
  await assert.rejects(startClaudeShim({ runId: RUN, attach: async () => Promise.reject(new Error("agentrun: attach refused")) }), /attach refused/);
  const { events } = await shimOf(t, standIn({ history: fixture("history.jsonl").slice(-2), open: true, truncated: true }));
  const page = await events("sort_order=asc");
  assert.deepEqual(page.data.map((event) => event.payload.type), ["system", "user", "assistant"], "no idle result while a turn is open");
  assert.match(page.data[0].payload.content, /only the latest part/);
});

test("display renames: each host tool to the TUI's native call and the input fields it reads, an unknown one to a line of text and its call; others untouched", () => {
  const tools = new Map();
  const blocks = (name, input) => shownAs({ type: "assistant", message: { content: [{ type: "tool_use", id: `toolu_${name}`, name, input }] } }, tools).message.content;
  const call = (name, input) => blocks(name, input)[0];
  assert.deepEqual(call("mcp__hands__bash", { command: "npm test" }), { type: "tool_use", id: "toolu_mcp__hands__bash", name: "Bash", input: { command: "npm test" } });
  assert.deepEqual(call("mcp__hands__read", { path: "a.ts" }).input, { path: "a.ts", file_path: "a.ts" });
  assert.equal(call("mcp__hands__write", { path: "b.md", content: "x" }).name, "Write");
  assert.deepEqual(call("mcp__hands__edit", { path: "a.ts", edits: [{ oldText: "a", newText: "b" }, { oldText: "c", newText: "d" }] }).input, { file_path: "a.ts", old_string: "a\nc", new_string: "b\nd" }, "only the fields Edit knows: the TUI draws nothing for a call with another");
  assert.deepEqual(call("mcp__hands__web_fetch", { url: "https://example.org" }), { type: "tool_use", id: "toolu_mcp__hands__web_fetch", name: "WebFetch", input: { prompt: "", url: "https://example.org" } });
  assert.deepEqual(call("mcp__hands__web_search", { query: "direct", queries: ["a"], objective: "b" }).input, { query: "direct" }, "only the field WebSearch knows: the TUI draws no line for a call with another");
  assert.equal(call("mcp__hands__web_search", { queries: ["one", "two"], objective: "b" }).input.query, "one, two");
  assert.equal(call("mcp__hands__web_search", { objective: "only objective" }).input.query, "only objective");
  for (const [host, native] of [["glob", "Glob"], ["grep", "Grep"], ["web_search", "WebSearch"]]) assert.equal(call(`mcp__hands__${host}`, {}).name, native);
  assert.deepEqual(blocks("mcp__hands__browser_click", { ref: "e12", why: 1 }), [
    { type: "text", text: 'browser_click(ref: "e12", why: 1)' },
    { type: "tool_use", id: "toolu_mcp__hands__browser_click", name: "browser_click", input: { ref: "e12", why: 1 } },
  ]);
  assert.deepEqual(blocks("mcp__hands__toString", {}), [
    { type: "text", text: "toString()" },
    { type: "tool_use", id: "toolu_mcp__hands__toString", name: "toString", input: {} },
  ]);
  assert.match(call("mcp__hands__web_save", { url: `https://example.org/${"a".repeat(220)}` }).text, /^web_save\(.{200}…\)$/);
  assert.deepEqual(call("mcp__other__bash", { command: "x" }).name, "mcp__other__bash");
  const result = (id, is_error = false) => shownAs({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error, content: [{ type: "text", text: "out" }] }] }, tool_use_result: [{ type: "text", text: "out" }] }, tools).tool_use_result;
  assert.deepEqual(result("toolu_mcp__hands__bash"), { stdout: "out", stderr: "", interrupted: false });
  assert.deepEqual(result("toolu_mcp__hands__bash", true), { stdout: "", stderr: "out", interrupted: false });
  assert.deepEqual(result("toolu_mcp__hands__read"), [{ type: "text", text: "out" }]);
});

const showCommand = (tools, name, input) => shownAs({ type: "assistant", message: { content: [{ type: "tool_use", id: "call", name: `mcp__hands__${name}`, input }] } }, tools).message.content[0];
const commandAnswer = (tools, text, is_error = false) => shownAs({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "call", is_error, content: [{ type: "text", text }] }] } }, tools);

test("a background command is Bash with the task id from the start answer", () => {
  const tools = new Map();
  const command = "python3 -m http.server 8123";
  const description = "Serve the directory";
  assert.deepEqual(showCommand(tools, "bash_background", { command, description, tty: true }), {
    type: "tool_use", id: "call", name: "Bash", input: { command, description, run_in_background: true },
  });
  const text = 'Started background process 12 (process group 345) on a terminal. Read it with bash_output {"id": "12"}.';
  assert.deepEqual(commandAnswer(tools, text).tool_use_result, { stdout: "", stderr: "", interrupted: false, backgroundTaskId: "12" });
  assert.deepEqual(showCommand(tools, "bash_background", { command }).input, { command, run_in_background: true });
  showCommand(tools, "bash", { command });
  assert.deepEqual(commandAnswer(tools, text).tool_use_result, { stdout: text, stderr: "", interrupted: false });
});

test("a failed background start stays an error without a task id", () => {
  const tools = new Map();
  showCommand(tools, "bash_background", { command: "sleep 5" });
  const answer = commandAnswer(tools, "Could not start the command", true);
  assert.equal(answer.message.content[0].is_error, true);
  const limit = commandAnswer(tools, "End one with bash_signal (bash_list shows them)", true);
  assert.doesNotMatch(JSON.stringify(limit), /bash_/);
  assert.deepEqual(answer.tool_use_result, { stdout: "", stderr: "Could not start the command", interrupted: false });
});

for (const [name, input, text] of [
  ["bash_output", { id: "12", offset: 42 }, "Read the output of background command 12"],
  ["bash_input", { id: "12", text: "some input" }, "Send input to background command 12"],
  ["bash_signal", { id: "12", signal: "INT" }, "Send INT to background command 12"],
  ["bash_list", {}, "List background commands"],
]) test(`${name} is one readable line`, () => {
  assert.deepEqual(showCommand(new Map(), name, input), { type: "text", text });
});

test("closing input without writing only shows the close", () => {
  assert.deepEqual(showCommand(new Map(), "bash_input", { id: "12", text: "", close: true }), { type: "text", text: "Close input to background command 12" });
});

test("writing and closing input shows both actions without the text", () => {
  assert.deepEqual(showCommand(new Map(), "bash_input", { id: "12", text: "last line", close: true }), { type: "text", text: "Send input to background command 12, then close its input" });
});

test("display of an edit: the run's hunks make the TUI's own edit result; without them, or for another tool, the result is as it came", () => {
  const hunks = [{ oldStart: 3, oldLines: 2, newStart: 3, newLines: 2, lines: [" kept", "-a", "+b"] }];
  const tools = new Map();
  const call = (id, name, input) => shownAs({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } }, tools);
  call("e", "mcp__hands__edit", { path: "a.ts", edits: [{ oldText: "a", newText: "b" }] });
  call("w", "mcp__hands__write", { path: "b.md", content: "x" });
  call("b", "mcp__hands__bash", { command: "x" });
  call("o", "mcp__other__edit", { path: "a.ts" });
  const content = [{ type: "text", text: "Successfully replaced 1 block(s) in a.ts." }];
  const answer = (id, tool_use_result, is_error = false) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error, content }] }, tool_use_result });
  const sent = { content, _meta: { "agentrun/editHunks": hunks } };
  assert.deepEqual(shownAs(answer("e", sent), tools).tool_use_result, { filePath: "a.ts", oldString: "a", newString: "b", originalFile: null, structuredPatch: hunks, userModified: false, replaceAll: false });
  for (const unchanged of [
    answer("e", content),
    answer("e", sent, true),
    answer("e", { content, _meta: { "other/key": hunks } }),
    // Hunks the server's redaction withheld in their shape: no line of them says what it did.
    answer("e", { content, _meta: { "agentrun/editHunks": [{ ...hunks[0], lines: ["[redacted]"] }] } }),
    answer("o", sent),
    answer("unknown", sent),
  ]) assert.equal(shownAs(unchanged, tools), unchanged);
  assert.deepEqual(shownAs(answer("w", sent), tools).tool_use_result, { type: "create", filePath: "b.md", content: "x", structuredPatch: [], originalFile: null });
  assert.deepEqual(shownAs(answer("b", sent), tools).tool_use_result, { stdout: content[0].text, stderr: "", interrupted: false });
});

test("display of results: Write, WebFetch, WebSearch, ok: false errors, and messages with several results", () => {
  const tools = new Map();
  const call = (id, name, input) => shownAs({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } }, tools);
  call("w", "mcp__hands__write", { path: "notes.txt", content: "one\ntwo\nthree\n" });
  call("w_bad", "mcp__hands__write", { path: "notes.txt", content: 42 });
  call("w_omitted", "mcp__hands__write", { path: "big.txt", content: "[140000 characters, not shown again here: read them in the console]" });
  call("f", "mcp__hands__web_fetch", { url: "https://example.org/start" });
  call("s", "mcp__hands__web_search", { queries: ["alpha", "beta"] });
  call("save", "mcp__hands__web_save", { url: "https://example.org/file.bin" });
  call("b", "mcp__hands__bash", { command: "echo fail" });
  call("r", "mcp__hands__read", { path: "status.json" });
  const msg = (id, text, is_error = false) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error, content: [{ type: "text", text }] }] } });

  // A written file.
  assert.deepEqual(shownAs(msg("w", "Wrote 14 bytes to notes.txt"), tools).tool_use_result, {
    type: "create", filePath: "notes.txt", content: "one\ntwo\nthree\n", structuredPatch: [], originalFile: null,
  });
  // A written file whose call failed, whose content is no string, or whose content history omitted: unchanged.
  const writeFailed = msg("w", "Permission denied", true);
  assert.equal(shownAs(writeFailed, tools), writeFailed);
  const writeNonString = msg("w_bad", "Wrote");
  assert.equal(shownAs(writeNonString, tools), writeNonString);
  const writeOmitted = msg("w_omitted", "Wrote 140000 bytes to big.txt");
  assert.equal(shownAs(writeOmitted, tools), writeOmitted);

  // A page that came.
  assert.deepEqual(shownAs(msg("f", JSON.stringify({ ok: true, status: 200, url: "https://example.org/final", text: "hello world" })), tools).tool_use_result, {
    bytes: 11, code: 200, codeText: "OK", result: "", durationMs: 0, url: "https://example.org/final",
  });
  // A page refused.
  const refused = shownAs(msg("f", JSON.stringify({ ok: false, refused: "private address" })), tools);
  assert.equal(refused.message.content[0].is_error, true);
  assert.equal(refused.message.content[0].content, "private address");
  assert.equal(refused.tool_use_result, undefined);
  // A page that answered 404 with a line of words after the JSON.
  assert.deepEqual(shownAs(msg("f", `${JSON.stringify({ ok: true, status: 404, url: "https://example.org/missing", text: "gone" })}\nCharacters 0-4 of 4.`), tools).tool_use_result, {
    bytes: 4, code: 404, codeText: "Not Found", result: "", durationMs: 0, url: "https://example.org/missing",
  });
  // A page answered with found chunks (objective fetch, no top-level text).
  assert.deepEqual(shownAs(msg("f", JSON.stringify({ ok: true, status: 200, url: "https://example.org/sifted", found: [{ offset: 0, text: "hello" }, { offset: 50, text: " café" }] })), tools).tool_use_result, {
    bytes: 11, code: 200, codeText: "OK", result: "", durationMs: 0, url: "https://example.org/sifted",
  });

  // A search.
  const searchJson = JSON.stringify({ results: [{ title: "First", url: "https://a.test", snippet: "ignored" }, { title: "Second", url: "https://b.test" }] });
  assert.deepEqual(shownAs(msg("s", `${searchJson}\nCite the URL of each result.`), tools).tool_use_result, {
    query: "alpha, beta",
    results: [{ tool_use_id: "s", content: [{ title: "First", url: "https://a.test" }, { title: "Second", url: "https://b.test" }] }],
    durationSeconds: 0,
    searchCount: 1,
  });

  // ok: false from a tool without a native name (error, else "failed").
  const saveErr = shownAs(msg("save", JSON.stringify({ ok: false, error: "disk full" })), tools);
  assert.equal(saveErr.message.content[0].is_error, true);
  assert.equal(saveErr.message.content[0].content, "disk full");
  const saveBare = shownAs(msg("save", JSON.stringify({ ok: false })), tools);
  assert.equal(saveBare.message.content[0].is_error, true);
  assert.equal(saveBare.message.content[0].content, "failed");

  // An answer that is no JSON: unchanged.
  const plainFetch = msg("f", "plain text");
  assert.equal(shownAs(plainFetch, tools), plainFetch);
  const plainSearch = msg("s", "plain text");
  assert.equal(shownAs(plainSearch, tools), plainSearch);

  // A Bash result whose output is {"ok":false}: its own drawing, no error; Read unchanged.
  const bashJson = shownAs(msg("b", '{"ok":false}'), tools);
  assert.equal(bashJson.message.content[0].is_error, false);
  assert.deepEqual(bashJson.tool_use_result, { stdout: '{"ok":false}', stderr: "", interrupted: false });
  const readJson = msg("r", '{"ok":false}');
  assert.equal(shownAs(readJson, tools), readJson);

  // Two results in one message: step 4 applies to each, steps 2 and 3 do not set tool_use_result.
  const two = {
    type: "user",
    message: {
      content: [
        { type: "tool_result", tool_use_id: "w", is_error: false, content: [{ type: "text", text: "Wrote" }] },
        { type: "tool_result", tool_use_id: "save", is_error: false, content: [{ type: "text", text: JSON.stringify({ ok: false, error: "no space" }) }] },
      ],
    },
  };
  const shownTwo = shownAs(two, tools);
  assert.equal(shownTwo.tool_use_result, undefined);
  assert.deepEqual(shownTwo.message.content[0], two.message.content[0]);
  assert.equal(shownTwo.message.content[1].is_error, true);
  assert.equal(shownTwo.message.content[1].content, "no space");
});

test("a question the agent asks is drawn as its words with the choices in brackets, a line each, never as the call's JSON", () => {
  const drawn = (input) => shownAs({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_q", name: "mcp__hands__ask_person", input }] } }, new Map()).message.content.filter((block) => block.type === "text");
  assert.deepEqual(drawn({ question: "Which\u001b branch?" }), [{ type: "text", text: "Which branch?" }]);
  assert.deepEqual(drawn({ questions: [{ question: "Which color?", options: [{ label: "Red", description: "Loud" }, { label: "Green" }] }, { question: "Why?" }] }), [{ type: "text", text: "Which color? [Red, Green]\nWhy?" }]);
  assert.deepEqual(drawn({ questions: [] }), [{ type: "text", text: "ask_person(questions: [])" }], "one with no question in it as any other call");
  // The picker says "(preview not shown)": what the agent shows of its choices is drawn here.
  assert.deepEqual(drawn({ questions: [{ question: "Which layout?", options: [{ label: "List", preview: "+--+\n|a\u001b |\n+--+" }, { label: "Code", preview: "```\nx\n```" }, { label: "None" }] }] }), [{ type: "text", text: "Which layout? [List, Code, None]\n\nList:\n```\n+--+\n|a  |\n+--+\n```\n\nCode:\n````\n```\nx\n```\n````" }]);
});

test("the stream: from_sequence_num or Last-Event-ID, then live messages as they come, with keepalives", async (t) => {
  const { call, hub } = await shimOf(t, standIn(), { keepaliveMs: 50 });
  const { status, res } = await call("GET", `/v1/code/sessions/${SESSION}/events/stream?from_sequence_num=4`, undefined, { stream: true });
  assert.equal(status, 200);
  let text = "";
  res.on("data", (chunk) => (text += chunk));
  await until(() => text.includes('"subtype":"init"'));
  assert.deepEqual([...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1])), [5, 6, 7], "the history after 4, then the shim's init");
  hub.send({ message: { type: "assistant", uuid: "u-live-1", message: { id: "msg_live", role: "assistant", content: [{ type: "text", text: "live words" }] } } });
  hub.send({ message: { type: "stream_event", uuid: "u-delta", event: {} } });
  hub.send({ message: { type: "system", subtype: "init", uuid: "u-init", cwd: "/runner/path" } });
  await until(() => text.includes("live words") && text.includes(": keepalive"));
  assert.ok(!text.includes("u-delta") && !text.includes("/runner/path"), "never a stream_event or a system message");
  res.destroy();
  const { res: again } = await call("GET", `/v1/code/sessions/${SESSION}/events/stream`, undefined, { stream: true });
  let resumed = "";
  again.on("data", (chunk) => (resumed += chunk));
  await until(() => resumed.includes("session_update"));
  assert.match(resumed, /^id: 8$/m);
  assert.equal(resumed.match(/"subtype":"init"/g).length, 1, "one init, never made again for a later stream");
  again.destroy();
  // Opened again on its first URL, with the last event it had: from there, never again from the URL's.
  const { res: back } = await call("GET", `/v1/code/sessions/${SESSION}/events/stream?from_sequence_num=4`, undefined, { stream: true, headers: { "last-event-id": "6" } });
  let resent = "";
  back.on("data", (chunk) => (resent += chunk));
  await until(() => resent.includes("session_update"));
  assert.deepEqual([...resent.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1])), [7, 8], "the init and the live message, all after 6");
  back.destroy();
});

test("an answer still being written reaches the TUI in the model's own events, closed once the whole message is there, the turn ends or the line is back", async (t) => {
  const { call, events, hub } = await shimOf(t);
  const { res } = await call("GET", `/v1/code/sessions/${SESSION}/events/stream?from_sequence_num=6`, undefined, { stream: true });
  t.after(() => res.destroy());
  let text = "";
  res.on("data", (chunk) => (text += chunk));
  const live = (id, at, words) => hub.send({ live: { id, at, text: words } });
  const says = (id, uuid, extra) => hub.send({ message: { type: "assistant", uuid, message: { id, role: "assistant", content: [{ type: "text", text: "whole" }] }, ...extra } });
  // Each event in short: a piece's words, another event's type and block, a message's uuid.
  const seen = () => [...text.matchAll(/^data: (.*)$/gm)].map((m) => JSON.parse(m[1]).payload).filter((one) => ["stream_event", "assistant", "result"].includes(one?.type))
    .map(({ type, event, uuid }) => (type !== "stream_event" ? uuid ?? type : event.delta?.text ?? [event.type, event.message?.id ?? event.index].filter((each) => each !== undefined).join(" ")));
  const next = async (count) => { await until(() => seen().length >= from + count); const got = seen().slice(from); from += got.length; return got; };
  let from = seen().length;
  await until(() => text.includes('"subtype":"init"'));
  from = seen().length;
  live("m-1", 1, "one ");
  live("m-1", 1, "two");
  says("m-sub", "u-sub", { parent_tool_use_id: "toolu_1" });
  live("m-1", 3, " three");
  says("m-1", "u-1");
  assert.deepEqual(await next(13), ["message_start m-1", "content_block_start 1", "one ", "two", "u-sub", "content_block_stop 1", "message_stop", "message_start m-1", "content_block_start 3", " three", "u-1", "content_block_stop 3", "message_stop"]);
  live("m-2", 0, "cut by a stop");
  hub.send({ message: { type: "result", subtype: "error_during_execution", uuid: "u-2" } });
  assert.deepEqual(await next(6), ["message_start m-2", "content_block_start 0", "cut by a stop", "content_block_stop 0", "message_stop", "u-2"], "the result last: the TUI's spinner turns on any event after it");
  live("m-3", 0, "cut with the line");
  hub.drop(1006);
  await until(() => hub.sockets.length === 2);
  assert.deepEqual((await next(5)).slice(0, 5), ["message_start m-3", "content_block_start 0", "cut with the line", "content_block_stop 0", "message_stop"]);
  for (const bad of [null, "words", { id: 1, at: 0, text: "x" }, { id: "m-4", at: "0", text: "x" }, { id: "m-4", at: 0, text: 5 }]) hub.send({ live: bad });
  says("m-4", "u-4");
  assert.ok((await next(1)).every((one) => !one.startsWith("message_start") && one !== "x"));
  const page = (await events("limit=500&sort_order=asc")).data.map((event) => event.event_type);
  assert.ok(page.includes("assistant") && !page.includes("stream_event"), "a page of the session has whole messages alone");
});

test("a turn's start reaches the TUI as an answer's, with nothing of it on a page of the session; a history that says no turn runs then ends it", async (t) => {
  const { call, events, hub } = await shimOf(t);
  const { res } = await call("GET", `/v1/code/sessions/${SESSION}/events/stream?from_sequence_num=6`, undefined, { stream: true });
  t.after(() => res.destroy());
  let text = "";
  res.on("data", (chunk) => (text += chunk));
  const seen = () => [...text.matchAll(/^data: (.*)$/gm)].map((m) => JSON.parse(m[1]).payload).filter((one) => ["stream_event", "assistant", "result"].includes(one?.type));
  await until(() => text.includes('"subtype":"init"'));
  const from = seen().length;
  const next = () => seen().slice(from);
  hub.send({ live: { starts: true } });
  await until(() => next().length === 1);
  assert.deepEqual([next()[0].event.type, next()[0].event.message.role, next()[0].event.message.content, next()[0].parent_tool_use_id], ["message_start", "assistant", [], null]);
  // The answer's own pieces come after it as after no start.
  hub.send({ live: { id: "m-1", at: 0, text: "one" } });
  hub.send({ message: { type: "result", subtype: "success", uuid: "u-1" } });
  await until(() => next().at(-1).type === "result");
  assert.deepEqual(next().slice(1).map(({ type, event }) => event?.type ?? type), ["message_start", "content_block_start", "content_block_delta", "content_block_stop", "message_stop", "result"]);
  // A turn that ended while the line was cut: the history says none runs, and the TUI is told of an end.
  hub.send({ live: { starts: true } });
  await until(() => next().length === 8);
  hub.drop(1006);
  await until(() => next().length === 9);
  assert.equal(next()[8].type, "result");
  assert.ok((await events("limit=500&sort_order=asc")).data.every((event) => event.event_type !== "stream_event"));
});

test("Esc in the middle of an answer: what was drawn of it stays, said to be interrupted; an answer that ends all the same is drawn once, whole", async (t) => {
  const { call, post, hub } = await shimOf(t);
  const { res } = await call("GET", `/v1/code/sessions/${SESSION}/events/stream?from_sequence_num=6`, undefined, { stream: true });
  t.after(() => res.destroy());
  let text = "";
  res.on("data", (chunk) => (text += chunk));
  // What stands on the screen of the answers `id`, in order: a message's words, or a result.
  const drawn = (id) => [...text.matchAll(/^data: (.*)$/gm)].map((m) => JSON.parse(m[1]).payload)
    .filter((one) => one?.type === "result" || one?.type === "user" || (one?.type === "assistant" && one.message.id === id)).map((one) => (one.type === "result" ? one.uuid : `${one.type}: ${one.message.content[0].text}`));
  const esc = { type: "control_request", request: { subtype: "interrupt" } };
  const ended = (uuid) => hub.send({ message: { type: "result", subtype: "error_during_execution", uuid } });
  const pieces = async (id, ...all) => { for (const piece of all) hub.send({ live: { id, at: 0, text: piece } }); await until(() => text.includes(JSON.stringify(all.at(-1)))); };
  await pieces("m-1", "Read the first file. ", "Then the ");
  await post({ ...esc, request_id: "esc-1" });
  ended("u-1");
  await until(() => text.includes('"u-1"'));
  assert.deepEqual(drawn("m-1").slice(-3), ["assistant: Read the first file. Then the ", "user: [Request interrupted by user]", "u-1"]);
  // Stopped elsewhere: nobody here asked for it, and the program clears the piece itself.
  await pieces("m-2", "Stopped from outside. ");
  ended("u-2");
  await until(() => text.includes('"u-2"'));
  assert.deepEqual(drawn("m-2").slice(-1), ["u-2"]);
  assert.equal(drawn("m-2").some((one) => one.startsWith("assistant")), false);
  // Whole before the stop reached it.
  await pieces("m-3", "Nearly ");
  await post({ ...esc, request_id: "esc-3" });
  hub.send({ message: { type: "assistant", uuid: "u-whole", message: { id: "m-3", role: "assistant", content: [{ type: "text", text: "Nearly done." }] } } });
  ended("u-3");
  await until(() => text.includes('"u-3"'));
  assert.deepEqual(drawn("m-3").slice(-2), ["assistant: Nearly done.", "u-3"]);
  assert.equal(drawn("m-3").filter((one) => one.startsWith("assistant")).length, 1);
  // With a message waiting it is drawn as stopped at once, before the end that has the program draw that message: no more
  // pieces of it are, and of one that ends all the same the rest.
  await pieces("m-4", "Half of ");
  await typeOne({ hub, post }, "waits-4");
  await post({ ...esc, request_id: "esc-4" });
  await until(() => drawn("m-4").at(-2) === "user: [Request interrupted by user]");
  assert.equal(drawn("m-4").at(-3), "assistant: Half of ");
  const before = drawn("m-4").length;
  hub.send({ live: { id: "m-4", at: 0, text: "an answer" } });
  ended("u-4");
  await until(() => text.includes('"u-4"'));
  assert.deepEqual(drawn("m-4").slice(before), ["u-4"]);
  assert.equal(text.includes("an answer"), false);
  await pieces("m-5", "Nearly ");
  await typeOne({ hub, post }, "waits-5");
  await post({ ...esc, request_id: "esc-5" });
  hub.send({ message: { type: "assistant", uuid: "u-whole-5", message: { id: "m-5", role: "assistant", content: [{ type: "text", text: "Nearly done." }] } } });
  ended("u-5");
  await until(() => text.includes('"u-5"'));
  assert.deepEqual(drawn("m-5").slice(-2), ["assistant: done.", "u-5"]);
  assert.deepEqual(drawn("m-5").filter((one) => one.startsWith("assistant")), ["assistant: Nearly ", "assistant: done."]);
});

// An answer a person stopped is not in a history's messages: its `stopped` names it, under the message its turn began with.
const typedBy = (uuid, words) => ({ type: "user", uuid, message: { role: "user", content: words }, session_id: "s", parent_tool_use_id: null });
const answerBy = (uuid, words) => ({ type: "assistant", uuid, message: { id: `msg-${uuid}`, role: "assistant", content: [{ type: "text", text: words }] }, session_id: "s", parent_tool_use_id: null });
const STOP_WORDS = "user: [Request interrupted by user]";
/** What stands on the screen, oldest first: each message's side and words. */
const screen = async (events) => (await events("limit=500&sort_order=asc")).data.map((event) => event.payload).filter((one) => one.type === "user" || one.type === "assistant")
  .map((one) => `${one.type}: ${typeof one.message.content === "string" ? one.message.content : one.message.content.map((block) => block.text ?? block.type).join(" ")}`);

test("a stopped answer in a terminal opened afresh: what was written and the stop's words under its message and above the next; an unknown message is left out; a history without the field is as it was", async (t) => {
  const history = [typedBy("u1", "one"), typedBy("u2", "two"), { type: "system", subtype: "informational", level: "info", content: "a command ended", uuid: "n1" }, typedBy("u3", "three"), typedBy("q1", "and the dates"), typedBy("u4", "four")];
  const stopped = [{ id: "u1", text: "Half of one" }, { id: "gone", text: "Half of none" }, { id: "u2", text: "Half of two" }, { id: "u3", text: "Half of three", steered: ["q1"] }, { id: "u4", text: "Half of four" }];
  const { events } = await shimOf(t, standIn({ history, stopped, open: false }));
  assert.deepEqual(await screen(events), ["user: one", "assistant: Half of one", STOP_WORDS, "user: two", "assistant: Half of two", STOP_WORDS, "user: three", "user: and the dates", "assistant: Half of three", STOP_WORDS, "user: four", "assistant: Half of four", STOP_WORDS]);
  assert.equal((await events("limit=500&sort_order=asc")).data.at(-1).event_type, "result", "the run reads idle after it");
  const without = await shimOf(t, standIn({ history, open: false }));
  assert.deepEqual(await screen(without.events), ["user: one", "user: two", "user: three", "user: and the dates", "user: four"]);
});

test("a terminal that was away when the answer was stopped draws it when it is back, once, above what came after", async (t) => {
  const hub = standIn({ history: [typedBy("u1", "one")], open: true });
  const { events } = await shimOf(t, hub);
  hub.history = { history: [typedBy("u1", "one"), typedBy("u2", "two"), answerBy("a2", "Done.")], stopped: [{ id: "u1", text: "Half of one" }], open: false };
  for (const attaches of [2, 3]) {
    hub.drop(1006);
    await until(() => hub.sockets.length === attaches);
    hub.send({ message: answerBy(`end-${attaches}`, `back ${attaches}`) });
    for (const end = Date.now() + 3000; !(await screen(events)).includes(`assistant: back ${attaches}`); ) assert.ok(Date.now() < end, "timed out");
  }
  assert.deepEqual(await screen(events), ["user: one", "assistant: Half of one", STOP_WORDS, "user: two", "assistant: Done.", "assistant: back 2", "assistant: back 3"]);
});

test("a terminal that saw the stop itself and connects again draws nothing of it a second time: its Esc answered or not when the line was lost, and the record there or not yet", async (t) => {
  const half = "Half of an answer ";
  const whole = `${half}and a little more`;
  const past = { history: [typedBy("u1", "one")], open: false };
  const named = { ...past, stopped: [{ id: "u1", text: whole }] };
  /** A terminal in the turn of `one`, a piece of its answer drawn and Esc pressed. `end`: what the run says before the line
   *  is lost. `back`: each history it is sent as it connects again. */
  const after = async (end, back) => {
    const hub = standIn({ history: [typedBy("u1", "one")], open: true });
    const { events, post } = await shimOf(t, hub);
    hub.send({ live: { id: "m-1", at: 0, text: half } });
    await post({ type: "control_request", request_id: "esc-1", request: { subtype: "interrupt" } });
    for (const frame of end) hub.send(frame);
    for (const history of back) {
      const attaches = hub.sockets.length + 1;
      hub.history = history;
      hub.drop(1006);
      await until(() => hub.sockets.length === attaches);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return screen(events);
  };
  const answeredEsc = { message: { type: "control_response", response: { subtype: "success", request_id: "esc-1" } } };
  const ended = { message: { type: "result", subtype: "error_during_execution", uuid: "r-1" } };
  assert.deepEqual(await after([answeredEsc, ended], [named, named]), ["user: one", `assistant: ${half}`, STOP_WORDS], "it saw the turn end");
  assert.deepEqual(await after([answeredEsc], [named, named]), ["user: one", `assistant: ${whole}`, STOP_WORDS], "answered, its end not heard");
  assert.deepEqual(await after([], [named, named]), ["user: one", `assistant: ${whole}`, STOP_WORDS], "not answered");
  assert.deepEqual(await after([answeredEsc], [past, named]), ["user: one", `assistant: ${half}`, STOP_WORDS], "the record not there yet");
});

test("an answer stopped from elsewhere is never drawn below a message typed after it: the run stopped or the line lost, the history holding that message already or not", async (t) => {
  for (const [ended, held] of [[true, false], [true, true], [false, false], [false, true]]) {
    const { run, hub, events, type, shim } = await sessionLost(t, ended ? { ended: "stopped", end: "2026-01-01T00:00:01.000Z" } : {}, { history: [userSaid("u1", "one")], redialMs: 100 });
    hub.history = { history: [userSaid("u1", "one"), ...(held ? [userSaid("copy-1", "two")] : [])], stopped: [{ id: "u1", text: "Half of one" }], open: false };
    if (ended) {
      run.leave(1000, "the run ended");
      await until(() => shim.paused);
      run.gone = false;
    } else hub.drop(1006);
    const typed = type("typed-1", "two");
    if (!ended) {
      await until(() => hub.got.length === 1);
      hub.send({ ack: hub.got[0].ack });
    }
    assert.equal((await typed).status, 200);
    await until(() => hub.sockets.length === 2 && !shim.paused);
    hub.send({ message: modelSaid("a2", "Done.") });
    for (const end = Date.now() + 3000; !(await screen(events)).includes("assistant: Done."); ) assert.ok(Date.now() < end, "timed out");
    // What the TUI drew itself is no event of the shim's: all that comes after `one` here stands below `two`.
    assert.deepEqual((await screen(events)).filter((one) => one !== "user: two"), ["user: one", "assistant: Done."], `run stopped: ${ended}, message held: ${held}`);
    shim.close();
  }
});

test("the TUI's header: the box's folder in a system/init of the shim's own on its first stream, once the TUI has had time to take the folder a plain name, then the run's model; a run with no reply yet names its model at the first", async (t) => {
  const inits = (text) => [...text.matchAll(/^data: (.*)$/gm)].map((m) => JSON.parse(m[1]).payload).filter((payload) => payload?.type === "system" && payload.subtype === "init");
  const streamOf = async (call) => {
    const { res } = await call("GET", `/v1/code/sessions/${SESSION}/events/stream`, undefined, { stream: true });
    t.after(() => res.destroy());
    let text = "";
    res.on("data", (chunk) => (text += chunk));
    return () => text;
  };
  const talking = standIn();
  const { call, events } = await shimOf(t, talking, { folderMs: 1_500 });
  assert.deepEqual((await events()).data.filter((event) => event.payload.subtype === "init"), [], "none in a history page, which the TUI passes over");
  const text = await streamOf(call);
  await until(() => inits(text()).length === 1);
  // A reply that names the model in the folder's time does not bring the model forward: the TUI would draw its header
  // again with no folder to put in it.
  talking.send({ message: { type: "assistant", uuid: "u-early", message: { id: "msg_early", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "early" }] } } });
  await until(() => text().includes("u-early"));
  const own = (init) => ({ type: "system", subtype: "init", uuid: init.uuid, session_id: SESSION });
  assert.deepEqual(inits(text()), [{ ...own(inits(text())[0]), cwd: "/workspace" }], "the folder first, alone");
  // A reply between the two names starts no second pair.
  await until(() => inits(text()).length === 2, 10_000);
  talking.send({ message: { type: "assistant", uuid: "u-between", message: { id: "msg_between", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "between" }] } } });
  await until(() => inits(text()).length >= 3 && text().includes("u-between"));
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual(inits(text()).slice(1), [{ ...own(inits(text())[1]), model: "Claude" }, { ...own(inits(text())[2]), model: "claude-opus-5-5" }], "then a name that differs and the model, with no folder: the TUI drops a lookup still running when another folder is named");
  const hub = standIn({ history: [], open: false });
  const fresh = await shimOf(t, hub, { folderMs: 0 });
  const freshText = await streamOf(fresh.call);
  await until(() => inits(freshText()).length === 1);
  assert.equal(inits(freshText())[0].model, undefined, "no reply yet: no model of this machine's in its place");
  // A model name that is no name (an escape sequence for the terminal's title) never reaches the header.
  hub.send({ message: { type: "assistant", uuid: "u-odd", message: { id: "msg_odd", role: "assistant", model: "\u001b]0;title\u0007", content: [{ type: "text", text: "odd" }] } } });
  await until(() => freshText().includes("u-odd"));
  assert.equal(inits(freshText()).length, 1, "no header made from it");
  hub.send({ message: { type: "assistant", uuid: "u-first", message: { id: "msg_first", role: "assistant", model: "claude-sonnet-5-5", content: [{ type: "text", text: "hi" }] } } });
  await until(() => inits(freshText()).length === 3);
  assert.deepEqual(inits(freshText()).slice(1).map((init) => init.model), ["Claude", "claude-sonnet-5-5"]);
  assert.ok(freshText().indexOf('"subtype":"init","model"') < freshText().indexOf("u-first"), "the header's turn comes before the reply is drawn");
  // The model the run was started on, known before any reply; what the run's history names goes first.
  const inited = async (hub, started) => {
    const text = await streamOf((await shimOf(t, hub, { started, folderMs: 0 })).call);
    await until(() => inits(text()).length >= 1);
    await new Promise((resolve) => setTimeout(resolve, 250));
    return inits(text())[2]?.model;
  };
  assert.deepEqual([await inited(standIn({ history: [], open: false }), "claude-x-1"), await inited(standIn(), "claude-x-1"), await inited(standIn({ history: [], open: false }), "\u001b]0;title\u0007")], ["claude-x-1", "claude-opus-5-5", undefined]);
});

test("the run's background commands reach the TUI's live stream, the last list said before it opened among them; no other system message of the run's does", async (t) => {
  const { hub, call } = await shimOf(t);
  const said = (...tasks) => hub.send({ message: { type: "system", subtype: "background_tasks_changed", tasks } });
  const task = (id, description) => ({ task_id: id, task_type: "local_bash", description });
  said(task("1", "npm test"));
  said(task("1", "npm test"), task("2", "npm run dev"));
  hub.send({ message: { type: "system", subtype: "init", cwd: "/elsewhere", uuid: "u-init" } });
  await until(() => hub.sockets.length === 1);
  const { res } = await call("GET", `/v1/code/sessions/${SESSION}/events/stream?from_sequence_num=6`, undefined, { stream: true });
  t.after(() => res.destroy());
  let text = "";
  res.on("data", (chunk) => (text += chunk));
  const lists = () => [...text.matchAll(/^data: (.*)$/gm)].map((m) => JSON.parse(m[1]).payload).filter((payload) => payload?.subtype === "background_tasks_changed").map((payload) => payload.tasks.map((each) => each.description));
  await until(() => lists().length === 1);
  said();
  await until(() => lists().length === 2);
  assert.deepEqual(lists(), [["npm test", "npm run dev"], []]);
  assert.doesNotMatch(text, /elsewhere/);
});

test("a run whose conversation never comes in time: the shim gives up, says so, and closes its socket", { timeout: 10_000 }, async () => {
  const hub = standIn(null);
  await assert.rejects(startClaudeShim({ runId: RUN, attach: hub.attach, firstMs: 1_000 }), /the run's conversation was not read within 1 s/);
  assert.equal(hub.sockets[0].readyState, 3, "its socket closed");
});

test("a lost connection: the shim dials again and serves only what it had not served (dedupe by uuid); one that stays lost is said, and said to be back", async (t) => {
  const hub = standIn();
  const { events } = await shimOf(t, hub);
  const extra = { type: "assistant", uuid: "u-after", message: { id: "msg_after", role: "assistant", content: [{ type: "text", text: "said while away" }] } };
  hub.history = { history: [...fixture("history.jsonl"), extra], open: false };
  hub.drop(1006);
  await until(() => hub.sockets.length === 2);
  await new Promise((resolve) => setImmediate(resolve));
  const since = async (read) => (await read("sort_order=asc&cursor=6")).data.map((event) => event.payload.content ?? (event.payload.type === "result" ? "result" : event.payload.uuid));
  assert.deepEqual(await since(events), ["u-after", "result"], "back at once: nothing said");
  const slow = standIn();
  const { events: said } = await shimOf(t, slow, { quietMs: 1, redialMs: 50 });
  slow.drop(1006);
  await until(() => slow.sockets.length === 2);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await since(said), ["agentrun: the connection to the run was lost: reconnecting", "agentrun: connected to the run again"]);
});

test("a long run's line cut and back: that only its latest part is sent is said at the first history alone, and after it only for messages this terminal never had", async (t) => {
  const hub = standIn({ history: fixture("history.jsonl").slice(-2), open: false, truncated: true });
  const { events } = await shimOf(t, hub);
  const reply = (n) => ({ type: "assistant", uuid: `u-late-${n}`, message: { id: `msg_late_${n}`, role: "assistant", content: [{ type: "text", text: `late ${n}` }] } });
  const back = async (history) => {
    hub.history = { history, open: false, truncated: true };
    const dials = hub.sockets.length;
    hub.drop(1006);
    await until(() => hub.sockets.length === dials + 1);
    await new Promise((resolve) => setImmediate(resolve));
  };
  await back([fixture("history.jsonl").at(-1), reply(1)]);
  await back([reply(1), reply(2)]);
  await back([reply(4), reply(5)]);
  const drawn = (await events("sort_order=asc")).data.map(({ payload }) => payload.content ?? payload.uuid).filter((one) => /^(agentrun: |u-late)/.test(one));
  assert.deepEqual(drawn, ["agentrun: only the latest part of this run's conversation is shown", "u-late-1", "u-late-2", "agentrun: more was said while this terminal was away than it can show: here is the latest part", "u-late-4", "u-late-5"]);
});

// A line that dies without a word sends no close for many minutes. The server pings; the shim leaves a socket
// that has pinged and then said nothing for `silentMs`, and the stand-in here never closes it.
const quietly = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const said = async (events) => (await events("sort_order=asc&cursor=6")).data.map((event) => event.payload.content ?? (event.payload.type === "result" ? "result" : event.payload.uuid));

test("a line that pings and then goes silent without closing: the shim dials again within the limit, and the run's words after it are shown once", async (t) => {
  const hub = standIn();
  const { events } = await shimOf(t, hub, { silentMs: 200 });
  const extra = { type: "assistant", uuid: "u-silent", message: { id: "msg_silent", role: "assistant", content: [{ type: "text", text: "said after the line died" }] } };
  hub.history = { history: [...fixture("history.jsonl"), extra], open: false };
  hub.ping();
  await until(() => hub.sockets.length === 2, 1_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await said(events), ["u-silent", "result"]);
});

test("a server that never pings is never cut, however quiet", async (t) => {
  const hub = standIn();
  await shimOf(t, hub, { silentMs: 100 });
  await quietly(600);
  assert.equal(hub.sockets.length, 1);
  assert.equal(hub.sockets[0].readyState, 1);
});

test("pings and nothing else keep a line: it is not cut", async (t) => {
  const hub = standIn();
  await shimOf(t, hub, { silentMs: 200 });
  for (let n = 0; n < 12; n++) (hub.ping(), await quietly(50));
  assert.equal(hub.sockets.length, 1);
  assert.equal(hub.sockets[0].readyState, 1);
});

test("a long message still coming in is no silence, though no ping gets past it", async (t) => {
  const hub = standIn();
  await shimOf(t, hub, { silentMs: 200 });
  hub.ping();
  for (let n = 0; n < 12; n++) (hub.bytes(), await quietly(50));
  assert.equal(hub.sockets.length, 1);
  assert.equal(hub.sockets[0].readyState, 1);
});

test("a message in flight when the line dies silently is answered with the connection-lost words, not left waiting", async (t) => {
  const hub = standIn();
  const { post } = await shimOf(t, hub, { silentMs: 200 });
  hub.ping();
  const answered = post({ type: "user", uuid: "u-silent-line", message: { role: "user", content: "in flight" } });
  await until(() => hub.got.length === 1);
  const answer = await answered;
  assert.equal(answer.status, 422);
  assert.match(answer.json.error.message, /connection to the run was lost/);
});

test("a frame or a close from the socket that was left does nothing", async (t) => {
  const hub = standIn();
  const { events } = await shimOf(t, hub, { silentMs: 200 });
  hub.ping();
  await until(() => hub.sockets.length === 2, 1_000);
  await new Promise((resolve) => setImmediate(resolve));
  const [old, fresh] = hub.sockets;
  old.dispatchEvent(Object.assign(new Event("message"), { data: JSON.stringify({ message: { type: "assistant", uuid: "u-late", message: { id: "msg_late", role: "assistant", content: [{ type: "text", text: "late" }] } } }) }));
  old.dispatchEvent(Object.assign(new Event("close"), { code: 1006, reason: "" }));
  await quietly(100);
  assert.equal(hub.sockets.length, 2, "no third dial");
  assert.equal(fresh.readyState, 1);
  assert.deepEqual(await said(events), []);
});

// The history of a server with the mark, and of one without it.
const PLAIN = { history: fixture("history.jsonl"), open: false };
const TAKES = { ...PLAIN, again: true };
const LOST = /lost before it answered; it may still have taken this message/;
const typedTurn = (content, uuid = "0a0a0a0a-1111-4222-8333-444444444444") => ({ type: "user", uuid, message: { role: "user", content } });
/** No less than `ms` by the clock: a timer may go off a millisecond before that, and the rows below compare with it. */
const sleep = async (ms) => {
  for (const end = Date.now() + ms, left = () => end - Date.now(); left() > 0; ) await new Promise((resolve) => setTimeout(resolve, left()));
};
/** A shim with its turn `content` sent and not yet answered. */
async function inFlight(t, { history = TAKES, content = "in flight", ...options } = {}) {
  const hub = standIn(history);
  const shim = await shimOf(t, hub, options);
  const turn = typedTurn(content);
  const answered = shim.post(turn);
  await until(() => hub.got.length === 1);
  return { ...shim, turn, answered };
}

test("a message sent as the connection closes is sent once more after it is back (1)", async (t) => {
  const { hub, turn, answered } = await inFlight(t);
  assert.equal(hub.got[0].again, undefined);
  hub.drop(1006);
  await until(() => hub.got.length === 2);
  assert.equal(hub.sockets.length, 2);
  assert.deepEqual(hub.got[1], { event: turn, ack: hub.got[1].ack, again: true });
  hub.send({ ack: hub.got[1].ack });
  assert.equal((await answered).status, 200);
  await sleep(50);
  assert.equal(hub.got.length, 2);
});

test("a message sent as the connection closes is sent once more after it is back (2)", async (t) => {
  for (const [before, after] of [[TAKES, PLAIN], [PLAIN, TAKES], [PLAIN, PLAIN]]) {
    const { hub, answered } = await inFlight(t, { history: before });
    hub.history = after;
    hub.drop(1006);
    const answer = await answered;
    assert.equal(answer.status, 422);
    assert.match(answer.json.error.message, LOST);
    await until(() => hub.sockets.length === 2);
    await sleep(50);
    assert.equal(hub.got.length, 1);
  }
});

test("a message sent as the connection closes is sent once more after it is back (3)", async (t) => {
  const esc = { type: "control_request", request_id: "esc-1", request: { subtype: "interrupt" } };
  for (const next of [typedTurn("second", "0b0b0b0b-1111-4222-8333-444444444444"), esc]) {
    const { hub, post, log, answered } = await inFlight(t);
    hub.history = undefined;
    hub.drop(1006);
    await until(() => hub.sockets.length === 2);
    const posted = post(next);
    await until(() => log.filter((line) => /^POST .*\/events$/.test(line)).length === 2);
    await sleep(50);
    hub.send(TAKES);
    assert.match((await answered).json.error.message, LOST);
    if (next !== esc) {
      await until(() => hub.got.length === 2);
      assert.deepEqual(hub.got[1], { event: next, ack: hub.got[1].ack });
      hub.send({ ack: hub.got[1].ack });
    }
    await posted;
    await sleep(50);
    assert.equal(hub.got.filter((frame) => frame.event.type === "user").length, next === esc ? 1 : 2);
  }
});

test("a message sent as the connection closes is sent once more after it is back (4)", async (t) => {
  let gone = false;
  const hub = standIn(TAKES);
  const { post } = await shimOf(t, hub, { attach: () => (gone ? Promise.reject(Object.assign(new Error("agentrun: no such run"), { status: 404 })) : hub.attach()), state: async () => ({ ended: "completed" }) });
  const answered = post(typedTurn("in flight"));
  await until(() => hub.got.length === 1);
  gone = true;
  hub.drop(1006);
  assert.match((await answered).json.error.message, LOST);
  assert.equal(hub.got.length, 1);
});

test("a message sent as the connection closes is sent once more after it is back (5)", async (t) => {
  const { hub, turn, answered } = await inFlight(t);
  hub.drop(1006);
  await until(() => hub.got.length === 2);
  for (const code of ["idempotency_in_progress", "rate_limited"]) {
    const sent = hub.got.length;
    hub.send({ ack: hub.got.at(-1).ack, error: { message: "agentrun: in a moment", data: { error: { code, retry_after_ms: 20 } } } });
    await until(() => hub.got.length === sent + 1);
  }
  hub.drop(1006);
  await until(() => hub.got.length === 5);
  for (const frame of hub.got.slice(1)) assert.deepEqual([frame.event, frame.again], [turn, true]);
  assert.equal(new Set(hub.got.map((frame) => frame.ack)).size, 5);
  hub.send({ ack: hub.got[4].ack });
  assert.equal((await answered).status, 200);
});

test("a message sent as the connection closes is sent once more after it is back (6)", async (t) => {
  const { shim, hub, answered, events } = await inFlight(t, { holdMs: 100 });
  hub.history = undefined;
  hub.drop(1006);
  assert.equal((await answered).status, 200);
  const notes = async () => (await events()).data.filter((event) => event.payload.subtype === "informational").map((event) => event.payload.content);
  assert.ok((await notes()).some((words) => /still out of reach: your message goes in as soon as it is back/.test(words)));
  assert.deepEqual(shim.unsent, [], "it may have reached the run: never named as not sent");
  await until(() => hub.sockets.length === 2);
  hub.send(TAKES);
  await until(() => hub.got.length === 2);
  hub.send({ ack: hub.got[1].ack, error: { message: "agentrun: no" } });
  for (let tries = 0; !(await notes()).some((words) => LOST.test(words)); tries += 1) assert.ok(tries < 100), await sleep(20);
});

test("closed while it dials again: the socket that comes after is closed too", async (t) => {
  const hub = standIn();
  let gate;
  const { shim } = await shimOf(t, hub, { attach: () => (gate ? gate.then(() => hub.attach()) : hub.attach()) });
  let open;
  gate = new Promise((resolve) => (open = resolve));
  hub.drop(1006);
  await new Promise((resolve) => setTimeout(resolve, 50));
  shim.close();
  open();
  await until(() => hub.sockets.length === 2);
  await until(() => hub.sockets[1].readyState === 3);
  assert.deepEqual(await shim.closed, { code: 1000, reason: "closed here" });
});

test("a close for the run's end or a refusal is final: no redial, `closed` says why", async (t) => {
  const hub = standIn();
  const { shim } = await shimOf(t, hub);
  hub.drop(1000);
  assert.deepEqual(await shim.closed, { code: 1000, reason: "" });
  assert.equal(hub.attaches, 1);
});

test("a turn: sent to the run with an ack and answered once the run took it; the run's copy under the TUI's uuid is never shown again", async (t) => {
  const { hub, post, events } = await shimOf(t);
  const turn = { type: "user", uuid: "11111111-2222-4333-8444-555555555555", session_id: SESSION, parent_tool_use_id: null, message: { role: "user", content: "hello from the tui" } };
  const answered = post(turn);
  await until(() => hub.got.length === 1);
  const [{ event, ack }] = hub.got;
  assert.deepEqual(event, turn);
  assert.match(ack, /^[A-Za-z0-9_-]{1,64}$/);
  hub.send({ ack });
  assert.equal((await answered).status, 200);
  hub.send({ message: { type: "user", uuid: turn.uuid, message: turn.message } });
  hub.send({ message: { type: "assistant", uuid: "u-reply", message: { role: "assistant", content: [{ type: "text", text: "reply" }] } } });
  const types = (await events("sort_order=asc&cursor=6")).data.map((e) => e.payload.uuid);
  assert.deepEqual(types, ["u-reply"]);
});

test("a refused turn shows the run's words (422, which the TUI prints); `/clear` is refused here and never sent", async (t) => {
  const { hub, post } = await shimOf(t, standIn(), { ackMs: 100 });
  const turn = (content) => ({ type: "user", uuid: `u-${content.length}`, message: { role: "user", content } });
  const refused = post(turn("please do something refused"));
  await until(() => hub.got.length === 1);
  hub.send({ ack: hub.got[0].ack, error: { message: "agentrun: refused by the run's policy", data: { error: { code: "x" } } } });
  const answer = await refused;
  assert.deepEqual([answer.status, answer.json.error.message], [422, "agentrun: refused by the run's policy"]);
  for (const words of ["/clear", "/new", "/reset", " /clear fix the tests "]) {
    const clear = await post(turn(words));
    assert.deepEqual([clear.status, clear.json.error.message], [422, CLEAR_REFUSAL], words);
  }
  assert.match(CLEAR_REFUSAL, /a new conversation is a new run/);
  assert.equal(hub.got.length, 1, "nothing sent for /clear");
  // No ack in time: said in words, as a refusal.
  assert.match((await post(turn("never acked"))).json.error.message, /did not answer in time/);
});

const NO_PICTURE = "agentrun: the run takes text alone from a terminal: no image or file is sent";
const pictured = (bytes) => [{ type: "text", text: "like this" }, { type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.alloc(bytes).toString("base64") } }];

for (const [what, content, words] of [
  ["a small picture", pictured(10), NO_PICTURE],
  ["a picture over 1 MiB", pictured(1_200_000), NO_PICTURE],
  ["a text over 1 MiB", "x".repeat(1_200_000), "agentrun: too large to send"],
  ["a text under 1 MiB in characters and over it in bytes", "\u20ac".repeat(400_000), "agentrun: too large to send"],
]) {
  test(`${what}: refused here in words, and never sent`, async (t) => {
    const { hub, post } = await shimOf(t, standIn(), { ackMs: 100 });
    const answer = await post({ type: "user", uuid: "u-refused", message: { role: "user", content } });
    assert.deepEqual([answer.status, answer.json.error.message, hub.got.length], [422, words, 0]);
  });
}

test("a long text the connection takes is sent as it is", async (t) => {
  const { hub, post } = await shimOf(t);
  const content = "x\u20ac".repeat(9_500);
  const answered = post({ type: "user", uuid: "u-long", message: { role: "user", content } });
  await until(() => hub.got.length === 1);
  assert.equal(hub.got[0].event.message.content, content);
  hub.send({ ack: hub.got[0].ack });
  assert.equal((await answered).status, 200);
});

test("a picture typed while the run is paused is refused without waking it", async (t) => {
  const hub = standIn();
  const { shim, post } = await shimOf(t, hub, { holdMs: 100 });
  hub.sockets.at(-1).close(1000, "the run is paused");
  await until(() => shim.paused);
  const answer = await post({ type: "user", uuid: "u-asleep", message: { role: "user", content: pictured(10) } });
  assert.deepEqual([answer.status, answer.json?.error.message], [422, NO_PICTURE]);
  assert.deepEqual([hub.attaches, shim.paused], [1, true]);
});

// A message the run refused after it had it (a stop came before its turn), as the run's read names it.
const WITHDRAWN = "the run was stopped before this message was taken, so it did not run: send it again";
const refusal = (message_id, reason = WITHDRAWN) => ({ message_id, reason, refused_at: "2026-01-01T00:00:00.000Z" });
/** Types `content` under `uuid` and has the run take it. */
const typedIn = async ({ hub, post }, uuid, content) => {
  const sent = hub.got.length;
  const answered = post({ type: "user", uuid, message: { role: "user", content } });
  await until(() => hub.got.length > sent);
  hub.send({ ack: hub.got.at(-1).ack });
  assert.equal((await answered).status, 200);
};

test("a refused message is named only when it was typed here: an older server's read, an id not known here and another client's message say nothing", async (t) => {
  const on = await shimOf(t);
  await typedIn(on, "typed-1", "fix the tests");
  on.hub.send({ message: { type: "user", uuid: "elsewhere-1", message: { role: "user", content: "typed in the console" } } });
  for (const read of [undefined, null, {}, "typed-1", [], [null, "typed-1", 7], [{}], [{ message_id: "typed-1" }], [{ message_id: "typed-1", reason: "\u001b" }], [refusal("cmd-41")], [refusal(undefined)], [refusal("elsewhere-1")]]) assert.deepEqual(on.shim.refusedHere(read), [], JSON.stringify(read));
  // Beside one of those, the message typed here is still named, alone and by its own words.
  assert.deepEqual(on.shim.refusedHere([refusal("cmd-41"), refusal("typed-1"), refusal("elsewhere-1")]), [`your message "fix the tests": ${WITHDRAWN}`]);
});

test("a refused message read again is said once; two waiting are each named, in the run's words and on one line", async (t) => {
  const on = await shimOf(t);
  await typedIn(on, "typed-1", "fix the tests");
  await typedIn(on, "typed-2", [{ type: "text", text: `and\nthen \u001b[31m${"x".repeat(100)}` }]);
  assert.deepEqual(on.shim.refusedHere([refusal("typed-1"), refusal("typed-1")]), [`your message "fix the tests": ${WITHDRAWN}`]);
  const unsure = "the run was stopped as this message was being sent: it may have started";
  const both = [refusal("typed-1"), refusal("typed-2", unsure)];
  assert.deepEqual(on.shim.refusedHere(both), [`your message "and then [31m${"x".repeat(47)}...": ${unsure}`]);
  assert.deepEqual(on.shim.refusedHere(both), []);
});

test("a message said as refused is not sent again by itself: not then, not on a new connection, and one whose answer was lost is said too", async (t) => {
  const on = await shimOf(t);
  const lost = on.post({ type: "user", uuid: "typed-1", message: { role: "user", content: "fix the tests" } });
  await until(() => on.hub.got.length === 1);
  on.hub.drop(1006);
  assert.equal((await lost).status, 422);
  await until(() => on.hub.sockets.length === 2);
  assert.equal(on.shim.refusedHere([refusal("typed-1")]).length, 1);
  on.hub.drop(1006);
  await until(() => on.hub.sockets.length === 3);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(on.hub.got.length, 1, "sent once, by the person");
});

test("a body over 16 MiB: 413, and nothing of it reaches the run", async (t) => {
  const { call, hub } = await shimOf(t);
  const big = JSON.stringify({ events: [{ payload: { type: "user", uuid: "u-big", message: { role: "user", content: "x".repeat(16 << 20) } } }] });
  assert.equal((await call("POST", `/v1/code/sessions/${SESSION}/events`, undefined, { raw: big })).status, 413);
  assert.equal(hub.got.length, 0);
});

test("Esc: the interrupt goes to the run as is, and its answer reaches the TUI from the worker", async (t) => {
  const { hub, post, events } = await shimOf(t);
  const interrupt = { type: "control_request", request_id: "r-1", request: { subtype: "interrupt" }, uuid: "u-int" };
  assert.equal((await post(interrupt)).status, 200);
  assert.deepEqual(hub.got, [{ event: interrupt }]);
  hub.send({ message: { type: "control_response", response: { subtype: "success", request_id: "r-1" } } });
  const [answer] = (await events("sort_order=asc&cursor=6")).data;
  assert.deepEqual([answer.source, answer.payload.response], ["worker", { subtype: "success", request_id: "r-1" }]);
});

const callOf = (id, answer = "m-1") => ({ type: "assistant", uuid: `a-${id}`, message: { id: answer, role: "assistant", content: [{ type: "tool_use", id, name: "mcp__hands__bash", input: { command: "sleep 45" } }] } });
const resultOf = (id) => ({ type: "user", uuid: `u-${id}`, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "done" }] } });
const ended = (uuid) => ({ type: "result", subtype: "error_during_execution", is_error: true, uuid });

test("a turn stopped under its calls: once the run reads idle, each with no result is given one that says it was interrupted, once; never at the turn's end alone, nor while a turn runs", async (t) => {
  const { hub, shim, events } = await shimOf(t);
  const read = async () => (await events("sort_order=asc&cursor=6")).data;
  for (const message of [callOf("t-1"), callOf("t-2"), callOf("t-3"), resultOf("t-1")]) hub.send({ message });
  shim.rested();
  hub.send({ message: ended("r-1") });
  assert.deepEqual((await read()).map((event) => event.payload.type), ["assistant", "assistant", "assistant", "user", "result"]);
  shim.rested();
  shim.rested();
  const sent = (await read()).slice(5);
  assert.deepEqual(sent.map((event) => event.payload.type), ["user", "user", "result"], "then between turns again");
  for (const [at, id] of ["t-2", "t-3"].entries()) {
    const { message, tool_result_meta } = sent[at].payload;
    assert.deepEqual([sent[at].source, message.content, tool_result_meta], ["worker", [{ type: "tool_result", tool_use_id: id, is_error: true, content: "[Request interrupted by user for tool use]" }], [{ id, non_execution_kind: "cancelled" }]]);
  }
});

test("a call that waited for an approval and ran, its result never sent here: never drawn as interrupted, in the turn that runs it nor once the model has answered", async (t) => {
  const { hub, shim, events } = await shimOf(t, standIn({ history: [callOf("t-1")], open: true }));
  shim.rested();
  hub.send({ message: { type: "assistant", uuid: "a-2", message: { id: "m-2", role: "assistant", content: [{ type: "text", text: "Done." }] } } });
  hub.send({ message: ended("r-1") });
  shim.rested();
  assert.deepEqual((await events("sort_order=asc")).data.map((event) => event.payload.type), ["assistant", "assistant", "result"]);
});

/** What a TUI that joins is given, as the messages' uuids: its page of the session, then its stream from the page's last event on. */
const joined = async ({ events, call }, t) => {
  const page = await events();
  const { res } = await call("GET", `/v1/code/sessions/${SESSION}/events/stream?from_sequence_num=${page.first_id ?? 0}`, undefined, { stream: true });
  t.after(() => res.destroy());
  let text = "";
  res.on("data", (chunk) => (text += chunk));
  const streamed = () => [...text.matchAll(/^data: (.*)$/gm)].map(([, data]) => JSON.parse(data)).filter((event) => event.sequence_num && ["user", "assistant", "result"].includes(event.event_type)).map((event) => event.payload.uuid);
  return { page: page.data.map((event) => event.payload.uuid).reverse(), streamed };
};
const typedOf = (uuid, content) => ({ type: "user", uuid, message: { role: "user", content } });

test("a terminal that joins while a call runs: the page ends before the call, and the stream brings it once, and its result once when it comes", async (t) => {
  const shim = await shimOf(t, standIn({ history: [typedOf("u-ask", "Run the tests"), callOf("t-1")], open: true }));
  const { page, streamed } = await joined(shim, t);
  assert.deepEqual(page, ["u-ask"]);
  await until(() => streamed().length === 1);
  shim.hub.send({ message: resultOf("t-1") });
  await until(() => streamed().length === 2);
  assert.deepEqual(streamed(), ["a-t-1", "u-t-1"]);
  assert.deepEqual((await shim.events()).data.filter((event) => event.event_type !== "system").map((event) => event.payload.uuid).reverse(), ["u-ask", "a-t-1", "u-t-1"], "whole again once the call is done");
});

test("a terminal that joins while the second of two calls runs: the first and its result are on the page, the second comes over the stream", async (t) => {
  const { page, streamed } = await joined(await shimOf(t, standIn({ history: [typedOf("u-ask", "Run both"), callOf("t-1"), resultOf("t-1"), callOf("t-2")], open: true })), t);
  assert.deepEqual(page, ["u-ask", "a-t-1", "u-t-1"]);
  await until(() => streamed().length === 1);
  assert.deepEqual(streamed(), ["a-t-2"]);
});

test("a terminal that joins with the first of two calls still running: the page ends before it, and what came after it follows over the stream in its order", async (t) => {
  const { page, streamed } = await joined(await shimOf(t, standIn({ history: [typedOf("u-ask", "Run both"), callOf("t-1"), callOf("t-2"), resultOf("t-2")], open: true })), t);
  assert.deepEqual(page, ["u-ask"]);
  await until(() => streamed().length === 3);
  assert.deepEqual(streamed(), ["a-t-1", "a-t-2", "u-t-2"]);
});

test("a terminal that joins with two calls started together, the first done and the second still running: the page ends before both, so none is there without its result", async (t) => {
  const history = [typedOf("u-ask", "Run three"), callOf("t-0", "m-0"), resultOf("t-0"), callOf("t-1"), callOf("t-2"), resultOf("t-1")];
  const { page, streamed } = await joined(await shimOf(t, standIn({ history, open: true })), t);
  assert.deepEqual(page, ["u-ask", "a-t-0", "u-t-0"]);
  await until(() => streamed().length === 3);
  assert.deepEqual(streamed(), ["a-t-1", "a-t-2", "u-t-1"]);
});

test("a terminal that joins with calls that overlap in a chain: the page ends before the first of them", async (t) => {
  const history = [typedOf("u-ask", "Run four"), callOf("t-0"), resultOf("t-0"), callOf("t-1"), callOf("t-2"), resultOf("t-1"), callOf("t-3"), resultOf("t-2")];
  const { page, streamed } = await joined(await shimOf(t, standIn({ history, open: true })), t);
  assert.deepEqual(page, ["u-ask", "a-t-0", "u-t-0"]);
  await until(() => streamed().length === 5);
  assert.deepEqual(streamed(), ["a-t-1", "a-t-2", "u-t-1", "a-t-3", "u-t-2"]);
});

test("a terminal that joins while the run's first call runs: the page is empty, with nothing to go on from, and a stream from the start brings the call", async (t) => {
  const shim = await shimOf(t, standIn({ history: [callOf("t-1")], open: true }));
  for (const order of ["asc", "desc"]) {
    const { data, has_more, next_cursor, first_id, last_id } = await shim.events(`sort_order=${order}`);
    assert.deepEqual({ data, has_more, next_cursor, first_id, last_id }, { data: [], has_more: false, next_cursor: null, first_id: null, last_id: null }, order);
  }
  const { streamed } = await joined(shim, t);
  await until(() => streamed().length === 1);
  assert.deepEqual(streamed(), ["a-t-1"]);
});

test("a terminal that joins while a call runs, a message sent meanwhile: it is not on the page, and comes over the stream once, after the call", async (t) => {
  const shim = await shimOf(t, standIn({ history: [typedOf("u-ask", "Run the tests"), callOf("t-1")], open: true }));
  shim.hub.send({ message: typedOf("u-more", "and then the linter") });
  const { page, streamed } = await joined(shim, t);
  assert.deepEqual(page, ["u-ask"]);
  await until(() => streamed().length === 2);
  assert.deepEqual(streamed(), ["a-t-1", "u-more"]);
});

test("a terminal that joins while a call runs and reads pages of two: each event before the call once, in either order, and the older pages as ever", async (t) => {
  const history = [typedOf("u-ask", "Run it"), callOf("t-1", "m-1"), resultOf("t-1"), typedOf("u-2", "Again"), typedOf("u-3", "go"), callOf("t-2", "m-2"), typedOf("u-4", "and wait")];
  const { events } = await shimOf(t, standIn({ history, open: true }));
  const before = ["u-ask", "a-t-1", "u-t-1", "u-2", "u-3"];
  const uuids = (page) => page.data.map((event) => event.payload.uuid);
  for (const [order, wanted] of [["desc", before.toReversed()], ["asc", before]]) {
    const got = [];
    let cursor = "";
    do {
      const page = await events(`limit=2&sort_order=${order}${cursor}`);
      got.push(...uuids(page));
      assert.equal(page.has_more, got.length < wanted.length, order);
      cursor = page.next_cursor && `&cursor=${page.next_cursor}`;
    } while (cursor && got.length < 10);
    assert.deepEqual(got, wanted, order);
  }
  assert.deepEqual(uuids(await events("limit=2&sort_order=desc&cursor=4")), ["u-t-1", "a-t-1"]);
});

test("a call whose result never came here, once the model has answered: the page has it, as every call that is over", async (t) => {
  const answered = { type: "assistant", uuid: "a-2", message: { id: "m-2", role: "assistant", content: [{ type: "text", text: "Done." }] } };
  const { page } = await joined(await shimOf(t, standIn({ history: [callOf("t-1"), answered], open: true })), t);
  assert.deepEqual(page, ["a-t-1", "a-2"]);
  // With another call under way after it, and then the turn's end: every call is over.
  const shim = await shimOf(t, standIn({ history: [typedOf("u-ask", "Run it"), callOf("t-1"), callOf("t-2", "m-2")], open: true }));
  const uuids = async () => (await shim.events("sort_order=asc")).data.map((event) => event.payload.uuid);
  assert.deepEqual(await uuids(), ["u-ask", "a-t-1"]);
  shim.hub.send({ message: ended("r-1") });
  assert.deepEqual((await uuids()).slice(0, 4), ["u-ask", "a-t-1", "a-t-2", "r-1"]);
});

test("attached with no turn open: a call the history leaves with no result is drawn as interrupted only once the run reads idle", async (t) => {
  const { shim, events } = await shimOf(t, standIn({ history: [callOf("t-1")], open: false }));
  const read = async () => (await events("sort_order=asc")).data.map((event) => event.payload);
  assert.deepEqual((await read()).map((payload) => payload.type), ["assistant", "result"]);
  shim.rested();
  const said = await read();
  assert.deepEqual(said.map((payload) => payload.type), ["assistant", "result", "user", "result"]);
  assert.deepEqual(said[2].tool_result_meta, [{ id: "t-1", non_execution_kind: "cancelled" }]);
});

test("an effort picked in the TUI, which says it is set whatever the run answers: the shim says the run keeps its own", async (t) => {
  const { hub, post, events } = await shimOf(t);
  const settings = (given, id) => ({ type: "control_request", request_id: id, request: { subtype: "apply_flag_settings", settings: given } });
  await post(settings({ theme: "dark" }, "r-1"));
  await post(settings({ effortLevel: "high" }, "r-2"));
  assert.equal(hub.got.length, 2, "both asked of the run");
  assert.deepEqual((await events("sort_order=asc&cursor=6")).data.map((event) => event.payload.content), [EFFORT_KEPT]);
});

test("/cost: get_session_cost is answered under its own id with where to read the run's cost, and nothing of it reaches the run", async (t) => {
  const { hub, post, events } = await shimOf(t);
  assert.equal((await post({ type: "control_request", request_id: "r-cost", request: { subtype: "get_session_cost" } })).status, 200);
  assert.deepEqual(hub.got, []);
  const [answer] = (await events("sort_order=asc&cursor=6")).data;
  assert.deepEqual([answer.source, answer.payload.type, answer.payload.response], [
    "worker",
    "control_response",
    { subtype: "error", request_id: "r-cost", error: `agentrun: see the run's cost with \`agentrun runs get ${RUN}\`` },
  ]);
});

test("/cost leaves other control requests alone: a stop and another control request sent right after it still reach the run", async (t) => {
  const { hub, post } = await shimOf(t);
  await post({ type: "control_request", request_id: "r-cost", request: { subtype: "get_session_cost" } });
  const interrupt = { type: "control_request", request_id: "r-stop", request: { subtype: "interrupt" } };
  const other = { type: "control_request", request_id: "r-ctx", request: { subtype: "get_context_usage" } };
  assert.equal((await post(interrupt)).status, 200);
  assert.equal((await post(other)).status, 200);
  assert.deepEqual(hub.got, [{ event: interrupt }, { event: other }]);
});

test("the person left the session: `closed` says so once the TUI has said it and holds no stream; not while one is open, nor for its other presence words", async (t) => {
  const { call, shim } = await shimOf(t);
  let how;
  shim.closed.then((end) => (how = end));
  const presence = (body) => call("POST", `/v1/code/sessions/${SESSION}/client/presence`, { client_id: "c", ...body });
  const quiet = () => new Promise((resolve) => setTimeout(resolve, 400));
  const { res } = await call("GET", `/v1/code/sessions/${SESSION}/events/stream`, undefined, { stream: true });
  await presence({ clear: true });
  await quiet();
  assert.equal(how, undefined, "a stream is open: still there");
  res.destroy();
  await presence({ connected_at: new Date().toISOString() });
  await quiet();
  assert.equal(how, undefined, "a sign of life");
  assert.equal((await presence({ clear: true })).status, 200);
  await until(() => how);
  assert.deepEqual(how, { left: true });
});

test("the launch keeps what was written in its working folder: each file copied whole, never over one already there", async (t) => {
  const { shim } = await shimOf(t);
  const to = mkdtempSync(join(tmpdir(), "agentrun-claude-kept-"));
  t.after(() => rmSync(to, { recursive: true, force: true }));
  const launch = claudeLaunch(shim);
  t.after(launch.cleanup);
  assert.deepEqual(launch.keep(to), { saved: [], left: [] });
  for (const name of ["talk.txt", "notes", ".env"]) writeFileSync(join(launch.cwd, name), `new ${name}`);
  for (const name of ["talk.txt", "talk-2.txt", "notes"]) writeFileSync(join(to, name), "mine");
  const { saved, left } = launch.keep(to);
  assert.deepEqual([saved.sort(), left], [[".env", "notes-2", "talk-3.txt"], []]);
  assert.deepEqual(["talk.txt", "talk-2.txt", "notes", "talk-3.txt", "notes-2", ".env"].map((name) => readFileSync(join(to, name), "utf8")), ["mine", "mine", "mine", "new talk.txt", "new notes", "new .env"]);
  // A folder that takes no copy (here, none at all): each file is left, by its path.
  const none = launch.keep(join(to, "gone"));
  assert.deepEqual([none.saved, none.left.sort()], [[], [".env", "notes", "talk.txt"].map((name) => join(launch.cwd, name)).sort()]);
  // The program's folder gone or not to be read as the program ends: said, never thrown.
  rmSync(launch.cwd, { recursive: true });
  assert.deepEqual(launch.keep(to), { saved: [], left: [] });
  writeFileSync(launch.cwd, "no folder");
  assert.deepEqual(launch.keep(to), { saved: [], left: [launch.cwd] });
});

test("the launch: a throwaway config with onboarding done and its folder trusted, the dummy login in the env (no credentials file), the proxy and CA, nothing inherited of Claude's or Anthropic's", async (t) => {
  const { shim } = await shimOf(t);
  const given = { PATH: "/usr/bin", HOME: "/home/user", XDG_DATA_HOME: "/home/user/.local/share", XDG_STATE_HOME: "/home/user/.local/state", ANTHROPIC_API_KEY: "fake", ANTHROPIC_BASE_URL: "https://elsewhere", CLAUDE_CONFIG_DIR: "/home/user/.claude", CLAUDECODE: "1", CLAUDE_CODE_USE_BEDROCK: "1", https_proxy: "http://corp:3128", ALL_PROXY: "socks5://corp", NO_PROXY: "anthropic.com", NODE_EXTRA_CA_CERTS: "/corp.pem", NODE_OPTIONS: "--require /x.js", BUN_OPTIONS: "--preload /x.ts", DISABLE_TELEMETRY: "1", AGENTRUN_API_KEY: "ar-key", AGENTRUN_TOKEN: "ar-token", Anthropic_Api_Key: "fake", Bun_Options: "--preload /x.ts", agentrun_token: "ar-token" };
  const launch = claudeLaunch(shim, { env: given });
  t.after(launch.cleanup);
  assert.deepEqual(launch.args, ["--cloud", SESSION]);
  const env = launch.env;
  // The model: the shim's, in the spelling its init then changes; none known, none named, the person's own never.
  const { shim: fresh } = await shimOf(t, standIn({ history: [], open: false }));
  const none = claudeLaunch(fresh, { env: { ...given, ANTHROPIC_MODEL: "claude-x-9" } });
  none.cleanup();
  assert.deepEqual([env.ANTHROPIC_MODEL, none.env.ANTHROPIC_MODEL], ["claude-opus-5-5[1m]", undefined]);
  assert.deepEqual([env.PATH, env.HOME], ["/usr/bin", "/home/user"]);
  for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CLAUDECODE", "CLAUDE_CODE_USE_BEDROCK", "ALL_PROXY", "NODE_OPTIONS", "BUN_OPTIONS", "DISABLE_TELEMETRY", "AGENTRUN_API_KEY", "AGENTRUN_TOKEN", "Anthropic_Api_Key", "Bun_Options", "agentrun_token"]) assert.equal(env[key], undefined, key);
  for (const key of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) assert.equal(env[key], shim.proxyUrl, key);
  assert.deepEqual([env.NO_PROXY, env.no_proxy, env.NODE_EXTRA_CA_CERTS], ["", "", join(launch.dir, "ca.pem")]);
  for (const [key, folder] of [["XDG_DATA_HOME", "data"], ["XDG_STATE_HOME", "state"], ["XDG_CACHE_HOME", "cache"], ["TMPDIR", "tmp"], ["TMP", "tmp"], ["TEMP", "tmp"]]) assert.equal(env[key], join(launch.dir, folder), key);
  assert.equal(readFileSync(env.NODE_EXTRA_CA_CERTS, "utf8"), shim.caPem);
  assert.ok(!readFileSync(env.NODE_EXTRA_CA_CERTS, "utf8").includes("PRIVATE KEY"));
  if (process.platform !== "win32") for (const path of [launch.dir, env.CLAUDE_CONFIG_DIR, env.NODE_EXTRA_CA_CERTS, join(env.CLAUDE_CONFIG_DIR, ".claude.json"), join(env.CLAUDE_CONFIG_DIR, "settings.json")]) assert.equal(statSync(path).mode & 0o777, path.endsWith("json") || path.endsWith("pem") ? 0o600 : 0o700, path);
  assert.match(env.CLAUDE_CODE_OAUTH_TOKEN, /^sk-ant-oat01-/);
  assert.equal(env.DISABLE_AUTOUPDATER, "1");
  assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, undefined, "it stops --cloud");
  assert.notEqual(env.CLAUDE_CONFIG_DIR, "/home/user/.claude");
  const state = JSON.parse(readFileSync(join(env.CLAUDE_CONFIG_DIR, ".claude.json"), "utf8"));
  assert.equal(state.hasCompletedOnboarding, true);
  assert.equal(state.projects[launch.cwd].hasTrustDialogAccepted, true);
  assert.ok(state.oauthAccount.organizationUuid);
  assert.ok(!existsSync(join(env.CLAUDE_CONFIG_DIR, ".credentials.json")));
  assert.equal(JSON.parse(readFileSync(join(env.CLAUDE_CONFIG_DIR, "settings.json"), "utf8")).disableDeepLinkRegistration, "disable");
  launch.cleanup();
  assert.ok(!existsSync(launch.dir));
  // The run's effort, which the footer names: one the program knows alone, and never the person's own.
  const effortOf = (effort) => {
    const made = claudeLaunch(shim, { env: { ...given, CLAUDE_CODE_EFFORT_LEVEL: "max" }, effort });
    made.cleanup();
    return made.env.CLAUDE_CODE_EFFORT_LEVEL;
  };
  const known = ["low", "medium", "high", "xhigh", "max"];
  assert.deepEqual(known.map(effortOf), known);
  assert.deepEqual([undefined, null, "", "minimal", "Low", 2].map(effortOf), Array(6).fill(undefined));
});

test("the launch keeps how the person's own Claude Code looks and types, and nothing else of its settings", async (t) => {
  const { shim } = await shimOf(t);
  const home = mkdtempSync(join(tmpdir(), "agentrun-claude-own-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const launched = (files, env = { HOME: home }, slug = "sea") => {
    rmSync(home, { recursive: true, force: true });
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(home, path)), { recursive: true });
      writeFileSync(join(home, path), typeof content === "string" ? content : JSON.stringify(content));
    }
    const launch = claudeLaunch(shim, { env });
    const made = (path) => {
      const at = join(launch.env.CLAUDE_CONFIG_DIR, path);
      return existsSync(at) ? readFileSync(at, "utf8") : undefined;
    };
    const { disableDeepLinkRegistration, autoUpdates, ...settings } = JSON.parse(made("settings.json"));
    const kept = { settings, copyOnSelect: JSON.parse(made(".claude.json")).copyOnSelect, keys: made("keybindings.json"), theme: made(`themes/${slug}.json`) };
    launch.cleanup();
    assert.deepEqual([disableDeepLinkRegistration, autoUpdates], ["disable", false]);
    return kept;
  };
  const look = { theme: "custom:sea", editorMode: "vim", vimInsertModeRemaps: { jj: "<Esc>" }, axScreenReader: true, timeFormat: "%H:%M" };
  const rest = { hooks: { SessionStart: [] }, statusLine: { type: "command", command: "x" }, env: { A: "1" }, model: "m", permissions: {}, tui: "default", autoUpdates: true, disableDeepLinkRegistration: "no" };
  const files = { ".claude/settings.json": { ...look, ...rest }, ".claude.json": { copyOnSelect: false, theme: "light", oauthAccount: { emailAddress: "a@b.c" } }, ".claude/keybindings.json": '{"bindings":[]}', ".claude/themes/sea.json": '{"base":"light"}', ".claude/themes/other.json": "{}" };
  assert.deepEqual(launched(files), { settings: look, copyOnSelect: false, keys: '{"bindings":[]}', theme: '{"base":"light"}' });
  // Its own config folder, .claude.json in it too; a theme an older version kept there.
  assert.deepEqual(launched({ "own/.claude.json": { theme: "light", copyOnSelect: false } }, { HOME: home, CLAUDE_CONFIG_DIR: join(home, "own") }), { settings: { theme: "light" }, copyOnSelect: false, keys: undefined, theme: undefined });
  // None of their own, files that don't parse, and values of another type (Claude Code stops at a dialog for one): the
  // terminal's own light or dark.
  const none = { settings: { theme: "auto" }, copyOnSelect: undefined, keys: undefined, theme: undefined };
  assert.deepEqual(launched({}), none);
  assert.deepEqual(launched({ ".claude/settings.json": '{"theme":', ".claude.json": "null", ".claude/keybindings.json": "{" }), none);
  assert.deepEqual(launched({ ".claude/settings.json": { theme: 5, editorMode: true, verbose: "yes", vimInsertModeRemaps: { jj: 5 } }, ".claude.json": { copyOnSelect: "no" } }), none);
  for (const vimInsertModeRemaps of [5, true, "<Esc>", ["<Esc>"], null]) assert.deepEqual(launched({ ".claude/settings.json": { vimInsertModeRemaps } }), none, JSON.stringify(vimInsertModeRemaps));
  // One remap the program doesn't support takes none of the others with it.
  assert.deepEqual(launched({ ".claude/settings.json": { vimInsertModeRemaps: { jj: "<Esc>", jk: "<Tab>", kk: 5 } } }), { ...none, settings: { theme: "auto", vimInsertModeRemaps: { jj: "<Esc>" } } });
  // Any file's name is a theme's, in any script, as in Claude Code.
  const slug = "海 の.v2";
  assert.deepEqual(launched({ ".claude/settings.json": { theme: `custom:${slug}` }, [`.claude/themes/${slug}.json`]: '{"base":"light"}' }, undefined, slug), { ...none, settings: { theme: `custom:${slug}` }, theme: '{"base":"light"}' });
  // A theme's name is a file's in their themes folder, never a path out of it.
  assert.deepEqual(launched({ ".claude/settings.json": { theme: "custom:../sea" }, ".claude/sea.json": "{}" }), { ...none, settings: { theme: "custom:../sea" } });
});

// The pinned TUI, unmodified, through the shim: history drawn, a typed turn sent as a `user` event, the run's live messages
// drawn (the renamed host tool as Bash(...)), a refusal's words and `/clear`'s shown, and Esc sent as an interrupt. In
// `unshare -rn`: no network but loopback, so nothing can leave the machine.
const PINNED = (() => {
  if (process.env.AGENTRUN_CLAUDE_AGENT_EXECUTABLE) return process.env.AGENTRUN_CLAUDE_AGENT_EXECUTABLE;
  // Up from this package to the filesystem's root, on any platform: a root is its own dirname.
  for (let dir = fileURLToPath(new URL("../", import.meta.url)); ; dir = dirname(dir)) {
    const bin = join(dir, "node_modules", "@anthropic-ai", `claude-agent-sdk-${process.platform}-${process.arch}`, "claude");
    if (existsSync(bin)) return bin;
    if (dirname(dir) === dir) return undefined;
  }
})();
const has = (command, args) => spawnSync(command, args, { stdio: "ignore" }).status === 0;
const CONTRACT_SKIP = process.platform !== "linux" ? "the netns contract runs on Linux" : !PINNED ? "no pinned Claude Code binary (the SDK's platform package)" : !has("tmux", ["-V"]) ? "no tmux on this machine" : !has("unshare", ["-rn", "true"]) ? "unshare -rn is not allowed here (no unprivileged user namespaces)" : !has("unshare", ["-rn", "ip", "link", "set", "lo", "up"]) ? "no ip command to bring loopback up" : false;

test("the pinned TUI through the shim, loopback only: history, a turn, live messages, a message the run refused after it had it, a turn typed in a pause with a slow wake, a refusal, /clear, Esc, and a call Esc cut drawn as interrupted", { skip: CONTRACT_SKIP, timeout: 120_000 }, () => {
  const steps = [
    ["wait", "please run the tests", 40_000],
    ["wait", "Bash\\(npm test\\)"],
    // The header drawn again, with the run's folder: a moment after the history, never missing.
    ["wait", " /workspace *\\n"],
    ["wait", "low · /effort"],
    ["sleep", 1500],
    ["cap", "history"],
    // An effort picked in the TUI changes nothing of the run's, and the shim says so.
    ["type", "/effort high"],
    ["sleep", 800],
    ["key", "Enter"],
    ["wait", "not changed: this run keeps the effort it was started with"],
    ["type", "hello from the tui"],
    ["key", "Enter"],
    ["wait", "All 12 tests pass[\\s\\S]*All 12 tests pass"],
    ["sleep", 1000],
    ["cap", "turn"],
    ["withdraw", "hello from the tui"],
    ["wait", "agentrun: your message \"hello from the tui\": a stop came first \\(stand-in\\)"],
    ["pause", 4_000],
    ["wait", "paused after 10 minutes"],
    ["type", "hello after the pause"],
    ["key", "Enter"],
    ["wait", "still waking"],
    ["wait", "still waking[\\s\\S]*All 12 tests pass"],
    ["sleep", 1000],
    ["cap", "woken"],
    ["type", "please refuse this one"],
    ["key", "Enter"],
    ["wait", "the run refused this turn"],
    ["type", "/clear"],
    ["sleep", 800],
    ["key", "Enter"],
    ["wait", "a new conversation is a new run"],
    ["type", "another turn"],
    ["key", "Enter"],
    ["sleep", 300],
    ["key", "Escape"],
    ["sleep", 2000],
    ["cap", "end"],
    ["type", "one to cut short"],
    ["key", "Enter"],
    ["wait", "one to cut short[\\s\\S]*Bash\\(npm test\\)"],
    ["sleep", 500],
    ["key", "Escape"],
    ["sleep", 1000],
    ["cap", "stopped"],
    ["rested"],
    ["wait", "one to cut short[\\s\\S]*Bash\\(npm test\\)\\s*\\n\\s*⎿\\s+Interrupted"],
    ["type", "after the cut"],
    ["key", "Enter"],
    ["wait", "after the cut[\\s\\S]*Bash\\(npm test\\)"],
    ["sleep", 1500],
    // A turn holds at its call and takes the next message typed: the answer names it.
    ["type", "one to hold at its call"],
    ["key", "Enter"],
    ["wait", "one to hold at its call[\\s\\S]*Bash\\(npm test\\)"],
    ["type", "typed while it works"],
    ["key", "Enter"],
    ["wait", "one to hold at its call[\\s\\S]*All 12 tests pass"],
    ["sleep", 1500],
    ["cap", "taken"],
    ["key", "C-c"],
    ["sleep", 300],
    ["key", "C-c"],
    ["sleep", 1500],
  ];
  // A HOME of the test's own, which the TUI must leave as it found it (no claude-cli:// handler registered there).
  // And a TMPDIR, where nothing of the TUI's may land outside its launch folder.
  const home = scratch();
  const tmp = scratch();
  const ran = spawnSync("unshare", ["-rn", process.execPath, fileURLToPath(new URL("./claude-shim-tui.mjs", import.meta.url)), PINNED, scratch(), JSON.stringify(steps), JSON.stringify({ holdMs: 1_000, effort: "low" })], { encoding: "utf8", timeout: 110_000, env: { ...process.env, HOME: home, TMPDIR: tmp } });
  const out = JSON.parse(ran.stdout.trim().split("\n").at(-1) || "{}");
  assert.equal(out.failed, undefined, `${out.failed}\n${out.caps?.failed ?? ran.stderr}`);
  assert.match(out.caps.history, /❯ please run the tests/);
  // The header: the run's model and the box's folder (the shim's init), never the TUI's default or this machine's folder.
  assert.match(out.caps.history, /Opus 5\.5 · /);
  assert.match(out.caps.history, /^[^\n]* \/workspace *$/m);
  assert.doesNotMatch(out.caps.history, /agentrun-claude-/);
  assert.match(out.caps.history, /● Bash\(npm test\)\s*\n\s*⎿\s+PASS 12 tests/);
  assert.match(out.caps.history, /● Update\(\/workspace\/a\.ts\)\s*\n\s*⎿\s+Added 2 lines, removed 2 lines/, "a file edit is drawn, its changes counted");
  assert.match(out.caps.history, /\n\s*1\s+-\s*a\b[\s\S]*\n\s*1\s+\+\s*b\b[\s\S]*\n\s*3\s+-\s*c\b[\s\S]*\n\s*3\s+\+\s*d\b/, "and its lines numbered");
  assert.match(out.caps.history, /● Web Search\("capital of Norway"\)\s*\n\s*⎿\s+Did 1 search/, "a search is drawn with its words");
  assert.match(out.caps.history, /● web_save\(url: "https:\/\/a\.test\/a\.png"\)\s*\n\s*⎿\s+Error: no room for it/, "a refused call of a tool the program has none of its own for says why");
  assert.match(out.caps.turn, /❯ hello from the tui/);
  assert.match(out.caps.turn, /Conversation summarised\./);
  assert.equal(out.caps.turn.match(/❯ hello from the tui/g).length, 1, "the prompt once: never echoed under another uuid");
  assert.equal(out.caps.woken.match(/❯ hello after the pause/g).length, 1, "typed in the pause: once");
  assert.doesNotMatch(out.caps.woken, /Couldn't send|unresponsive/);
  assert.match(out.caps.end, /Couldn't send your message.{1,3}agentrun: the run refused this turn \(stand-in\)/);
  // `/clear` refused in words, and the TUI's view kept (answered 200, the TUI would wipe it).
  assert.match(out.caps.end, /Couldn't send your message.{1,3}agentrun: a new conversation is a new run/);
  assert.match(out.caps.end, /❯ please run the tests/);
  const users = out.got.filter((frame) => frame.event?.type === "user").map((frame) => frame.event.message.content);
  assert.deepEqual(users, ["hello from the tui", "hello after the pause", "please refuse this one", "another turn", "one to cut short", "after the cut", "one to hold at its call", "typed while it works"]);
  assert.doesNotMatch(out.caps.stopped, /Interrupted/, "not before the run reads idle");
  assert.match(out.caps.taken, /❯ one to hold at its call[\s\S]*❯ typed while it works[\s\S]*All 12 tests pass/, "drawn above the answer that took it, not under it");
  assert.equal(out.caps.taken.match(/❯ typed while it works/g).length, 1, "once");
  assert.ok(out.got.some((frame) => frame.event?.type === "control_request" && frame.event.request.subtype === "interrupt"), "Esc sent an interrupt");
  assert.deepEqual(out.closed, { left: true }, "two Ctrl-C: the person left");
  // On a Linux desktop the TUI asks `gsettings` whether the person wants less animation, and that program keeps this cache.
  const desktop = [".cache", ".cache/dconf", ".cache/dconf/user"];
  assert.deepEqual(readdirSync(home, { recursive: true }).filter((path) => !desktop.includes(path)), [], "the TUI wrote to its HOME");
  assert.deepEqual(readdirSync(tmp), [], "nothing left in its temp folder: the TUI's files were in its launch folder, removed once it had exited");
});

test("the pinned TUI opened after an answer was stopped: what was written of it and Interrupted stand under its message, above the next one", { skip: CONTRACT_SKIP, timeout: 60_000 }, () => {
  const stopped = { asked: "tell me the story", text: "The keeper climbed the stairs at dusk.", after: "what happened next" };
  const steps = [["wait", "what happened next", 30_000], ["sleep", 1500], ["cap", "joined"]];
  const ran = spawnSync("unshare", ["-rn", process.execPath, fileURLToPath(new URL("./claude-shim-tui.mjs", import.meta.url)), PINNED, scratch(), JSON.stringify(steps), JSON.stringify({ stopped })], { encoding: "utf8", timeout: 55_000, env: { ...process.env, HOME: scratch(), TMPDIR: scratch() } });
  const out = JSON.parse(ran.stdout.trim().split("\n").at(-1) || "{}");
  assert.equal(out.failed, undefined, `${out.failed}\n${out.caps?.failed ?? ran.stderr}`);
  assert.match(out.caps.joined, /❯ tell me the story\s*\n\s*● The keeper climbed the stairs at dusk\.\s*\n\s*[∷⎿]\s*Interrupted[\s\S]*❯ what happened next/);
});

test("the pinned TUI whose answer is stopped from elsewhere: the next message typed stands above its own answer alone, with nothing of the stopped one between", { skip: CONTRACT_SKIP, timeout: 60_000 }, () => {
  const elsewhere = { asked: "tell me the story", text: "The keeper climbed the stairs at dusk.\nHe carried", answer: "She reached the lamp." };
  const steps = [["wait", "The keeper climbed", 30_000], ["stop"], ["wait", "stopped from outside"], ["sleep", 500], ["type", "what happened next"], ["sleep", 500], ["key", "Enter"], ["wait", "She reached the lamp"], ["sleep", 1500], ["cap", "next"]];
  const ran = spawnSync("unshare", ["-rn", process.execPath, fileURLToPath(new URL("./claude-shim-tui.mjs", import.meta.url)), PINNED, scratch(), JSON.stringify(steps), JSON.stringify({ elsewhere })], { encoding: "utf8", timeout: 55_000, env: { ...process.env, HOME: scratch(), TMPDIR: scratch() } });
  const out = JSON.parse(ran.stdout.trim().split("\n").at(-1) || "{}");
  assert.equal(out.failed, undefined, `${out.failed}\n${out.caps?.failed ?? ran.stderr}`);
  assert.match(out.caps.next, /stopped from outside[\s\S]*❯ what happened next\s*\n\s*● She reached the lamp\./);
});

test("the pinned TUI joined while a call runs: the call is drawn at work, and Esc is sent on to the run", { skip: CONTRACT_SKIP, timeout: 60_000 }, () => {
  const steps = [["wait", "Bash\\(npm test\\)[\\s\\S]*esc to interrupt", 30_000], ["cap", "joined"], ["key", "Escape"], ["wait", "Bash\\(npm test\\)\\s*\\n\\s*⎿\\s+Waiting"], ["rested"], ["wait", "Bash\\(npm test\\)\\s*\\n\\s*⎿\\s+Interrupted"], ["cap", "stopped"]];
  const ran = spawnSync("unshare", ["-rn", process.execPath, fileURLToPath(new URL("./claude-shim-tui.mjs", import.meta.url)), PINNED, scratch(), JSON.stringify(steps), JSON.stringify({ running: true })], { encoding: "utf8", timeout: 55_000, env: { ...process.env, HOME: scratch(), TMPDIR: scratch() } });
  const out = JSON.parse(ran.stdout.trim().split("\n").at(-1) || "{}");
  const interrupts = (out.got ?? []).filter((frame) => frame.event?.type === "control_request" && frame.event.request.subtype === "interrupt");
  assert.equal(interrupts.length, 1, `Esc sent one stop\n${out.caps?.joined ?? ran.stderr}`);
  assert.equal(out.failed, undefined, `${out.failed}\n${out.caps?.failed}`);
  assert.match(out.caps.joined, /Bash\(npm test\)\s*\n\s*⎿\s+Running/);
  assert.equal(out.caps.joined.match(/Bash\(npm test\)/g).length, 1, "the call once");
});

test("the pinned TUI, Esc twice while the stopped turn is still ending and a message waits behind it: both reach the run, and the message is drawn under what was stopped", { skip: CONTRACT_SKIP, timeout: 120_000 }, async (t) => {
  for (const writes of [undefined, "Half of an answer.\n\nThe other"]) await t.test(writes ? "in the middle of an answer" : "at a call", () => {
    const steps = [
      ["wait", "please run the tests", 40_000],
      ["sleep", 1500],
      ["type", "one to cut short"],
      ["key", "Enter"],
      ["wait", `one to cut short[\\s\\S]*${writes ? "Half of an answer" : "Bash\\(npm test\\)"}`],
      ["sleep", 500],
      ["type", "the one behind it"],
      ["key", "Enter"],
      ["sleep", 1000],
      ["key", "Escape"],
      ["sleep", 400],
      ["key", "Escape"],
      ["sleep", 3000],
      ["rested"],
      ["wait", "Interrupted"],
      ["sleep", 500],
      ["cap", "end"],
      ["key", "C-c"],
      ["sleep", 300],
      ["key", "C-c"],
      ["sleep", 1000],
    ];
    const ran = spawnSync("unshare", ["-rn", process.execPath, fileURLToPath(new URL("./claude-shim-tui.mjs", import.meta.url)), PINNED, scratch(), JSON.stringify(steps), JSON.stringify({ endsMs: 2_000, writes })], { encoding: "utf8", timeout: 55_000, env: { ...process.env, HOME: scratch(), TMPDIR: scratch() } });
    const out = JSON.parse(ran.stdout.trim().split("\n").at(-1) || "{}");
    assert.equal(out.failed, undefined, `${out.failed}\n${out.caps?.failed ?? ran.stderr}`);
    const sent = out.got.flatMap(({ event }) => (event?.type === "user" ? [event.message.content] : event?.request?.subtype === "interrupt" ? ["Esc"] : []));
    assert.deepEqual(sent, ["one to cut short", "the one behind it", "Esc", "Esc"], out.caps.end);
    assert.equal(out.caps.end.match(/❯ the one behind it/g)?.length, 1, `once\n${out.caps.end}`);
    assert.doesNotMatch(out.caps.end, /esc to interrupt/, "at rest once both have ended");
    assert.match(out.caps.end, writes ? /❯ one to cut short\s+● Half of an answer\.\s+The other\s+\S+\s+Interrupted[^\n]*\s+❯ the one behind it/ : /Bash\(npm test\)\s+⎿\s+Interrupted[^\n]*\s+❯ the one behind it/, out.caps.end);
  });
});

test("the pinned TUI, an Esc the run refuses: its words are shown, and the next Esc reaches the run and stops the turn", { skip: CONTRACT_SKIP, timeout: 60_000 }, () => {
  const steps = [
    ["wait", "please run the tests", 40_000],
    ["sleep", 1500],
    ["type", "one to cut short"],
    ["key", "Enter"],
    ["wait", "one to cut short[\\s\\S]*Bash\\(npm test\\)"],
    ["sleep", 500],
    ["key", "Escape"],
    ["wait", "stop it again"],
    ["wait", "esc to interrupt"],
    ["key", "Escape"],
    ["sleep", 1500],
    ["rested"],
    ["wait", "Interrupted"],
    ["sleep", 500],
    ["cap", "end"],
    ["key", "C-c"],
    ["sleep", 300],
    ["key", "C-c"],
    ["sleep", 1000],
  ];
  const ran = spawnSync("unshare", ["-rn", process.execPath, fileURLToPath(new URL("./claude-shim-tui.mjs", import.meta.url)), PINNED, scratch(), JSON.stringify(steps), JSON.stringify({ endsMs: 300, refuses: 1 })], { encoding: "utf8", timeout: 55_000, env: { ...process.env, HOME: scratch(), TMPDIR: scratch() } });
  const out = JSON.parse(ran.stdout.trim().split("\n").at(-1) || "{}");
  assert.equal(out.failed, undefined, `${out.failed}\n${out.caps?.failed ?? ran.stderr}`);
  const sent = out.got.flatMap(({ event }) => (event?.type === "user" ? [event.message.content] : event?.request?.subtype === "interrupt" ? ["Esc"] : []));
  assert.deepEqual(sent, ["one to cut short", "Esc", "Esc"], out.caps.end);
  assert.equal(out.caps.end.match(/stop it again/g)?.length, 1, out.caps.end);
  assert.doesNotMatch(out.caps.end, /esc to interrupt/, "at rest once the turn has ended");
});

test("the pinned TUI at a question with several choices: its own picker takes the picks and words of the person's own, and they reach the run as its answer, each whole", { skip: CONTRACT_SKIP, timeout: 60_000 }, () => {
  const asks = [{ question: "Which checks?", header: "Checks", multiSelect: true, options: [{ label: "Types", description: "Fast" }, { label: "Tests, all of them" }, { label: "Lint" }] }];
  const press = (...keys) => keys.flatMap((key) => [["key", key], ["sleep", 300]]);
  const steps = [["wait", "please run the tests", 30_000], ["sleep", 1500], ["ask"], ["wait", "Tests, all of them[\\s\\S]*esc to cancel"], ["sleep", 500], ["cap", "asked"], ...press("Space", "Down", "Space", "Down", "Down"), ["type", "one, \"more\""], ["sleep", 300], ...press("Down", "Enter"), ["answered"], ["cap", "answered"]];
  const ran = spawnSync("unshare", ["-rn", process.execPath, fileURLToPath(new URL("./claude-shim-tui.mjs", import.meta.url)), PINNED, scratch(), JSON.stringify(steps), JSON.stringify({ asks, redialMs: 100, awayMs: 200 })], { encoding: "utf8", timeout: 55_000, env: { ...process.env, HOME: scratch(), TMPDIR: scratch() } });
  const out = JSON.parse(ran.stdout.trim().split("\n").at(-1) || "{}");
  assert.equal(out.failed, undefined, `${out.failed}\n${out.caps?.failed ?? ran.stderr}`);
  assert.match(out.caps.asked, /1\. \[ \] Types\s+Fast/);
  assert.doesNotMatch(out.caps.asked, /the run asks you/);
  assert.deepEqual(out.posts, [{ answers: [{ question: 0, picked: ["Types", "Tests, all of them"], text: 'one, "more"' }] }]);
  assert.doesNotMatch(out.caps.answered, /\[.\] Types/, "the picker is gone");
});

const SLOW_SKIP = CONTRACT_SKIP || (has("strace", ["-V"]) ? false : "no strace on this machine");

test("the pinned TUI's header names the run's folder when this machine is slow to look the path up", { skip: SLOW_SKIP, timeout: 60_000 }, () => {
  const dir = scratch();
  const slow = join(dir, "claude");
  const lookups = "statx,newfstatat,stat,lstat";
  writeFileSync(slow, `#!/bin/sh\nexec strace -f -o /dev/null -P /workspace -e trace=${lookups} -e inject=${lookups}:delay_enter=500000 '${PINNED}' "$@"\n`, { mode: 0o755 });
  const steps = [["wait", "please run the tests", 30_000], ["sleep", 3000], ["cap", "history"]];
  const ran = spawnSync("unshare", ["-rn", process.execPath, fileURLToPath(new URL("./claude-shim-tui.mjs", import.meta.url)), slow, scratch(), JSON.stringify(steps)], { encoding: "utf8", timeout: 55_000, env: { ...process.env, HOME: scratch(), TMPDIR: scratch() } });
  const out = JSON.parse(ran.stdout.trim().split("\n").at(-1) || "{}");
  assert.equal(out.failed, undefined, `${out.failed}\n${out.caps?.failed ?? ran.stderr}`);
  assert.match(out.caps.history, /Opus 5\.5 · /);
  assert.match(out.caps.history, /^[^\n]* \/workspace *$/m);
  assert.doesNotMatch(out.caps.history, /agentrun-claude-/);
  assert.equal(out.caps.history.match(/❯ please run the tests/g).length, 1, "the history once");
});

test("a notice from the run (a system informational message) is drawn as a notice, never as a typed prompt; no other system message is shown", async (t) => {
  const hub = standIn();
  const { events } = await shimOf(t, hub);
  hub.send({ message: { type: "system", subtype: "informational", level: "info", content: "Background process 1 ended: exited with code 1.", uuid: "n1", session_id: "s" } });
  hub.send({ message: { type: "system", subtype: "init", cwd: "/x", uuid: "n2", session_id: "s" } });
  hub.send({ message: { type: "user", message: { role: "user", content: "typed" }, uuid: "u1", session_id: "s", parent_tool_use_id: null } });
  await new Promise((resolve) => setImmediate(resolve));
  const shown = (await events("sort_order=asc")).data.filter((event) => ["n1", "n2", "u1"].includes(event.payload.uuid));
  assert.deepEqual(shown.map((event) => [event.payload.uuid, event.event_type, event.payload.subtype, event.source]), [["n1", "system", "informational", "worker"], ["u1", "user", undefined, "client"]]);
  assert.equal(shown[0].payload.content, "Background process 1 ended: exited with code 1.");
});

/** What the TUI's request to stop a background command (`x` in its list) is refused with. */
const refusalOf = async ({ post, events }) => {
  await post({ type: "control_request", request_id: "r-x", request: { subtype: "stop_task", task_id: "1" } });
  return (await events("limit=500&sort_order=asc")).data.find(({ payload }) => payload.response?.request_id === "r-x")?.payload.response.error;
};

test("a run paused with nothing to do: the TUI stays, nothing dials by itself, and a turn typed or a message's wake dials again, the typed one asking to wake", async (t) => {
  const hub = standIn();
  const asked = [];
  const attach = hub.attach;
  hub.attach = async (options) => (asked.push(options.wake), attach());
  const { shim, post, events } = await shimOf(t, hub);
  const pause = () => hub.sockets.at(-1).close(1000, "the run is paused");
  pause();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(asked, [false], "no dial while paused");
  assert.equal(shim.paused, true);
  assert.match(JSON.stringify(await events()), /paused after 10 minutes/);
  assert.match(await refusalOf({ post, events }), /^agentrun: this works once the run goes on: the run is paused after 10 minutes/);
  // A message woke it (the watch's read).
  shim.woken();
  await until(() => !shim.paused);
  assert.deepEqual(asked, [false, false]);
  pause();
  await until(() => shim.paused);
  const answered = post({ type: "user", uuid: "typed-1", message: { role: "user", content: "go on" } });
  await until(() => hub.got.length > 0);
  hub.send({ ack: hub.got[0].ack });
  assert.equal((await answered).status, 200);
  assert.deepEqual(asked, [false, false, true]);
});

test("Esc alone leaves a paused run asleep", async (t) => {
  const made = await shimOf(t);
  made.hub.sockets.at(-1).close(1000, "the run is paused");
  await until(() => made.shim.paused);
  await pressEsc(made, "esc");
  const [answer] = (await made.events()).data;
  assert.equal(answer.payload.response.subtype, "error");
  assert.equal(made.hub.attaches, 1);
  assert.equal(made.shim.paused, true);
});

for (const { name, before, stops, after = [], late = false, cut = false } of [
  { name: "one turn", before: ["one"], stops: 1 },
  { name: "another turn after Esc", before: ["one"], stops: 1, after: ["two"] },
  { name: "another turn before Esc", before: ["one", "two"], stops: 1 },
  { name: "two turns and two Escs", before: ["one", "two"], stops: 2 },
  { name: "a turn already answered after holdMs", before: ["one"], stops: 1, late: true },
  { name: "a cut line", before: ["one", "two"], stops: 1, after: ["three"], cut: true },
]) test(`Esc while waiting for the run: ${name}`, async (t) => {
  const hub = standIn();
  const attach = hub.attach;
  const back = Promise.withResolvers();
  hub.attach = async () => {
    if (hub.attaches) await back.promise;
    return attach();
  };
  const made = await shimOf(t, hub, { holdMs: late ? 20 : 5_000 });
  const { shim, post, events } = made;
  if (cut) hub.drop(1006);
  else hub.sockets.at(-1).close(1000, "the run is paused");
  await until(() => cut ? hub.sockets[0].readyState === 3 : shim.paused);
  const replies = [];
  const type = async (uuid) => {
    replies.push(post(userSaid(uuid, uuid)));
    await until(() => shim.unsent.includes(uuid));
  };
  for (const uuid of before) await type(uuid);
  if (late) assert.equal((await replies[0]).status, 200);
  const ids = Array.from({ length: stops }, (_, i) => `esc-${i}`);
  for (const id of ids) await pressEsc(made, id);
  const words = "agentrun: your message was not sent: you stopped it before the run was back";
  const shown = (await events("limit=500&sort_order=asc")).data.map((event) => event.payload);
  const waiting = shim.unsent;
  for (const uuid of after) await type(uuid);
  const sent = [...before.slice(stops), ...after];
  const { history } = hub;
  hub.history = undefined;
  back.resolve();
  await until(() => hub.attaches === 2);
  hub.send(history);
  await until(() => shim.unsent.length === 0);
  for (const { ack } of hub.got) hub.send({ ack });
  await Promise.all(replies);
  assert.deepEqual(hub.got.map(({ event }) => event), sent.map((uuid) => userSaid(uuid, uuid)));
  assert.deepEqual(shown.filter((p) => p.type === "control_response").map((p) => p.response), ids.map((request_id) => ({ subtype: "success", request_id })));
  assert.deepEqual(waiting, before.slice(stops));
  if (!late) for (const reply of replies.slice(0, stops)) {
    const { status, json } = await reply;
    assert.deepEqual([status, json.error.message], [422, words]);
  }
  if (late) assert.equal(shown.at(-1).type, "result");
  for (const reply of replies.slice(stops)) assert.equal((await reply).status, 200);
  assert.equal((await events()).data.filter(({ payload }) => payload.content === words).length, late ? 1 : 0);
});

const PAUSED = "agentrun: the run is paused after 10 minutes with nothing to do. A message wakes it. So does your next message here.";

test("a stale wake while the run is still paused says nothing and waits for the next wake", async (t) => {
  const { shim, run, notices } = await sessionLost(t, { paused: true });
  run.leave(1000, "the run is paused");
  await until(() => shim.paused);
  shim.woken();
  await until(() => run.dials >= 2);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(run.dials, 2);
  assert.equal(shim.paused, true);
  assert.deepEqual(await notices(), [PAUSED]);

  run.now = {};
  run.back();
  shim.woken();
  await until(() => !shim.paused);
  assert.deepEqual(run.wakes, [false, false, false]);
  assert.deepEqual(await notices(), [PAUSED]);
});

test("one wake from elsewhere retries quietly until the session is back without asking to wake", async (t) => {
  const { shim, run, notices } = await sessionLost(t, {}, {
    state: async () => {
      if (run.dials === 4) run.back(); // The first attach and three missing sessions.
      return {};
    },
  });
  run.leave(1000, "the run is paused");
  await until(() => shim.paused);
  shim.woken();
  await until(() => !shim.paused);
  assert.deepEqual(run.wakes, [false, false, false, false, false]);
  assert.deepEqual(await notices(), [PAUSED]);
});

test("a wake that takes longer than the TUI waits: the turns typed are answered before that, said to go in once the run is back, and go in once and in order; one refused then is said", async (t) => {
  const hub = standIn();
  const attach = hub.attach;
  let back;
  hub.attach = async ({ wake }) => (wake && (await new Promise((resolve) => (back = resolve))), attach());
  const { shim, post, events } = await shimOf(t, hub, { holdMs: 50 });
  hub.sockets.at(-1).close(1000, "the run is paused");
  await until(() => shim.paused);
  for (const uuid of ["typed-1", "typed-2"]) assert.equal((await post({ type: "user", uuid, message: { role: "user", content: uuid } })).status, 200);
  assert.match(JSON.stringify(await events()), /still waking: your message goes in as soon as it is back/);
  assert.equal(hub.got.length, 0, "nothing went in yet");
  back();
  await until(() => hub.got.length === 2);
  assert.deepEqual(hub.got.map((frame) => frame.event.uuid), ["typed-1", "typed-2"]);
  hub.send({ ack: hub.got[0].ack });
  hub.send({ ack: hub.got[1].ack, error: { message: "agentrun: the run refused this one" } });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(hub.got.length, 2, "each once");
  // Newest first: the refusal's words, then the end of the TUI's wait for a reply.
  const [ended, said] = (await events("limit=2&sort_order=desc")).data.map((event) => event.payload);
  assert.equal(ended.type, "result");
  assert.equal(said.content, "agentrun: the run refused this one");
});

test("a turn typed while the line is cut waits for it: said once it takes longer than the TUI waits, sent once and in order when the run is back; a short cut says nothing", async (t) => {
  for (const [holdMs, said] of [[50, 3], [5_000, 0]]) {
    const hub = standIn();
    const attach = hub.attach;
    let back;
    hub.attach = async () => (await new Promise((resolve) => (back = resolve)), attach());
    const made = shimOf(t, hub, { holdMs });
    await until(() => back);
    back();
    back = undefined;
    const { shim, post, events } = await made;
    hub.drop(1006);
    await until(() => back);
    const type = (uuid) => post({ type: "user", uuid, message: { role: "user", content: uuid } });
    const answered = async (typed) => assert.deepEqual((await Promise.all(typed)).map((answer) => answer.status), typed.map(() => 200));
    const waits = (typed) => (said ? answered(typed) : until(() => shim.unsent.length === typed.length));
    const typed = [type("typed-1"), type("typed-2")];
    await waits(typed);
    // The line is up before the run's history is there: a turn typed in between goes in behind those that wait.
    const { history, attaches } = hub;
    hub.history = undefined;
    back();
    await until(() => hub.attaches > attaches);
    typed.push(type("typed-3"));
    await waits(typed);
    assert.equal(hub.got.length, 0, "nothing went in yet");
    hub.send(history);
    await until(() => hub.got.length === 3);
    assert.deepEqual(hub.got.map((frame) => frame.event.uuid), ["typed-1", "typed-2", "typed-3"]);
    for (const { ack } of hub.got) hub.send({ ack });
    await answered(typed);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(hub.got.length, 3, "each once");
    assert.equal(JSON.stringify(await events("limit=500")).split("still out of reach: your message goes in as soon as it is back").length - 1, said);
  }
});

test("a turn typed while the line is cut, and the run is elsewhere by then: an end takes it, once; a question never does, and is said; a paused run is woken by it", async (t) => {
  const cut = async (now) => {
    const made = await sessionLost(t, {});
    made.run.leave();
    await made.dialed(2);
    const answer = made.type("typed-1", "go on");
    await made.dialed(2);
    assert.deepEqual(made.run.posts, [], "nothing goes in before the run is read");
    made.run.now = now;
    return { ...made, answer };
  };
  const ended = await cut({ ended: "completed" });
  assert.equal((await ended.answer).status, 200);
  assert.deepEqual(ended.run.posts, [{ content: "go on", key: "typed-1" }]);
  const asks = await cut(ASKS);
  const refused = await asks.answer;
  assert.deepEqual([refused.status, asks.run.posts], [422, []]);
  assert.match(refused.body, /your message was not sent: the run asks you: Which color\?/);
  const paused = await cut({ paused: true });
  await until(() => paused.hub.got.length === 1);
  paused.hub.send({ ack: paused.hub.got[0].ack });
  assert.deepEqual([(await paused.answer).status, paused.hub.got[0].event.uuid], [200, "typed-1"]);
});

test("the terminal closes while a turn waits for its run: `unsent` names it by its first words, and no other", async (t) => {
  const { run, shim, type, dialed } = await sessionLost(t, {}, { holdMs: 20 });
  await until(() => shim.unsent.length === 0);
  run.leave();
  await dialed(2);
  assert.equal((await type("typed-1", "fix the tests")).status, 200);
  shim.close();
  assert.deepEqual(shim.unsent, ["fix the tests"]);
});

test("a wake answered before the run is up again: a turn that waits for it is dialed for by itself until it goes in, once, and nothing says that it was refused", async (t) => {
  const hub = standIn();
  const attach = hub.attach;
  const asked = [];
  let up = true;
  hub.attach = async ({ wake }) => {
    asked.push(wake);
    if (!up) throw Object.assign(new Error("no session yet"), { status: 404 });
    return attach();
  };
  const { shim, post, events } = await shimOf(t, hub, { holdMs: 50, awayMs: 20, state: async () => ({}) });
  up = false;
  hub.sockets.at(-1).close(1000, "the run is paused");
  await until(() => shim.paused);
  assert.equal((await post({ type: "user", uuid: "typed-1", message: { role: "user", content: "go on" } })).status, 200);
  await until(() => asked.length > 3);
  assert.equal(hub.got.length, 0, "nothing went in yet");
  up = true;
  await until(() => hub.got.length > 0);
  hub.send({ ack: hub.got[0].ack });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(hub.got.map((frame) => frame.event.uuid), ["typed-1"]);
  assert.deepEqual([shim.paused, asked[0], ...new Set(asked.slice(1))], [false, false, true], "each dial for it asks to wake the run");
  const said = JSON.stringify(await events());
  assert.equal(said.match(/still waking: your message goes in as soon as it is back/g)?.length, 1, said);
  assert.doesNotMatch(said, /no session yet/);
  // The next turn typed doesn't wait for the pause between two dials.
  const slow = standIn();
  const first = slow.attach;
  let gone = false;
  slow.attach = async () => (gone ? Promise.reject(Object.assign(new Error("no session yet"), { status: 404 })) : first());
  const { shim: other, post: type } = await shimOf(t, slow, { holdMs: 50, awayMs: 60_000, state: async () => ({}) });
  gone = true;
  slow.sockets.at(-1).close(1000, "the run is paused");
  await until(() => other.paused);
  assert.equal((await type({ type: "user", uuid: "typed-1", message: { role: "user", content: "one" } })).status, 200);
  gone = false;
  void type({ type: "user", uuid: "typed-2", message: { role: "user", content: "two" } }).catch(() => {});
  await until(() => slow.got.length === 2);
  assert.deepEqual(slow.got.map((frame) => frame.event.uuid), ["typed-1", "typed-2"]);
});

test("a paused run woken straight to its cap: the cap is said once however often it is dialed, a turn typed is answered with it at once, and the raise brings the session back", async (t) => {
  const hub = standIn();
  const attach = hub.attach;
  let waits;
  hub.attach = async () => {
    if (waits) throw Object.assign(new Error("no session yet"), { status: 404 });
    return attach();
  };
  const { shim, post, events } = await shimOf(t, hub, { state: async () => (waits ? { cap: waits } : {}) });
  hub.sockets.at(-1).close(1000, "the run is paused");
  await until(() => shim.paused);
  waits = "is paused at its cap. To go on: agentrun runs amend run-7, then send it again";
  // At once: never the two minutes a turn waits for a wake that only takes its time.
  const refused = await Promise.race([post({ type: "user", uuid: "typed-1", message: { role: "user", content: "go on" } }), new Promise((_, reject) => setTimeout(reject, 5_000, new Error("not answered within 5 s")).unref())]);
  assert.notEqual(refused.status, 200);
  assert.match(JSON.stringify(refused.body ?? (await refused.text?.())), /is paused at its cap\. To go on: agentrun runs amend run-7/);
  for (let n = 0; n < 3; n++) {
    shim.woken();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const said = JSON.stringify(await events());
  assert.equal(said.match(/the run is paused at its cap/g)?.length, 1, said);
  assert.doesNotMatch(said, /no session yet/);
  assert.equal(shim.paused, true);
  waits = undefined;
  shim.woken();
  await until(() => !shim.paused);
});

test("a run that pauses before a lost connection's history is back: said paused, and never after that said lost", async (t) => {
  const hub = standIn();
  const { shim, events } = await shimOf(t, hub, { quietMs: 200 });
  hub.history = undefined;
  hub.drop(1006);
  await until(() => hub.sockets.length === 2);
  hub.sockets.at(-1).close(1000, "the run is paused");
  await until(() => shim.paused);
  await new Promise((resolve) => setTimeout(resolve, 500));
  const said = JSON.stringify(await events());
  assert.match(said, /paused after 10 minutes/);
  assert.doesNotMatch(said, /connection to the run was lost/);
});

test("a run that paused while the connection was lost: the refused dial is told as the pause, and a turn typed wakes it; refused with the run over, it is final", async (t) => {
  const hub = standIn();
  const asked = [];
  const attach = hub.attach;
  let paused = false;
  hub.attach = async (options) => {
    asked.push(options.wake);
    const status = hub.refuse ?? (paused && !options.wake ? 404 : undefined);
    if (status) throw Object.assign(new Error("refused"), { status });
    return attach();
  };
  const { shim, post, events } = await shimOf(t, hub, { quietMs: 5_000, state: async () => (paused ? { paused: true } : { over: true }) });
  paused = true;
  hub.drop(1006);
  await until(() => shim.paused);
  const said = JSON.stringify(await events());
  assert.match(said, /paused after 10 minutes/);
  assert.doesNotMatch(said, /connection to the run was lost/);
  const answered = post({ type: "user", uuid: "typed-1", message: { role: "user", content: "go on" } });
  await until(() => hub.got.length > 0);
  hub.send({ ack: hub.got[0].ack });
  assert.equal((await answered).status, 200);
  assert.deepEqual(asked, [false, false, true]);
  // Final, in the refusal's words: no session with the run over, and access taken away though it is paused.
  for (const [status, idle] of [[404, false], [403, true]]) {
    const refused = standIn();
    const { shim: other } = await shimOf(t, refused, { attach: async (options) => (refused.sockets.length ? Promise.reject(Object.assign(new Error("refused"), { status })) : refused.attach(options)), state: async () => (idle ? { paused: true } : { over: true }) });
    refused.drop(1006);
    assert.equal((await other.closed).error.message, "refused", `${status}`);
  }
  // Access taken away while it is paused: the turn that asks to wake it learns so.
  hub.sockets.at(-1).close(1000, "the run is paused");
  await until(() => shim.paused);
  hub.refuse = 403;
  void post({ type: "user", uuid: "typed-2", message: { role: "user", content: "again" } }).catch(() => {});
  assert.equal((await shim.closed).error.message, "refused");
});

/** A shim whose run loses its session: `run.now` is what a read says of it (`state`), and its dials find none (404) from
 *  `run.leave()` to `run.back(...messages)`, whose history has these after the first one. `run.posts`: what went to the
 *  run without a session, answered by `run.answers` in turn, else taken. */
async function sessionLost(t, now, { history, ...options } = {}) {
  const hub = standIn(history && { history, open: false });
  const run = { now, gone: false, dials: 0, wakes: [], posts: [], to: [], answers: [] };
  const attach = hub.attach;
  hub.attach = async ({ wake } = {}) => {
    run.dials += 1;
    run.wakes.push(wake);
    if (wake && run.now.paused) run.gone = false; // woken, its session is back
    if (run.gone) throw Object.assign(new Error("Attaching a terminal to this run was refused (404)."), { status: 404 });
    return attach();
  };
  const post = async (content, key, was) => {
    run.posts.push({ content, key });
    run.to.push(was.id ?? was.ended); // what it was written for: that question, or that end
    const { now: reads, ...refused } = run.answers.shift() ?? {};
    if (reads) run.now = reads;
    // An ended run goes on with the message at once.
    if (!refused.refused && !refused.moved && run.now.ended) run.now = {};
    return refused.refused || refused.moved ? refused : { id: `message-${run.posts.length}` };
  };
  const made = await shimOf(t, hub, { awayMs: 10, state: async () => run.now, post, ...options });
  run.leave = (code = 1006, reason = "") => ((run.gone = true), hub.sockets.at(-1).close(code, reason));
  run.back = (...messages) => ((hub.history = { history: [...fixture("history.jsonl"), ...messages], open: false }), (run.gone = false));
  let over = false;
  void made.shim.closed.then(() => (over = true));
  /** The run's words in the TUI, oldest first; `drawn`, the texts of its user and assistant messages past the first history's. */
  const shown = async () => (await made.events("limit=500&sort_order=asc")).data.map((event) => event.payload).slice(6);
  const notices = async () => (await shown()).filter((payload) => payload.subtype === "informational").map((payload) => payload.content);
  const drawn = async () => textsOf(await shown());
  const type = (uuid, content) => made.post({ type: "user", uuid, message: { role: "user", content } });
  const dialed = async (times = 5) => (times += run.dials, until(() => run.dials >= times));
  return { ...made, run, shown, notices, drawn, type, dialed, isOver: () => over };
}
/** The texts of the user and assistant messages among `payloads`. */
const textsOf = (payloads) => payloads.filter((payload) => payload.type === "user" || payload.type === "assistant").map((payload) => [payload.type, typeof payload.message.content === "string" ? payload.message.content : payload.message.content.map((block) => block.text).join("")]);
const userSaid = (uuid, content) => ({ type: "user", uuid, message: { role: "user", content } });
const modelSaid = (uuid, text) => ({ type: "assistant", uuid, message: { id: `msg-${uuid}`, role: "assistant", content: [{ type: "text", text }] } });
const ASKS = { asks: "Which color?", id: "2026-01-01T00:00:00.000Z", at: "2026-01-01T00:00:00.000Z" };
const ASKED = "agentrun: the run asks you: Which color? Your next message here is the answer.";
const ENDED = "agentrun: the run ended while this terminal was away. Its conversation is kept, and your next message here goes on with it.";
const STOPPED = "agentrun: the run was stopped from outside this terminal. Its conversation is kept, and your next message here goes on with it.";

test("a run that waits on its question: the TUI stays, the question is said once however often it is dialed, and the next message is its answer, sent once and drawn once", async (t) => {
  // The run's copy of the answer comes under another uuid; the first message of a new day with a line above it, in the server's own zone.
  for (const copy of ["green", "Today is Monday 28 December 2026 (UTC).\n\ngreen", "Today is Sunday 27 December 2026 (America/Los_Angeles).\n\ngreen"]) {
    const { run, hub, notices, shown, drawn, type, dialed, isOver, shim, post, events } = await sessionLost(t, ASKS);
    run.leave();
    await dialed();
    assert.deepEqual(await notices(), [ASKED]);
    assert.equal((await shown()).at(-1).type, "result", "the TUI waits for no reply");
    assert.equal(isOver(), false);
    assert.equal(await refusalOf({ post, events }), `agentrun: this works once the run goes on: ${ASKED.replace(/^agentrun: /, "")}`);
    assert.equal((await type("typed-1", "green")).status, 200);
    // A read from before the answer names the question once more.
    await dialed();
    assert.deepEqual(await notices(), [ASKED]);
    const second = type("typed-2", "blue");
    run.back(userSaid("copy-1", copy), modelSaid("reply-1", "Green it is."));
    for (const end = Date.now() + 3_000; !(await drawn()).length && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(run.posts, [{ content: "green", key: "typed-1" }], "one answer to one question");
    await until(() => hub.got.length === 1);
    hub.send({ ack: hub.got[0].ack });
    assert.deepEqual([(await second).status, hub.got[0].event.uuid], [200, "typed-2"], "the next message goes in once the run is back");
    assert.deepEqual(await drawn(), [["assistant", "Green it is."]], "the typed words stand once, as the TUI drew them");
    shim.close();
  }
});

test("a run's next question is said and answered as the first was", async (t) => {
  const { run, notices, type, dialed } = await sessionLost(t, ASKS);
  run.leave();
  await dialed();
  await type("typed-1", "green");
  run.now = { asks: "Which color?", id: "2026-01-01T00:01:00.000Z" };
  await dialed();
  assert.deepEqual(await notices(), [ASKED, ASKED]);
  assert.equal((await type("typed-2", "blue")).status, 200);
  assert.deepEqual(run.posts.map((one) => one.key), ["typed-1", "typed-2"]);
});

const CHOICES = [{ question: "Which color?", header: "Color", multiSelect: false, options: [{ label: "Red", description: "Loud" }, { label: "Green, light" }] }];
const CHOICE = { ...ASKS, asks: "Which color? [Red, Green, light]", questions: CHOICES };
const CHOICE_ASKED = "agentrun: the run asks you: Which color? [Red, Green, light] Your next message here is the answer.";
/** What the shim sent the TUI of its picker, oldest first: "open" with the request, "closed" with its id. */
const pickersIn = (payloads) => payloads.filter((one) => one.request?.tool_name === "AskUserQuestion" || one.type === "control_cancel_request").map((one) => [one.type === "control_request" ? "open" : "closed", one.request_id]);
const pickerOf = async (shown) => (await shown()).findLast((one) => one.request?.tool_name === "AskUserQuestion");
const answersIn = (request, updatedInput, id = request.request_id) => ({ type: "control_response", response: { subtype: "success", request_id: id, response: updatedInput ? { behavior: "allow", updatedInput } : { behavior: "deny", message: "closed" } } });

test("a question with choices opens Claude Code's own picker, once however often the run is dialed and with no words beside it; the pick goes to the run as its answer, once, and is drawn from the run's own copy", async (t) => {
  const { run, hub, notices, shown, drawn, dialed, post } = await sessionLost(t, CHOICE);
  run.leave();
  await dialed();
  const picker = await pickerOf(shown);
  assert.deepEqual(picker.request, { subtype: "can_use_tool", tool_name: "AskUserQuestion", tool_use_id: picker.request.tool_use_id, input: { questions: [{ question: "Which color?", header: "Color", multiSelect: false, options: [{ label: "Red", description: "Loud" }, { label: "Green, light", description: "" }] }] }, requires_user_interaction: true });
  assert.deepEqual([pickersIn(await shown()).length, await notices()], [1, []]);
  await post(answersIn(picker, { answers: { "Which color?": "Green, light" } }));
  await post(answersIn(picker, { answers: { "Which color?": "Red" } }));
  await dialed();
  assert.deepEqual([run.posts.map((one) => one.content), run.to], [[{ answers: [{ question: 0, picked: ["Green, light"] }] }], [ASKS.id]], "one answer to one question");
  run.back(userSaid("copy-1", "Picked: Green, light"), modelSaid("reply-1", "Green it is."));
  await until(() => run.gone === false && hub.sockets.at(-1).readyState === 1);
  for (const end = Date.now() + 3_000; !(await drawn()).length && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual([await drawn(), await notices(), hub.got], [[["user", "Picked: Green, light"], ["assistant", "Green it is."]], [], []], "nothing of the picker reaches the run's session");
});

test("the picker closed with Esc, or sent with nothing picked: the question is said in words, and the next message typed is its answer", async (t) => {
  for (const given of [undefined, { answers: {} }]) {
    const { run, notices, shown, type, dialed, post } = await sessionLost(t, CHOICE);
    run.leave();
    await dialed();
    await post(answersIn(await pickerOf(shown), given));
    await dialed();
    assert.deepEqual([await notices(), run.posts, pickersIn(await shown()).length], [[CHOICE_ASKED], [], 1]);
    assert.equal((await type("typed-1", "neither")).status, 200);
    assert.deepEqual(run.posts, [{ content: "neither", key: "typed-1" }]);
  }
});

test("a run that goes on past its question without this terminal: the picker goes away before anything new is drawn, and a pick made too late goes nowhere", async (t) => {
  const { run, hub, shown, drawn, dialed, post } = await sessionLost(t, CHOICE);
  run.leave();
  await dialed();
  const picker = await pickerOf(shown);
  run.now = {};
  run.back(userSaid("elsewhere", "red, please"), modelSaid("reply-1", "Red it is."));
  for (const end = Date.now() + 3_000; (await drawn()).length < 2 && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(pickersIn(await shown()), [["open", picker.request_id], ["closed", picker.request_id]]);
  const order = (await shown()).map((one) => one.uuid ?? one.type);
  assert.ok(order.indexOf("control_cancel_request") < order.indexOf("elsewhere"), order.join(" "));
  await post(answersIn(picker, { answers: { "Which color?": "Red" } }));
  assert.deepEqual([run.posts, hub.got], [[], []]);
});

test("the same question again after a session was up in between: its picker is opened again, the first one closed; the run's next question gets one of its own", async (t) => {
  const { run, hub, shown, dialed } = await sessionLost(t, CHOICE);
  run.leave();
  await dialed();
  const sockets = hub.sockets.length;
  run.back();
  await until(() => hub.sockets.length > sockets);
  await new Promise((resolve) => setTimeout(resolve, 20));
  run.leave();
  await dialed();
  run.now = { ...CHOICE, id: "2026-01-01T00:01:00.000Z", at: "2026-01-01T00:01:00.000Z", asks: "Which size? [S, M]", questions: [{ question: "Which size?", multiSelect: false, options: [{ label: "S" }, { label: "M" }] }] };
  await dialed();
  const seen = pickersIn(await shown());
  assert.deepEqual(seen.map(([what]) => what), ["open", "closed", "open", "closed", "open"]);
  assert.deepEqual([seen[1][1], seen[3][1]], [seen[0][1], seen[2][1]]);
});

test("another question in the same words, asked before a session was up: the first picker is closed and one of its own opened, and the pick goes to the new question", async (t) => {
  const { run, shown, dialed, post } = await sessionLost(t, CHOICE);
  run.leave();
  await dialed();
  run.now = { ...CHOICE, id: "2026-01-01T00:01:00.000Z", at: "2026-01-01T00:01:00.000Z" };
  await dialed();
  assert.deepEqual(pickersIn(await shown()).map(([what]) => what), ["open", "closed", "open"]);
  await post(answersIn(await pickerOf(shown), { answers: { "Which color?": "Red" } }));
  await until(() => run.posts.length === 1);
  assert.deepEqual(run.to, ["2026-01-01T00:01:00.000Z"]);
});

test("a read of the run that got no answer says nothing new: the open picker stays, and what is picked in it then is the answer", async (t) => {
  const { run, notices, shown, dialed, post } = await sessionLost(t, CHOICE);
  run.leave();
  await dialed();
  const picker = await pickerOf(shown);
  run.now = { unread: true };
  await dialed();
  await dialed();
  assert.deepEqual([pickersIn(await shown()), await notices()], [[["open", picker.request_id]], []]);
  await post(answersIn(picker, { answers: { "Which color?": "Red" } }));
  await until(() => run.posts.length === 1);
  assert.deepEqual([run.posts[0].content, run.to], [{ answers: [{ question: 0, picked: ["Red"] }] }, [ASKS.id]]);
});

test("a pick the server gave no answer to: said so, and the picker opens again; the same pick goes under the same key, another under its own", async (t) => {
  for (const [second, same] of [["Red", true], ["Green, light", false]]) {
    const { run, notices, shown, dialed, post } = await sessionLost(t, CHOICE);
    run.answers.push({ refused: "no answer came", unsure: true });
    run.leave();
    await dialed();
    const first = await pickerOf(shown);
    await post(answersIn(first, { answers: { "Which color?": "Red" } }));
    await until(() => run.posts.length === 1);
    await dialed();
    const again = await pickerOf(shown);
    assert.notEqual(again.request_id, first.request_id);
    assert.deepEqual(await notices(), ["agentrun: no answer came"], "not asked in words: the picker is there");
    await post(answersIn(again, { answers: { "Which color?": second } }));
    await until(() => run.posts.length === 2);
    assert.deepEqual([run.posts[1].content.answers[0].picked, run.posts[1].key === run.posts[0].key], [[second], same]);
  }
});

test("a pick the server refused: said in its words, then the question in words, and the next message typed is the answer", async (t) => {
  const { run, notices, shown, type, dialed, post } = await sessionLost(t, CHOICE);
  run.answers.push({ refused: "this run's budget is spent" });
  run.leave();
  await dialed();
  await post(answersIn(await pickerOf(shown), { answers: { "Which color?": "Red" } }));
  await until(() => run.posts.length === 1);
  await dialed();
  assert.deepEqual([await notices(), pickersIn(await shown()).length], [["agentrun: this run's budget is spent", CHOICE_ASKED], 1]);
  assert.equal((await type("typed-1", "Red")).status, 200);
  assert.equal(run.posts.at(-1).content, "Red");
  assert.notEqual(run.posts[0].key, "typed-1");
});

test("a question the picker can't show whole is asked in words as before: one without choices, a set with one such, two with the same words, a label that would be shown otherwise, or a server that takes no picks", async (t) => {
  const [one] = CHOICES;
  const plain = { question: "Why?", multiSelect: false };
  for (const more of [{ questions: [plain] }, { questions: [one, plain] }, { questions: [one, { ...one, header: "Again" }] }, { questions: [{ ...one, options: [{ label: "a\u001b" }, { label: "b" }] }] }, { questions: undefined }, { questions: CHOICES, at: undefined }]) {
    const { run, notices, shown, dialed } = await sessionLost(t, { ...CHOICE, ...more });
    run.leave();
    await dialed();
    assert.deepEqual([await notices(), pickersIn(await shown())], [[CHOICE_ASKED], []]);
  }
  assert.equal(pickable([one, { ...one, question: "And now?" }]).length, 2);
});

test("what the picker gives back, as the run takes it: a pick, several, the person's own words, a note; a question left open is left out", () => {
  const asked = (multiSelect, ...labels) => [{ question: "Q", multiSelect, options: labels.map((label) => ({ label })) }];
  const given = (questions, Q, notes) => pickedAnswers(questions, { answers: { Q }, ...(notes ? { annotations: { Q: { notes } } } : {}) });
  assert.deepEqual(given(asked(false, "A", "B, too"), "B, too", " because "), [{ question: 0, picked: ["B, too"], note: "because" }]);
  assert.deepEqual(given(asked(false, "A", "B"), "A, B"), [{ question: 0, text: "A, B" }], "one pick is never split");
  assert.deepEqual(given(asked(true, "A", "B"), "B, A"), [{ question: 0, picked: ["B", "A"] }]);
  // As the pinned TUI joins several: those with a comma or a quotation mark as JSON strings.
  assert.deepEqual(given(asked(true, 'Say "hi", twice', "Back\\slash, too", "Plain"), String.raw`"Say \"hi\", twice", "Back\\slash, too", Plain, "mine, with \"marks\""`), [{ question: 0, picked: ['Say "hi", twice', "Back\\slash, too", "Plain"], text: 'mine, with "marks"' }]);
  const two = [...asked(false, "A", "B"), { ...asked(false, "C", "D")[0], question: "R" }];
  assert.deepEqual(pickedAnswers(two, { answers: { Q: " ", R: "D" } }), [{ question: 1, picked: ["D"] }]);
  assert.deepEqual(given(asked(false, "A", "B"), "mine", "and why"), [{ question: 0, text: "mine\nand why" }], "the run takes a note only beside a pick");
  for (const none of [undefined, {}, { answers: [] }, { answers: { Q: 5 } }]) assert.deepEqual(pickedAnswers(two, none), []);
});

test("a run that waits for an approval: said once, a message typed meanwhile is refused in words and goes nowhere, and the TUI is back by itself once the run goes on", async (t) => {
  const { run, hub, notices, drawn, type, dialed, isOver } = await sessionLost(t, { waits: "waits for your approval of deploy in the console" });
  run.leave();
  await dialed();
  assert.deepEqual(await notices(), ["agentrun: the run waits for your approval of deploy in the console"]);
  const refused = await type("typed-1", "go on");
  assert.notEqual(refused.status, 200);
  assert.match(refused.body, /your message was not sent: the run waits for your approval of deploy in the console/);
  assert.deepEqual([run.posts, hub.got], [[], []]);
  run.now = {};
  run.back(modelSaid("reply-1", "Deployed."));
  for (const end = Date.now() + 3_000; !(await drawn()).length && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(await drawn(), [["assistant", "Deployed."]]);
  assert.equal(isOver(), false);
});

test("a run that ended, or was stopped from outside: the TUI stays, the end is said once and nothing dials, and the next message goes on with it; the same words typed again later are shown", async (t) => {
  for (const [ended, words] of [["completed", ENDED], ["stopped", STOPPED]]) {
    for (const [code, reason] of [[1006, ""], [1000, "the run ended"]]) {
      const { run, shim, notices, drawn, type, isOver } = await sessionLost(t, { ended });
      run.leave(code, reason);
      await until(() => shim.paused);
      const before = run.dials;
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(run.dials, before, "an ended run is not dialed");
      assert.deepEqual([await notices(), isOver()], [[words], false]);
      run.back(userSaid("copy-1", "go on"), modelSaid("reply-1", "On it."), userSaid("later-1", "go on"));
      assert.equal((await type("typed-1", "go on")).status, 200);
      await until(() => !shim.paused);
      for (const end = Date.now() + 3_000; !(await drawn()).length && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.deepEqual(run.posts, [{ content: "go on", key: "typed-1" }]);
      assert.deepEqual(await drawn(), [["assistant", "On it."], ["user", "go on"]]);
      shim.close();
    }
  }
});

test("an ended run that a message from elsewhere woke is dialed again, and all of it is shown", async (t) => {
  const { run, shim, drawn } = await sessionLost(t, { ended: "completed" });
  run.leave();
  await until(() => shim.paused);
  run.now = {};
  shim.woken();
  await until(() => !shim.paused);
  run.back(userSaid("other-1", "one more"), modelSaid("reply-1", "Done too."));
  for (const end = Date.now() + 3_000; !(await drawn()).length && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(await drawn(), [["user", "one more"], ["assistant", "Done too."]]);
});

/** An end as the run's read has it: what tells it from the next, its last answer, and what its timeline holds, a [type, text] each. */
const endOf = (n, answer, talk) => ({ ended: "completed", end: `2026-01-01T00:0${n}:00.000Z`, answer, talk: talk?.map(([type, text]) => ({ type, text })) });
const drawnAre = async (made, wanted) => {
  for (const late = Date.now() + 3_000; (await made.drawn()).length < wanted.length && Date.now() < late; ) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(await made.drawn(), wanted);
};

/** The refusal of a turn whose run ended before it was written (codex-run-front.ts RUN_OVER). */
const RUN_OVER = { message: "agentrun: the run ended before it took this message, so it was not sent. Send it again", data: { error: { code: "precondition_failed", message: "Not sent", retryable: false, details: { reason: "mode_not_expected", mode: "follow_up" } } } };

test("a message the run refused because it had ended goes to the run as its next one once the connection has closed, once, with nothing said of the refusal", async (t) => {
  for (const ended of ["stopped", "completed"]) {
    const { run, hub, type, notices, dialed } = await sessionLost(t, { ended, end: "2026-01-01T00:00:01.000Z" });
    const answered = type("0a0a0a0a-1111-4222-8333-444444444444", "go on");
    await until(() => hub.got.length === 1);
    hub.send({ ack: hub.got[0].ack, error: RUN_OVER });
    await sleep(50);
    assert.deepEqual([hub.got.length, run.posts.length], [1, 0], "nothing before the connection has closed");
    run.leave(1000, "the run ended");
    assert.equal((await answered).status, 200);
    assert.deepEqual(run.posts, [{ content: "go on", key: "0a0a0a0a-1111-4222-8333-444444444444" }]);
    await dialed();
    assert.deepEqual([hub.got.length, run.posts.length], [1, 1]);
    assert.ok(!(await notices()).some((line) => /not sent|Send it again/.test(line)), JSON.stringify(await notices()));
  }
});

test("a message the run refused because it is ending, whose line stays up: sent to the run as its next one, once, with what is true said; what the run answers instead is said, and the same words typed again go again", async (t) => {
  const ID = "0a0a0a0a-1111-4222-8333-444444444446";
  const SAYS = ["agentrun: the run is ending: your message goes to it as its next one. Keep this terminal open until then."];
  for (const [answer, says, status] of [[{}, [...SAYS, "agentrun: the run is still ending. Your message is in, and goes on once the run has stopped; a computer that is held has to be released first."], 200], [{ refused: "The turn is ending." }, [...SAYS, "agentrun: The turn is ending."], 200]]) {
    const { run, hub, type, notices, dialed } = await sessionLost(t, {}, { holdMs: 100, endingMs: 200 });
    run.answers.push(answer);
    const typed = type(ID, "go on");
    await until(() => hub.got.length === 1);
    hub.send({ ack: hub.got[0].ack, error: RUN_OVER });
    assert.equal((await typed).status, status, "answered past holdMs");
    await until(() => run.posts.length === 1);
    await sleep(400);
    assert.deepEqual([hub.got.length, run.posts], [1, [{ content: "go on", key: ID }]], "asked once, sent once");
    assert.deepEqual(await notices(), says);
    // Its line closes with the end: sent no second time.
    run.leave(1000, "the run ended");
    await dialed();
    assert.deepEqual([hub.got.length, run.posts.length], [1, 1]);
  }
});

test("messages typed while a run is ending, its line up, go to it in the order they were typed, each asked once and sent once", async (t) => {
  const { run, hub, type } = await sessionLost(t, {}, { holdMs: 5_000, endingMs: 100 });
  const answered = [];
  hub.refuses = setInterval(() => hub.got.slice(answered.length).forEach((frame) => (answered.push(frame.ack), hub.send({ ack: frame.ack, error: RUN_OVER }))), 5);
  t.after(() => clearInterval(hub.refuses));
  const both = [type("0a0a0a0a-1111-4222-8333-444444444447", "one")];
  await until(() => hub.got.length === 1);
  await sleep(20);
  both.push(type("0a0a0a0a-1111-4222-8333-444444444448", "two"));
  await sleep(20);
  both.push(type("0a0a0a0a-1111-4222-8333-444444444449", "three"));
  assert.deepEqual((await Promise.all(both)).map((one) => one.status), [200, 200, 200]);
  assert.deepEqual(run.posts.map((post) => post.content), ["one", "two", "three"]);
  assert.equal(hub.got.length, 3);
});

/** Messages typed one after another on a run that is ending: its door refuses each it is asked while `over()`, else takes it. */
const typedWhileEnding = async (t, hub, type, texts, over = () => true) => {
  const asked = new Set();
  const door = setInterval(() => {
    for (const frame of hub.got) if (!asked.has(frame.ack)) asked.add(frame.ack), hub.send({ ack: frame.ack, ...(over() ? { error: RUN_OVER } : {}) });
  }, 5);
  t.after(() => clearInterval(door));
  const typed = [];
  for (const [n, text] of texts.entries()) typed.push(type(`0a0a0a0a-1111-4222-8333-44444444445${n}`, text)), await sleep(20);
  return typed;
};

test("messages that wait for a run that is ending are sent to it one at a time: the next goes once the one before is answered, and none behind one that was refused", async (t) => {
  for (const [refused, posts, says] of [[undefined, ["one", "two", "three", "four"], []], ["No budget is left.", ["one", "two"], ["agentrun: No budget is left.", ...Array(2).fill("agentrun: your message was not sent: the one before it did not go in")]]]) {
    const sent = [];
    let under = 0;
    const post = async (content) => {
      sent.push((under += 1) === 1 ? content : `${content} beside another`);
      await sleep(content === "one" ? 60 : 20);
      under -= 1;
      return content === "two" && refused ? { refused } : { id: `message-${content}` };
    };
    const { hub, type, notices } = await sessionLost(t, {}, { holdMs: 50, endingMs: 150, post });
    const typed = await typedWhileEnding(t, hub, type, ["one", "two", "three"]);
    // Typed while the first is on its way.
    await until(() => sent.length === 1);
    typed.push(type("0a0a0a0a-1111-4222-8333-444444444459", "four"));
    await Promise.all(typed);
    await until(() => sent.length >= posts.length);
    await sleep(150);
    assert.deepEqual(sent, posts);
    assert.deepEqual((await notices()).filter((line) => /not sent|budget/.test(line)), says);
  }
});

test("messages the run refused because it had ended, its line then closed: the first goes to it as its next one, the others in the session it goes on in, in order", async (t) => {
  const ended = { ended: "stopped", end: "2026-01-01T00:00:01.000Z" };
  // Closed before anything was sent to the run, and closed while the first was on its way.
  for (const during of [false, true]) {
    const sent = [];
    let made;
    const post = async (content) => {
      sent.push(content);
      if (during && sent.length === 1) (made.run.now = ended), made.run.leave(1000, "the run ended"), await sleep(80);
      made.run.now = {};
      setTimeout(() => made.run.back(), 30);
      return { id: `message-${sent.length}` };
    };
    made = await sessionLost(t, during ? {} : ended, { holdMs: 5_000, endingMs: during ? 100 : 60_000, post });
    const { run, hub, type, notices } = made;
    const typed = await typedWhileEnding(t, hub, type, ["one", "two", "three"], () => !sent.length);
    if (!during) run.leave(1000, "the run ended");
    assert.deepEqual((await Promise.all(typed)).map((one) => [one.status, one.json?.error?.message]), Array(3).fill([200, undefined]));
    assert.deepEqual([sent, hub.got.map((frame) => frame.event.message.content)], [["one"], ["one", "two", "three"]], `closed during: ${during}`);
    assert.ok(!(await notices()).some((line) => /undefined|not sent/.test(line)), JSON.stringify(await notices()));
  }
});

test("messages that wait for a run that has ended: none goes in behind one it refused, typed before its line closed or after", async (t) => {
  const ended = { ended: "stopped", end: "2026-01-01T00:00:01.000Z" };
  for (const after of [false, true]) {
    const sent = [];
    const post = async (content) => {
      sent.push(content);
      await sleep(80);
      return content === "one" ? { refused: "No budget is left." } : { id: `message-${sent.length}` };
    };
    const { run, hub, type } = await sessionLost(t, ended, { holdMs: 5_000, endingMs: 60_000, post });
    if (after) run.leave(1000, "the run ended"), await sleep(100);
    const typed = await typedWhileEnding(t, hub, type, ["one", "two", "three"]);
    if (!after) run.leave(1000, "the run ended");
    const told = (await Promise.all(typed)).map((one) => [one.status, one.json?.error?.message]);
    const behind = [422, "agentrun: your message was not sent: the one before it did not go in"];
    assert.deepEqual([sent, told], [["one"], [[422, "agentrun: No budget is left."], behind, behind]], `typed after its line closed: ${after}`);
    // One typed once that is known goes to it.
    assert.deepEqual([(await type("0a0a0a0a-1111-4222-8333-444444444459", "four")).status, sent], [200, ["one", "four"]]);
  }
});

test("a message the run refused because it had ended is told once when the run does not take it as its next one either", async (t) => {
  const { run, hub, type } = await sessionLost(t, { ended: "stopped", end: "2026-01-01T00:00:01.000Z" });
  run.answers.push({ refused: "No budget is left." });
  const answered = type("0a0a0a0a-1111-4222-8333-444444444445", "go on");
  await until(() => hub.got.length === 1);
  hub.send({ ack: hub.got[0].ack, error: RUN_OVER });
  run.leave(1000, "the run ended");
  const answer = await answered;
  assert.deepEqual([answer.status, answer.json.error.message], [422, "agentrun: No budget is left."]);
  assert.deepEqual([hub.got.length, run.posts.length], [1, 1]);
});

test("an ended run that went on and ended again before this terminal read it: each later end is shown once, with its answer, also one in the same words", async (t) => {
  const made = await sessionLost(t, endOf(1, "Nothing new."));
  const { run, shim, notices } = made;
  run.leave(1000, "the run ended");
  const over = async (times) => {
    await drawnAre(made, Array(times).fill(["assistant", "Nothing new."]));
    for (const late = Date.now() + 3_000; (await notices()).length < times && Date.now() < late; ) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(await notices(), Array(times).fill(ENDED));
  };
  await over(1);
  for (const n of [2, 3]) {
    run.now = endOf(n, "Nothing new.");
    shim.woken();
    await over(n);
  }
  // Woken for the end it has said: nothing more.
  const { dials } = run;
  shim.woken();
  await until(() => run.dials > dials);
  await new Promise((resolve) => setTimeout(resolve, 50));
  await over(3);
  // Typed here, answered in the same words and ended before this terminal was back: shown too.
  assert.equal((await made.type("typed-1", "and now?")).status, 200);
  await made.dialed(2);
  run.now = endOf(4, "Nothing new.");
  await over(4);
});

test("messages sent from elsewhere to a run this terminal had lost are drawn with their answers, in order and once; what was typed or shown here is not drawn again", async (t) => {
  const made = await sessionLost(t, endOf(1, "First from here."));
  const { run, hub, shim, type } = made;
  const before = textsOf(hub.history.history.filter((message) => typeof message.message.content === "string" || message.message.content.some((block) => block.type === "text")));
  const typed = type("typed-1", "typed here");
  await until(() => hub.got.length === 1);
  hub.send({ ack: hub.got[0].ack });
  assert.equal((await typed).status, 200);
  // Its own answer never reached this terminal. Two more came from elsewhere, the second long: the timeline has its start.
  const long = `Another one. ${"All of it again. ".repeat(200)}`.trim();
  const start = `${long.slice(0, 1997)}...`;
  const answer = `Third. ${"In full. ".repeat(300)}`.trim();
  const missed = [["assistant", "First."], ["user", "from elsewhere"], ["assistant", "Second."], ["user", start]];
  const talk = [...before, ["user", "typed here"], ...missed, ["assistant", `${answer.slice(0, 1997)}...`]];
  run.now = endOf(1, answer, talk);
  run.leave();
  const first = [...missed, ["assistant", answer]];
  await drawnAre(made, first);
  const events = async (type) => (await made.events("limit=500&sort_order=asc")).data.map((event) => event.payload).filter((payload) => payload.type === type);
  const ids = (await events("user")).slice(-2).map((payload) => payload.uuid);
  assert.deepEqual((await events("assistant")).slice(-3).map((payload) => payload.user_message_uuids.filter((id) => ids.includes(id))), [[], ids.slice(0, 1), ids], "each answer names what came before it, so the TUI draws them in that order");
  // The same end read once more, then a later one, whose answer the run's read words in its own way: only what is new.
  shim.woken();
  run.now = endOf(2, "Fourth.", [...talk, ["user", "one more"], ["assistant", "Fourth, with [redacted]."]]);
  shim.woken();
  const both = [...first, ["user", "one more"], ["assistant", "Fourth."]];
  await drawnAre(made, both);
  const { dials } = run;
  shim.woken();
  await until(() => run.dials > dials);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(await made.drawn(), both, "the same end read again: nothing more");
  // Back: the run's own copies are not drawn a second time, and the next message stands under all of it.
  run.now = {};
  run.back(userSaid("typed-1", "typed here"), modelSaid("a-1", "First."), userSaid("b-1", "from elsewhere"), modelSaid("a-2", "Second."), userSaid("b-2", long), modelSaid("a-3", answer), userSaid("b-3", "Today is Monday 28 December 2026 (UTC).\n\none more"), modelSaid("a-4", "Fourth."), userSaid("b-4", "the next"));
  shim.woken();
  await drawnAre(made, [...both, ["user", "the next"]]);
});

/** The ids of the calls (`tool_use`) and results drawn, in order. */
const callsIn = (payloads) => payloads.flatMap((payload) => (Array.isArray(payload.message?.content) ? payload.message.content : [])).flatMap((block) => (block.type === "tool_use" ? [block.id] : block.type === "tool_result" ? [`${block.tool_use_id} done`] : []));

test("the history after an end this terminal drew: calls of the turns whose words are drawn are not drawn, the new message's are, once", async (t) => {
  const made = await sessionLost(t, endOf(1, "Second."));
  const { run, hub, shim, shown, type } = made;
  const before = textsOf(hub.history.history.filter((message) => message.type === "user" && typeof message.message.content === "string"));
  const missed = [["user", "from elsewhere"], ["assistant", "First."], ["user", "and then"], ["assistant", "Second."], ["user", "stopped under its call"]];
  run.now = endOf(1, "Second.", [...before, ...missed]);
  run.leave();
  await drawnAre(made, missed);
  const last = modelSaid("a-3", "Third.");
  last.message.model = "claude-opus-4-8";
  run.back(userSaid("b-1", "from elsewhere"), modelSaid("a-1", "First."), userSaid("b-2", "and then"), callOf("t-old", "m-old"), resultOf("t-old"), modelSaid("a-2", "Second."), userSaid("b-3", "stopped under its call"), callOf("t-cut", "m-cut"), userSaid("run-1", "typed here"), callOf("t-new", "m-new"), resultOf("t-new"), last);
  assert.equal((await type("typed-1", "typed here")).status, 200);
  await until(() => !shim.ended);
  for (const late = Date.now() + 3_000; !(await made.drawn()).some(([, text]) => text === "Third.") && Date.now() < late; ) await sleep(10);
  assert.deepEqual(callsIn(await shown()), ["t-new", "t-new done"]);
  const drawn = await shown();
  const dials = run.dials;
  hub.drop(1006);
  await until(() => run.dials > dials);
  await sleep(50);
  assert.deepEqual(await shown(), drawn, "the same history again: nothing more");
});

test("the history after an end this terminal drew: the result of a call it had drawn before is still shown", async (t) => {
  const made = await sessionLost(t, endOf(1, "Done."));
  const { run, hub, shim, shown, type } = made;
  const before = textsOf(hub.history.history.filter((message) => message.type === "user" && typeof message.message.content === "string"));
  hub.send({ message: callOf("t-seen") });
  await sleep(20);
  run.now = endOf(1, "Done.", [...before, ["assistant", "Done."]]);
  run.leave();
  await until(() => shim.ended);
  run.back(callOf("t-seen"), resultOf("t-seen"), modelSaid("a-1", "Done."), userSaid("run-1", "typed here"));
  await type("typed-1", "typed here");
  await until(() => !shim.ended);
  await sleep(50);
  assert.deepEqual(callsIn(await shown()), ["t-seen", "t-seen done"]);
  shim.rested();
  assert.deepEqual(callsIn(await shown()), ["t-seen", "t-seen done"], "nothing left to interrupt");
});

test("words this terminal drew after an end, whose copy the history is too short to hold: the same words from elsewhere later are drawn again", async (t) => {
  const made = await sessionLost(t, endOf(1, "Done."));
  const { run, hub, shim, drawn, type } = made;
  const before = textsOf(hub.history.history.filter((message) => message.type === "user" && typeof message.message.content === "string"));
  const missed = [["user", "go on"], ["assistant", "Done."]];
  run.now = endOf(1, "Done.", [...before, ...missed]);
  run.leave();
  await drawnAre(made, missed);
  run.back();
  hub.history = { history: [userSaid("run-1", "typed here"), modelSaid("a-2", "Third.")], open: false, truncated: true };
  await type("typed-1", "typed here");
  await until(() => !shim.ended);
  hub.send({ message: userSaid("b-2", "go on") });
  hub.send({ message: modelSaid("a-3", "Done.") });
  const all = [...missed, ["assistant", "Third."], ...missed];
  for (const late = Date.now() + 3_000; (await drawn()).length < all.length && Date.now() < late; ) await sleep(10);
  assert.deepEqual(await drawn(), all);
});

for (const [what, talk, words, history] of [
  ["a typed message whose copy alone is in it marks nothing", [["user", "go on"], ["assistant", "Done."]], "typed here", []],
  ["a typed message in the words of a drawn one that is not in it marks nothing", [["user", "go on"], ["assistant", "Done."]], "go on", []],
  ["a typed message after words that were never drawn does not take the mark over them", [["user", "go on"], ["assistant", "Done."]], "typed here", [userSaid("b-0", "go on"), modelSaid("a-0", "Done."), userSaid("b-1", "from elsewhere"), modelSaid("a-1", "Middle.")]],
  ["an answer drawn alone, its timeline not read, marks nothing", undefined, "typed here", [userSaid("b-1", "from elsewhere"), modelSaid("a-1", "Middle."), modelSaid("a-2", "Done.")]],
]) {
  test(`the history after an end this terminal drew: ${what}, so what it never drew is shown`, async (t) => {
    const made = await sessionLost(t, endOf(1, "Done."));
    const { run, hub, shim, shown, drawn, type } = made;
    const before = textsOf(hub.history.history.filter((message) => message.type === "user" && typeof message.message.content === "string"));
    run.now = endOf(1, "Done.", talk && [...before, ...talk]);
    run.leave();
    const first = talk ?? [["assistant", "Done."]];
    await drawnAre(made, first);
    // Without a history of its own, the latest part alone: what was never drawn, then what is typed.
    const never = history.length ? history : [userSaid("b-1", "from elsewhere"), modelSaid("a-1", "Middle.")];
    run.back();
    hub.history = { history: [...never, callOf("t-1"), resultOf("t-1"), userSaid("run-1", words)], open: false, truncated: true };
    await type("typed-1", words);
    await until(() => !shim.ended);
    const all = [...first, ["user", "from elsewhere"], ["assistant", "Middle."]];
    for (const late = Date.now() + 3_000; (await drawn()).filter(([, text]) => text).length < all.length && Date.now() < late; ) await sleep(10);
    await sleep(50);
    assert.deepEqual([(await drawn()).filter(([, text]) => text), callsIn(await shown())], [all, ["t-1", "t-1 done"]]);
  });
}

test("the history after a question, of which nothing was drawn: its calls and words all come", async (t) => {
  const { run, shown, drawn, type } = await sessionLost(t, ASKS);
  run.leave();
  await sleep(50);
  run.back(modelSaid("a-1", "Before the question."), callOf("t-1"), resultOf("t-1"), userSaid("run-1", "green"));
  await type("typed-1", "green");
  for (const late = Date.now() + 3_000; (await drawn()).length < 2 && Date.now() < late; ) await sleep(10);
  await sleep(50);
  assert.deepEqual(callsIn(await shown()), ["t-1", "t-1 done"]);
});

test("a line cut in the middle of a turn with a call, back without an end: the call is drawn once", async (t) => {
  const hub = standIn();
  const { events } = await shimOf(t, hub);
  hub.send({ message: callOf("t-1") });
  hub.history = { history: [...fixture("history.jsonl"), callOf("t-1"), resultOf("t-1")], open: true };
  hub.drop(1006);
  await until(() => hub.sockets.length === 2);
  await sleep(50);
  const all = (await events("limit=500&sort_order=asc")).data.map((event) => event.payload).slice(6);
  assert.deepEqual(callsIn(all), ["t-1", "t-1 done"]);
});

test("a run this terminal had lost took a message and was stopped before it answered: an answer it gave before is not drawn below that message", async (t) => {
  const made = await sessionLost(t, endOf(1, "One."));
  const { run, hub, shim, notices } = made;
  const before = textsOf(hub.history.history.filter((message) => message.type === "user" && typeof message.message.content === "string"));
  const talk = [...before, ["assistant", "One."], ["user", "from elsewhere"], ["assistant", "Two."], ["user", "and then"]];
  run.now = { ...endOf(1, "Two.", talk), ended: "stopped" };
  run.leave();
  await drawnAre(made, talk.slice(before.length));
  await until(() => shim.ended);
  assert.deepEqual([await made.drawn(), await notices()], [talk.slice(before.length), [STOPPED]]);
});

test("an answer this terminal missed is drawn also in the words of an earlier one, and one it had is not drawn again: known is what was drawn after the message it follows", async (t) => {
  const made = await sessionLost(t, endOf(1, "Done."), { history: [userSaid("u-1", "one"), modelSaid("a-1", "Done."), userSaid("u-2", "two")] });
  const { run, shim } = made;
  const all = async () => (await made.events("limit=500&sort_order=asc")).data.map((event) => event.payload);
  const drawn = async () => textsOf(await all());
  const notices = async () => (await all()).filter((payload) => payload.subtype === "informational").map((payload) => payload.content);
  const talk = [["user", "one"], ["assistant", "Done."], ["user", "two"], ["assistant", "Done."], ["user", "from elsewhere"], ["assistant", "Third."]];
  run.now = endOf(1, "Third.", talk);
  run.leave();
  await drawnAre({ drawn }, talk);
  // Stopped later with nothing more said (a turn no person began): that end is said, and no answer is drawn again.
  run.now = { ...endOf(2, "Third.", talk), ended: "stopped" };
  shim.woken();
  for (const late = Date.now() + 3_000; (await notices()).length < 2 && Date.now() < late; ) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual([await drawn(), await notices()], [talk, [ENDED, STOPPED]]);
  // One more in the same words after an answer that was drawn: new all the same.
  const more = [...talk, ["assistant", "Third."]];
  run.now = endOf(3, "Third.", more);
  shim.woken();
  await drawnAre({ drawn }, more);
});

test("messages of an ended run that can't be placed are not drawn: its timeline was not read, or holds none that this terminal knows", async (t) => {
  for (const talk of [undefined, [], [["user", "not known here"], ["assistant", "Hm."], ["user", "nor this"]]]) {
    const made = await sessionLost(t, endOf(1, "Done.", talk));
    made.run.leave();
    await drawnAre(made, [["assistant", "Done."]]);
    made.shim.close();
  }
  // A run that had no message when this terminal lost it: every one came from elsewhere.
  const made = await sessionLost(t, endOf(1, "Done.", [["user", "the first of all"], ["assistant", "Done."]]), { history: [] });
  made.run.leave();
  await until(() => made.shim.ended);
  const all = (await made.events("limit=500&sort_order=asc")).data.map((event) => event.payload);
  assert.deepEqual(textsOf(all), [["user", "the first of all"], ["assistant", "Done."]]);
});

test("a line cut and back: each answer names the message it took, one the terminal had before the cut too, and the first history of all goes out unchanged", async (t) => {
  const first = [userSaid("u-1", "one"), modelSaid("a-1", "first"), userSaid("u-had", "typed before the cut")];
  const hub = standIn({ history: first, open: true });
  const { events } = await shimOf(t, hub);
  const call = { type: "assistant", uuid: "a-call", message: { id: "msg-call", role: "assistant", content: [{ type: "tool_use", id: "t-1", name: "mcp__hands__bash", input: { command: "ls" } }] } };
  const result = userSaid("u-result", [{ type: "tool_result", tool_use_id: "t-1", content: "a.ts" }]);
  hub.history = { history: [...first, modelSaid("a-had", "to the one before the cut"), userSaid("u-2", "two"), call, result, modelSaid("a-2", "second"), userSaid("u-3", "three"), modelSaid("a-3", "third")], open: false };
  hub.drop(1006);
  const messages = async () => (await events("limit=500&sort_order=asc")).data.map((event) => event.payload).filter((payload) => payload.type === "user" || payload.type === "assistant");
  for (const end = Date.now() + 3_000; (await messages()).length < 10 && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual((await messages()).map((payload) => [payload.uuid, payload.user_message_uuid, payload.user_message_uuids]), [
    ...["u-1", "a-1", "u-had"].map((uuid) => [uuid, undefined, undefined]),
    ["a-had", "u-had", ["u-had"]],
    ["u-2", undefined, undefined],
    ["a-call", "u-2", ["u-2"]],
    ...["u-result", "a-2", "u-3"].map((uuid) => [uuid, undefined, undefined]),
    ["a-3", "u-3", ["u-3"]],
  ]);
});

test("a paused run that went on without this terminal: its end or its question is said; what was typed for the wake goes on with the ended run, and never answers a question it was not typed for", async (t) => {
  const { run, shim, notices, drawn, type } = await sessionLost(t, { ended: "completed", answer: "Done elsewhere." });
  run.leave(1000, "the run is paused");
  await until(() => shim.paused);
  assert.equal((await type("typed-1", "go on")).status, 200);
  assert.deepEqual([run.posts, (await notices()).slice(1), await drawn(), shim.ended], [[{ content: "go on", key: "typed-1" }], [ENDED], [["assistant", "Done elsewhere."]], false]);

  const asks = await sessionLost(t, ASKS);
  asks.run.leave(1000, "the run is paused");
  await until(() => asks.shim.paused);
  const refused = await asks.type("typed-1", "go on");
  assert.notEqual(refused.status, 200);
  assert.match(refused.body, /your message was not sent: the run asks you: Which color\?/);
  assert.deepEqual([asks.run.posts, (await asks.notices()).slice(1)], [[], [ASKED]]);
  assert.equal((await asks.type("typed-2", "green")).status, 200);
  assert.deepEqual(asks.run.posts, [{ content: "green", key: "typed-2" }]);
});

test("a message sent without a session and refused is said in the run's words, and the question stands; one with no answer goes again under its key", async (t) => {
  const { run, notices, type, dialed } = await sessionLost(t, ASKS);
  run.leave();
  await dialed();
  run.answers.push({ refused: "this run's budget is spent" }, { refused: "someone else answered" }, { refused: "the server did not answer", unsure: true });
  for (const [uuid, words] of [["typed-1", /this run's budget is spent/], ["typed-2", /someone else answered/], ["typed-3", /the server did not answer/]]) {
    const refused = await type(uuid, "green");
    assert.notEqual(refused.status, 200);
    assert.match(refused.body, words);
  }
  await dialed();
  assert.deepEqual(await notices(), [ASKED], "said once, and it stands");
  assert.equal((await type("typed-4", "green")).status, 200);
  assert.deepEqual(run.posts.map((one) => one.key), ["typed-1", "typed-2", "typed-3", "typed-3"]);
});

test("a message is written for what the terminal said alone: a run past it takes nothing, the terminal reads it again at once, and a key goes again to the same question only", async (t) => {
  const next = { ...ASKS, id: "2026-01-01T00:01:00.000Z", at: "2026-01-01T00:01:00.000Z" };
  const asks = await sessionLost(t, ASKS);
  asks.run.leave();
  await asks.dialed();
  // Answered elsewhere, and asked the next question, before this terminal read it.
  asks.run.answers.push({ moved: true, now: next });
  const refused = await asks.type("typed-1", "green");
  assert.notEqual(refused.status, 200);
  assert.match(refused.body, /your message was not sent: the run has gone on meanwhile/);
  await asks.dialed();
  assert.deepEqual(await asks.notices(), [ASKED, ASKED], "the next question is said");
  asks.run.answers.push({ refused: "the server did not answer", unsure: true });
  await asks.type("typed-2", "green");
  // The answer had arrived all the same, and the run asks once more: the same words are a new message.
  asks.run.now = ASKS;
  await asks.dialed();
  assert.equal((await asks.type("typed-3", "green")).status, 200);
  assert.deepEqual([asks.run.posts.map((one) => one.key), asks.run.to], [["typed-1", "typed-2", "typed-3"], [ASKS.id, next.id, ASKS.id]]);

  const over = await sessionLost(t, { ended: "completed" });
  over.run.leave();
  await until(() => over.shim.paused);
  over.run.answers.push({ refused: "the server did not answer", unsure: true });
  await over.type("typed-1", "go on");
  await until(() => over.shim.paused);
  // At a question by now, with that message or without: the server would take the words for its answer, so they are not sent.
  over.run.now = ASKS;
  assert.match((await over.type("typed-2", "go on")).body, /your message was not sent a second time: the run has gone on meanwhile/);
  await over.dialed(1);
  for (const end = Date.now() + 3_000; (await over.notices()).length < 2 && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual([await over.notices(), over.run.to], [[ENDED, ASKED], ["completed"]]);
  const elsewhere = await sessionLost(t, { ended: "completed" });
  elsewhere.run.leave();
  await until(() => elsewhere.shim.paused);
  elsewhere.run.now = ASKS;
  assert.match((await elsewhere.type("typed-1", "go on")).body, /your message was not sent: the run has gone on meanwhile/);
  assert.deepEqual(elsewhere.run.to, []);
});

test("the run refuses later a message sent without a session: it is named by its words", async (t) => {
  const { run, shim, type, dialed } = await sessionLost(t, ASKS);
  run.leave();
  await dialed();
  await type("typed-1", "green");
  assert.deepEqual(shim.refusedHere([{ message_id: "message-1", reason: "the run was stopped" }, { message_id: "message-9", reason: "another's" }]), ['your message "green": the run was stopped']);
});

test("a turn that ended while the line was cut: its answer is shown from the run's read, once, before the words on the end; one drawn before the cut is not shown again", async (t) => {
  const { run, hub, shim, shown, drawn, type } = await sessionLost(t, { ended: "completed", answer: "All 12 pass.\n" });
  const before = type("typed-0", "run them");
  await until(() => hub.got.length === 1);
  hub.send({ ack: hub.got[0].ack });
  assert.equal((await before).status, 200);
  run.leave();
  await until(() => shim.paused);
  assert.deepEqual((await shown())[0].user_message_uuids, ["typed-0"], "drawn above the answer, not under it");
  assert.deepEqual((await shown()).map((payload) => payload.message?.content[0].text ?? payload.content ?? payload.type), ["All 12 pass.", ENDED, "result"]);
  run.back(modelSaid("reply-1", "All 12 pass."), userSaid("copy-1", "thanks"), modelSaid("reply-2", "Any time."));
  await type("typed-1", "thanks");
  await until(() => !shim.paused);
  for (const end = Date.now() + 3_000; (await drawn()).length < 2 && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(await drawn(), [["assistant", "All 12 pass."], ["assistant", "Any time."]]);
  // Drawn live, then the end: nothing to show.
  run.now = { ended: "completed", answer: "Bye." };
  hub.send({ message: modelSaid("reply-3", "Bye.\n") });
  run.leave();
  await until(() => shim.paused);
  assert.equal((await drawn()).filter(([, text]) => text.trim() === "Bye.").length, 1);
});

test("the session closes for the run's end before the run's record says so: the TUI stays, and the end is said once a later read has it", async (t) => {
  const { run, shim, notices, dialed, isOver } = await sessionLost(t, {});
  run.leave(1000, "the run ended");
  await dialed();
  assert.deepEqual([await notices(), isOver()], [[], false]);
  run.now = { ended: "stopped" };
  await until(() => shim.paused);
  assert.deepEqual([await notices(), isOver()], [[STOPPED], false]);
});

test("a run that is over, by the read at its close or after a lost connection, closes the TUI", async (t) => {
  for (const [code, reason] of [[1000, "the run ended"], [1006, ""]]) {
    const { run, shim } = await sessionLost(t, { over: true });
    run.leave(code, reason);
    const how = await shim.closed;
    assert.equal(how.code ?? how.error.status, code === 1000 ? 1000 : 404);
  }
});

test("a message with a picture where the run takes words alone: refused in words, and nothing is sent", async (t) => {
  const { run, type, dialed } = await sessionLost(t, ASKS);
  run.leave();
  await dialed();
  const refused = await type("typed-1", [{ type: "text", text: "like this" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }]);
  assert.notEqual(refused.status, 200);
  assert.match(refused.body, /agentrun: the run takes text alone from a terminal: no image or file is sent/);
  assert.deepEqual(run.posts, []);
});

test("/compact, /mcp and /agents at a question are refused without sending, and the answer typed next goes in once", async (t) => {
  const { run, type, dialed } = await sessionLost(t, ASKS);
  run.leave();
  await dialed();
  for (const [i, words] of ["/compact", "/compact keep the plan", "/mcp", "/agents"].entries()) {
    const refused = await type(`typed-${i + 1}`, words);
    assert.notEqual(refused.status, 200);
    assert.match(refused.body, /does nothing here\. Nothing was sent/);
  }
  assert.deepEqual(run.posts, []);
  assert.equal((await type("typed-5", "green")).status, 200);
  assert.deepEqual(run.posts, [{ content: "green", key: "typed-5" }]);
});

test("/compact after a run ended is refused without sending, and the message typed next goes in once", async (t) => {
  const { run, shim, type } = await sessionLost(t, { ended: "completed" });
  run.leave();
  await until(() => shim.paused);
  const refused = await type("typed-1", "/compact");
  assert.notEqual(refused.status, 200);
  assert.match(refused.body, /does nothing here\. Nothing was sent/);
  assert.deepEqual(run.posts, []);
  assert.equal((await type("typed-2", "go on")).status, 200);
  assert.deepEqual(run.posts, [{ content: "go on", key: "typed-2" }]);
});

test("'/agents is the folder' at a question goes in as the answer", async (t) => {
  const { run, type, dialed } = await sessionLost(t, ASKS);
  run.leave();
  await dialed();
  assert.equal((await type("typed-1", "/agents is the folder")).status, 200);
  assert.deepEqual(run.posts, [{ content: "/agents is the folder", key: "typed-1" }]);
});

/** A refusal for now only, as `post` answers it. */
const notNow = (ms = 30) => ({ refused: "The server is busy.", ms, sentence: "It goes in by itself in about 1 s. Keep this terminal open until then." });
const BEHIND = "agentrun: your message was not sent: the one before it did not go in";
const untilRead = async (check) => {
  for (const end = Date.now() + 3000; !(await check()); await sleep(10)) if (Date.now() > end) throw new Error("timed out");
};
/** A shim on an ended run, its first POSTs answered by `answers`. */
async function endedShim(t, answers, options) {
  const made = await sessionLost(t, {}, options);
  made.run.now = { ended: "completed" };
  made.run.answers.push(...answers);
  made.run.leave();
  await untilRead(async () => (await made.notices()).some((words) => words.includes("ended while this terminal was away")));
  return made;
}

test("a message kept for the server's wait, longer than the TUI waits: answered at once, sent once more, and drawn once", async (t) => {
  const { run, type, drawn, notices } = await endedShim(t, [notNow(150)], { holdMs: 20 });
  assert.equal((await type("typed-1", "fix the tests")).status, 200);
  await until(() => run.posts.length === 2);
  assert.deepEqual(run.posts, [{ content: "fix the tests", key: "typed-1" }, { content: "fix the tests", key: "typed-1" }]);
  run.back({ type: "user", uuid: "theirs", message: { role: "user", content: "fix the tests" } });
  await sleep(200);
  assert.equal((await drawn()).filter(([, text]) => text === "fix the tests").length, 0, "the TUI drew it as typed: no copy of the run's");
  assert.equal((await notices()).filter((words) => words === "agentrun: The server is busy. It goes in by itself in about 1 s. Keep this terminal open until then.").length, 1);
  assert.doesNotMatch((await notices()).join("\n"), /out of reach|still waking/);
});

test("a second message typed while one is kept goes in after it, and not at all when the first is given back", async (t) => {
  const taken = await endedShim(t, [notNow(200)]);
  const first = taken.type("typed-1", "one");
  await until(() => taken.run.posts.length === 1);
  const second = taken.type("typed-2", "two");
  await sleep(50);
  assert.deepEqual([taken.run.posts.length, taken.hub.got.length], [1, 0]);
  assert.equal((await first).status, 200);
  taken.run.back();
  await until(() => taken.hub.got.length === 1);
  taken.hub.send({ ack: taken.hub.got[0].ack });
  assert.equal((await second).status, 200);
  assert.deepEqual([taken.run.posts.map((post) => post.content), taken.hub.got[0].event.uuid], [["one", "one"], "typed-2"]);

  const back = await endedShim(t, [notNow(200), { refused: "Still busy." }]);
  const one = back.type("typed-1", "one");
  await until(() => back.run.posts.length === 1);
  const two = back.type("typed-2", "two");
  assert.match((await one).body, /Still busy\./);
  assert.ok((await two).body.includes(BEHIND), (await two).body);
  assert.equal(back.run.posts.length, 2);
  // What is typed after that is a message like any other.
  assert.equal((await back.type("typed-3", "three")).status, 200);
  assert.equal(back.run.posts.at(-1).content, "three");
});

test("a kept message is not sent again once the run has gone on, or the terminal closed", async (t) => {
  const moved = await endedShim(t, [notNow(100)]);
  const answer = moved.type("typed-1", "go on");
  await until(() => moved.run.posts.length === 1);
  moved.run.now = {};
  assert.match((await answer).body, /your message was not sent: the run has gone on meanwhile/);
  assert.equal(moved.run.posts.length, 1);

  const left = await endedShim(t, [notNow(100)], { holdMs: 20 });
  assert.equal((await left.type("typed-1", "go on")).status, 200);
  assert.deepEqual(left.shim.unsent, ["go on"]);
  left.shim.close();
  await sleep(250);
  assert.deepEqual([left.run.posts.length, left.shim.unsent], [1, ["go on"]]);
});

test("words sent again after a lost answer and then kept are not named as not sent: `unsure` names them", async (t) => {
  const { shim, type } = await endedShim(t, [{ refused: "no answer came", unsure: true }, notNow(5_000)], { holdMs: 20 });
  assert.equal((await type("typed-1", "go on")).status, 422);
  assert.equal((await type("typed-2", "go on")).status, 200);
  await sleep(100);
  assert.deepEqual([shim.unsent, shim.unsure], [[], "go on"]);
  shim.close();
  assert.deepEqual([shim.unsent, shim.unsure], [[], "go on"]);
});

test("words sent again after a lost answer keep their key when the server then says not yet, however long the wait", async (t) => {
  const lost = { refused: "no answer came", unsure: true };
  for (const [refusal, posts] of [[[{ refused: "Come back later.", about: "20 min" }], 3], [[notNow(), { refused: "Still busy.", about: "1 s", ms: 30 }], 4]]) {
    const { run, type } = await endedShim(t, [lost, ...refusal]);
    for (const uuid of ["typed-1", "typed-2"]) assert.equal((await type(uuid, "go on")).status, 422);
    assert.equal((await type("typed-3", "go on")).status, 200);
    assert.deepEqual(run.posts.map((post) => post.key), Array(posts).fill("typed-1"));
  }
});

/** A shim whose run's live messages carry ids and names as the run sends them, and the times its results reach the TUI with. */
async function timed(t) {
  const { hub, post, events } = await shimOf(t, standIn({ history: [], open: false }));
  await until(() => hub.sockets.length === 1);
  const id = (n) => `0190a000-0000-7000-8000-${String(n).padStart(12, "0")}`;
  return {
    hub, id,
    async type(n) {
      const before = hub.got.length;
      const sending = post({ type: "user", uuid: id(n), message: { role: "user", content: `message ${n}` } });
      await until(() => hub.got.length > before);
      hub.send({ ack: hub.got.at(-1).ack });
      assert.equal((await sending).status, 200);
    },
    // An answer names the messages it took (attach.ts), the runner's own words none.
    answers: (...took) => hub.send({ message: { type: "assistant", uuid: `answer-${took}-${hub.got.length}`, message: { id: `m-${took}`, role: "assistant", content: [{ type: "text", text: `answer to ${took}` }] }, ...(took.length ? { user_message_uuid: id(took.at(-1)), user_message_uuids: took.map(id) } : {}) } }),
    async ends(uuid, duration_ms, more = {}) {
      hub.send({ message: { type: "result", subtype: "success", is_error: false, duration_ms, uuid, ...more } });
      const all = async () => (await events()).data.map((e) => e.payload);
      return (await all()).find((p) => p.uuid === uuid);
    },
  };
}

test("the time under an answer counts from when its message was typed here, and never from before the turn before it ended", async (t) => {
  const { type, answers, ends } = await timed(t);
  await type(1);
  await sleep(1_200);
  answers(1);
  const first = await ends("res-1", 300, { duration_api_ms: 250, usage: { output_tokens: 7 } });
  assert.ok(first.duration_ms >= 1_200, `expected >= 1200, got ${first.duration_ms}`);
  assert.deepEqual([first.duration_api_ms, first.usage], [250, { output_tokens: 7 }]);

  // Two typed one after another: the second waits for the first's turn.
  await type(2);
  await type(3);
  await sleep(1_000);
  answers(2);
  assert.ok((await ends("res-2", 300)).duration_ms >= 1_000);
  await sleep(350);
  answers(3);
  const third = await ends("res-3", 100);
  assert.ok(third.duration_ms >= 350 && third.duration_ms < 950, `counts from the first's end, got ${third.duration_ms}`);

  // One taken in the middle of a turn: the turn began with the first.
  await type(4);
  await sleep(400);
  answers(4);
  await type(5);
  answers(5);
  assert.ok((await ends("res-4", 10)).duration_ms >= 400);

  // A stopped turn, or a run at rest, stays at 0; a longer time of the run's own stays as it came.
  await type(6);
  await sleep(100);
  answers(6);
  assert.equal((await ends("res-0", 0)).duration_ms, 0);
  await type(7);
  answers(7);
  assert.equal((await ends("res-long", 60_000)).duration_ms, 60_000);
});

test("a message no turn answered, and a turn that answers none, leave the time under the other answers right", async (t) => {
  const { type, answers, ends } = await timed(t);
  await type(1);
  await type(2);
  answers(1);
  await ends("res-1", 10);
  // Nobody answers 2. Later the person types 3: the time since does not count.
  await sleep(1_000);
  await type(3);
  answers(3);
  const third = await ends("res-3", 10);
  assert.ok(third.duration_ms < 900, `the rest between two turns counted: ${third.duration_ms}`);
  // The run's own words get an answer while 4 waits: its time stays as it came, and 4 keeps its own.
  await type(4);
  await sleep(300);
  answers();
  assert.equal((await ends("res-own", 20)).duration_ms, 20);
  await sleep(300);
  answers(4);
  const fourth = await ends("res-4", 10);
  assert.ok(fourth.duration_ms >= 290 && fourth.duration_ms < 900, `got ${fourth.duration_ms}`);
});

test("a connection lost and back within a turn leaves the turn's time as it was; back in a later turn, that one's own counts", async (t) => {
  const { hub, id, type, answers, ends } = await timed(t);
  const back = async (...history) => {
    const { attaches } = hub;
    hub.history = { history, open: true };
    hub.drop(1006);
    await until(() => hub.attaches > attaches);
    await sleep(50);
  };
  // As the run's history has it: under the time Claude Code took it, later than it was typed.
  const taken = (n) => ({ type: "user", uuid: id(n), timestamp: new Date().toISOString(), message: { role: "user", content: `message ${n}` } });
  for (const [n, inHistory] of [[1, true], [2, false]]) {
    await type(n);
    await sleep(600);
    answers(n);
    await back(...(inHistory ? [taken(n)] : []));
    const { duration_ms } = await ends(`res-${n}`, 20);
    assert.ok(duration_ms >= 600 && duration_ms < 1_500, `in the history ${inHistory}: ${duration_ms}`);
  }
  await type(3);
  await sleep(600);
  answers(3);
  await back(taken(3), taken(4));
  assert.ok((await ends("res-4", 20)).duration_ms < 500, "the turn that began meanwhile has its own time");
});

test("a connection back in a turn a new message woke counts that turn, not the last one the history holds", async (t) => {
  for (const [ended, timed_] of [["its result was shown", true], ["its result was shown", false], ["the run was at rest", true], ["the run was at rest", false]]) {
    const { hub, id, answers, ends } = await timed(t);
    const back = async (open, ...history) => {
      const { attaches } = hub;
      hub.history = { history, open };
      hub.drop(1006);
      await until(() => hub.attaches > attaches);
      await sleep(50);
    };
    // Message 1 is a minute old by the time the run is woken.
    const old = { type: "user", uuid: id(1), timestamp: new Date(Date.now() - 60_000).toISOString(), message: { role: "user", content: "message 1" } };
    if (ended === "its result was shown") {
      hub.send({ message: old });
      answers(1);
      await ends("res-1", 10);
    } else await back(false, old);
    await sleep(1_500); // the run is paused
    await back(true, old);
    hub.send({ message: { type: "user", uuid: id(2), ...(timed_ ? { timestamp: new Date().toISOString() } : {}), message: { role: "user", content: "message 2" } } });
    await sleep(200);
    answers(2);
    const { duration_ms } = await ends("res-2", 20);
    if (timed_) assert.ok(duration_ms >= 200 && duration_ms < 1_200, `${ended}: ${duration_ms}`);
    else assert.equal(duration_ms, 20, ended);
  }
});

test("a message from elsewhere counts from its own time where it has one; else the time stays as it came", async (t) => {
  const { hub, id, answers, ends } = await timed(t);
  const elsewhere = (n, more) => hub.send({ message: { type: "user", uuid: id(n), message: { role: "user", content: `from elsewhere ${n}` }, ...more } });
  elsewhere(1, { timestamp: new Date(Date.now() - 1_200).toISOString() });
  answers(1);
  assert.ok((await ends("res-1", 300)).duration_ms >= 1_150);
  elsewhere(2);
  await sleep(200);
  answers(2);
  assert.equal((await ends("res-2", 50)).duration_ms, 50);
});

/** A shim on a mocked clock, its terminal on the live stream. `passes(ms)`: once `ms` have passed, how many starts of an
 *  answer (`message_start`) the terminal has had in all. */
async function watched(t, make = () => shimOf(t)) {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const shim = await make();
  const { res } = await shim.call("GET", `/v1/code/sessions/${SESSION}/events/stream`, undefined, { stream: true });
  t.after(() => res.destroy());
  let text = "";
  res.on("data", (chunk) => (text += chunk));
  const all = () => [...text.matchAll(/^data: (.*)$/gm)].map((m) => JSON.parse(m[1]).payload);
  const isStart = (one) => one?.type === "stream_event" && one.event.type === "message_start";
  const starts = () => all().filter(isStart);
  /** The starts and the ends of turns the terminal has had since the history, in order: an end the run sent by its id, one
   *  of the shim's own "end". */
  const turns = () => all().flatMap((one) => (isStart(one) ? ["starts"] : one?.type === "result" ? [one.uuid.startsWith("r-") ? one.uuid : "end"] : [])).slice(1);
  let marks = 0;
  // A notice of the shim's own behind what the time made: once it is on the stream, so is all before it.
  const passes = async (ms) => {
    t.mock.timers.tick(ms);
    const mark = `mark-${++marks}.`;
    shim.shim.note(mark);
    await until(() => text.includes(mark));
    return starts().length;
  };
  // The shim and the stream clear their timers a moment after they close. That has to happen under this test's mocked
  // clock: a later one would take such a timer for one of its own.
  t.after(() => new Promise((resolve) => setTimeout(resolve, 20)));
  /** The words the terminal was given of the answer `id`, message by message. */
  const words = (id) => all().flatMap((one) => (one?.type === "assistant" && one.message.id === id ? one.message.content.map((block) => block.text) : []));
  return { ...shim, all, starts, turns, passes, words };
}

test("while a turn works the terminal is given the sign of work again every 2 seconds: a dialog closed in it takes the sign away, and nothing says so", async (t) => {
  const { hub, passes, starts } = await watched(t);
  hub.send({ live: { starts: true } });
  hub.send({ message: callOf("t-1") });
  assert.equal(await passes(1_999), 1);
  assert.equal(await passes(1), 2);
  assert.equal(await passes(2_000), 3);
  const again = starts().at(-1);
  assert.deepEqual([again.event.message.role, again.event.message.content, again.parent_tool_use_id], ["assistant", [], null], "as at the turn's start");
  assert.deepEqual(hub.got, [], "nothing of it reaches the run");
  // Again once an answer written meanwhile is whole.
  hub.send({ live: { id: "m-2", at: 0, text: "one" } });
  hub.send({ message: { type: "assistant", uuid: "u-2", message: { id: "m-2", role: "assistant", content: [{ type: "text", text: "one" }] } } });
  assert.equal(await passes(0), 4, "the answer's own start");
  assert.equal(await passes(2_000), 5);
});

test("no sign of work is given again after the turn's result", async (t) => {
  const { hub, passes } = await watched(t);
  hub.send({ live: { starts: true } });
  hub.send({ message: callOf("t-1") });
  hub.send({ message: ended("r-1") });
  assert.equal(await passes(10_000), 1);
});

test("no sign of work is given in a run opened between two turns", async (t) => {
  const { passes } = await watched(t);
  assert.equal(await passes(10_000), 0);
});

test("a server that says no turn's start: a piece of an answer says that a turn works", async (t) => {
  const { hub, passes } = await watched(t);
  hub.send({ live: { id: "m-1", at: 0, text: "one" } });
  hub.send({ message: callOf("t-1") });
  assert.equal(await passes(2_000), 2);
});

test("no sign of work is given for a message the run sends again after the history of a run between two turns", async (t) => {
  const { hub, passes } = await watched(t);
  // As the run does with what its journal did not have yet when the history was read.
  hub.send({ message: callOf("t-1") });
  assert.equal(await passes(10_000), 0);
});

test("no sign of work is given to a terminal that joins a turn the run shows nobody at work: its sub-agents alone work", async (t) => {
  const { passes } = await watched(t, () => shimOf(t, standIn({ history: [callOf("t-1")], open: true })));
  assert.equal(await passes(10_000), 0);
});

test("no sign of work is given between the pieces of an answer", async (t) => {
  const { hub, passes } = await watched(t);
  hub.send({ live: { starts: true } });
  hub.send({ live: { id: "m-1", at: 0, text: "one " } });
  assert.equal(await passes(10_000), 2, "the turn's start and the answer's");
  hub.send({ live: { id: "m-1", at: 0, text: "two" } });
  assert.equal(await passes(10_000), 2);
});

for (const [what, now] of [["asks a question", ASKS], ["waits for an approval", { waits: "waits for your approval of deploy in the console" }], ["has ended", { ended: "completed" }], ["was stopped", { ended: "stopped" }]]) {
  test(`no sign of work is given while the run ${what}`, async (t) => {
    const { hub, run, notices, passes } = await watched(t, () => sessionLost(t, now));
    hub.send({ live: { starts: true } });
    assert.equal(await passes(0), 1);
    run.leave();
    for (const end = Date.now() + 3_000; !(await notices()).some((words) => !words.startsWith("mark-")) && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(await passes(10_000), 1);
  });
}

test("no sign of work is given while the run is paused", async (t) => {
  const { hub, shim, passes } = await watched(t);
  hub.send({ live: { starts: true } });
  assert.equal(await passes(0), 1);
  hub.sockets.at(-1).close(1000, "the run is paused");
  await until(() => shim.paused);
  assert.equal(await passes(10_000), 1);
});

test("no sign of work is given once the line to the run is lost, until the run says again that a turn runs", async (t) => {
  const hub = standIn();
  const { post, passes } = await watched(t, () => shimOf(t, hub));
  hub.send({ live: { starts: true } });
  assert.equal(await passes(0), 1);
  // An Esc whose answer the line takes with it: the run may still work, and says so when the line is back.
  await post({ type: "control_request", request_id: "esc-1", request: { subtype: "interrupt" } });
  hub.history = undefined;
  hub.drop(1006);
  await until(() => hub.sockets.length === 2);
  assert.equal(await passes(10_000), 1);
  hub.send({ history: [], open: true });
  assert.equal(await passes(0), 2);
  hub.send({ live: { starts: true } });
  assert.equal(await passes(0), 3);
  assert.equal(await passes(2_000), 4);
});

test("no sign of work is given once Esc asked for a stop: not while the turn winds down, and the next turn has it", async (t) => {
  const { hub, post, passes } = await watched(t);
  hub.send({ live: { starts: true } });
  hub.send({ message: callOf("t-1") });
  await post({ type: "control_request", request_id: "esc-1", request: { subtype: "interrupt" } });
  hub.send({ message: { type: "control_response", response: { subtype: "success", request_id: "esc-1" } } });
  hub.send({ message: resultOf("t-1") });
  assert.equal(await passes(10_000), 1);
  hub.send({ message: ended("r-1") });
  // The next turn, also one of which only a piece of an answer says that it works.
  hub.send({ live: { id: "m-2", at: 0, text: "one" } });
  hub.send({ message: callOf("t-2", "m-2") });
  assert.equal(await passes(2_000), 3);
});

test("a stop the run refuses leaves the turn working: its words are said, and the terminal is told of an end, so that it sends the next Esc on, and shown at work again", async (t) => {
  const { hub, post, passes, turns, words, all } = await watched(t);
  hub.send({ live: { starts: true } });
  hub.send({ live: { id: "m-1", at: 0, text: "Half of " } });
  await post({ type: "control_request", request_id: "esc-1", request: { subtype: "interrupt" } });
  await passes(2_000);
  const had = turns().length;
  hub.send({ message: { type: "control_response", response: { subtype: "error", request_id: "esc-1", error: "agentrun: not stopped" } } });
  await passes(0);
  // The second start is that of the answer, which is still being written: what was drawn of it is drawn again.
  assert.deepEqual(turns().slice(had), ["end", "starts", "starts"]);
  assert.equal(all().filter((one) => one?.event?.delta?.text === "Half of ").length, 2);
  assert.equal(all().filter((one) => one?.type === "system" && JSON.stringify(one).includes("agentrun: not stopped")).length, 1);
  hub.send({ message: says("m-1", "a-1", "Half of an answer.") });
  await passes(0);
  assert.deepEqual(words("m-1"), ["Half of an answer."]);
  assert.equal(await passes(2_000), await passes(0));
  assert.deepEqual(turns().slice(had + 3), ["starts"]);
});

test("an Esc that stopped no turn, only a message not begun, leaves the next turn its sign of work", async (t) => {
  const { hub, post, passes } = await watched(t);
  await post({ type: "control_request", request_id: "esc-1", request: { subtype: "interrupt" } });
  hub.send({ live: { starts: true } });
  assert.equal(await passes(0), 1);
  assert.equal(await passes(2_000), 2);
});

const pressEsc = ({ post }, id) => post({ type: "control_request", request_id: id, request: { subtype: "interrupt" } });
/** Types a message, which the run takes, or refuses with `refusal`. */
const typeOne = async ({ hub, post }, uuid, refusal) => {
  const at = hub.got.length;
  const sent = post({ type: "user", uuid, message: { role: "user", content: `typed as ${uuid}` } });
  await until(() => hub.got.length > at);
  hub.send({ ack: hub.got.at(-1).ack, ...(refusal ? { error: { message: refusal } } : {}) });
  await sent;
};

test("a message waits behind the turn Esc stops: the terminal is told at once that the turn ended, so that it sends the next Esc on, and is shown at work until that message has ended too", async (t) => {
  for (const early of [true, false]) await t.test(early ? "Esc again before the turn has ended" : "Esc again after it", async (t) => {
    const w = await watched(t);
    const { hub, turns, passes } = w;
    hub.send({ live: { starts: true } });
    hub.send({ message: callOf("t-1") });
    await typeOne(w, "two");
    await passes(0);
    assert.deepEqual(turns(), ["starts"]);
    await pressEsc(w, "esc-1");
    await passes(0);
    assert.deepEqual(turns(), ["starts", "end", "starts"]);
    if (early) await pressEsc(w, "esc-2");
    hub.send({ message: ended("r-1") });
    await passes(0);
    assert.deepEqual(turns().slice(3), early ? ["r-1"] : ["r-1", "starts"]);
    if (!early) await pressEsc(w, "esc-2");
    hub.send({ message: ended("r-2") });
    await passes(10_000);
    assert.deepEqual(turns().slice(3), early ? ["r-1", "r-2"] : ["r-1", "starts", "r-2"]);
    assert.deepEqual(hub.got.flatMap(({ event }) => (event.type === "control_request" ? [event.request_id] : [])), ["esc-1", "esc-2"]);
  });
});

test("one Esc with a message waiting: the terminal is shown at work until that message's turn begins, and no longer than a moment when it does not", async (t) => {
  for (const begins of [true, false]) await t.test(begins ? "it begins" : "it does not", async (t) => {
    const w = await watched(t, () => shimOf(t, standIn(), { nextMs: 60 }));
    const { hub, turns, passes } = w;
    hub.send({ live: { starts: true } });
    await typeOne(w, "two");
    await pressEsc(w, "esc-1");
    hub.send({ message: ended("r-1") });
    if (begins) hub.send({ live: { starts: true } });
    await passes(0);
    const had = ["starts", "end", "starts", "r-1", "starts"];
    assert.deepEqual(turns(), begins ? [...had, "starts"] : had);
    await sleep(120);
    await passes(2_000);
    assert.deepEqual(turns().slice(had.length), begins ? ["starts", "starts"] : ["end"]);
  });
});

test("a message typed while there was no line waits behind the turn that went on: the terminal sends the second Esc on as well", async (t) => {
  const hub = standIn();
  const w = await watched(t, () => shimOf(t, hub));
  hub.send({ live: { starts: true } });
  hub.history = undefined;
  hub.drop(1006);
  await until(() => hub.sockets.length === 2);
  const sent = typeOne(w, "two");
  await sleep(150); // it waits in the shim
  hub.send({ history: [], open: true });
  await sent;
  hub.send({ live: { starts: true } });
  await w.passes(0);
  const had = w.turns().length;
  await pressEsc(w, "esc-1");
  await w.passes(0);
  assert.deepEqual(w.turns().slice(had), ["end", "starts"]);
});

test("two messages wait, and Esc is pressed after the stopped turn has ended: the terminal is shown at work for the second as long as for the first, never for good", async (t) => {
  const w = await watched(t, () => shimOf(t, standIn(), { nextMs: 300 }));
  const { hub, turns, passes } = w;
  hub.send({ live: { starts: true } });
  await typeOne(w, "two");
  await typeOne(w, "three");
  await pressEsc(w, "esc-1");
  hub.send({ message: ended("r-1") });
  await passes(0);
  await sleep(200);
  await pressEsc(w, "esc-2");
  await sleep(200);
  await passes(0);
  const had = ["starts", "end", "starts", "r-1", "starts", "end", "starts"];
  assert.deepEqual(turns(), had);
  await pressEsc(w, "esc-3");
  await sleep(200);
  await passes(0);
  assert.deepEqual(turns().slice(had.length), ["end"]);
});

test("a stop the run refuses after a second Esc leaves the turn its sign of work", async (t) => {
  const w = await watched(t);
  const { hub, passes } = w;
  hub.send({ live: { starts: true } });
  await typeOne(w, "two");
  await pressEsc(w, "esc-1");
  await pressEsc(w, "esc-2");
  assert.equal(await passes(2_000), 2);
  hub.send({ message: { type: "control_response", response: { subtype: "error", request_id: "esc-1", error: "agentrun: not stopped" } } });
  assert.equal(await passes(0), 3);
  assert.equal(await passes(2_000), 4);
});

/** The run's answer to an Esc. */
const answerEsc = ({ hub }, id, error) => hub.send({ message: { type: "control_response", response: { request_id: id, ...(error ? { subtype: "error", error } : { subtype: "success" }) } } });
const says = (id, uuid, ...texts) => ({ type: "assistant", uuid, message: { id, role: "assistant", content: texts.map((text) => ({ type: "text", text })) } });

test("the run could not keep the stop of a waiting message: the terminal is told of an end again, so that it sends the next Esc on, and that one is the same message's", async (t) => {
  const w = await watched(t, () => shimOf(t, standIn(), { nextMs: 60_000 }));
  const { hub, all, turns, passes } = w;
  hub.send({ live: { starts: true } });
  await typeOne(w, "two");
  await typeOne(w, "three");
  await pressEsc(w, "esc-1");
  answerEsc(w, "esc-1");
  hub.send({ message: ended("r-1") });
  await pressEsc(w, "esc-2");
  await passes(0);
  const had = turns().length;
  answerEsc(w, "esc-2", "agentrun: the message may not be stopped yet: stop it again");
  await passes(0);
  assert.deepEqual(turns().slice(had), ["end", "starts"]);
  assert.equal(all().filter((one) => one?.type === "system" && JSON.stringify(one).includes("stop it again")).length, 1);
  // Of "two" again: "three" waits for an Esc of its own still, and none waits behind that one.
  await pressEsc(w, "esc-3");
  answerEsc(w, "esc-3");
  await passes(0);
  assert.deepEqual(turns().slice(had + 2), ["end", "starts"]);
  await pressEsc(w, "esc-4");
  answerEsc(w, "esc-4");
  await passes(0);
  assert.deepEqual(turns().slice(had + 4), []);
});

test("the line is lost before the run has answered an Esc: that is said once it is back, while there is something to stop, and the terminal sends the next Esc on if the turn still runs", async (t) => {
  for (const [name, { answered = false, waits = false, open = true, late = false, wanted, said }] of Object.entries({
    "the turn still runs": { wanted: ["end", "starts"], said: 1 },
    "pressed while there was no line": { late: true, wanted: ["end", "starts"], said: 1 },
    "it is over": { open: false, wanted: ["end"], said: 0 },
    "it is over, and a message waited behind it": { open: false, waits: true, wanted: ["end"], said: 1 },
    "the run had answered": { answered: true, wanted: [], said: 0 },
  })) await t.test(name, async (t) => {
    const w = await watched(t);
    const { hub, all, turns, passes, words } = w;
    hub.send({ live: { id: "m-1", at: 0, text: "Half of " } });
    if (waits) await typeOne(w, "two");
    if (!late) await pressEsc(w, "esc-1");
    if (answered) answerEsc(w, "esc-1");
    await passes(0);
    const had = turns().length;
    // The line is lost once more before the history is in.
    hub.history = undefined;
    hub.drop(1006);
    await until(() => hub.sockets.length === 2);
    const back = { history: [typedOf("u-back", "who asked")], open };
    if (late) {
      hub.sockets.at(-1).readyState = 0;
      await pressEsc(w, "esc-1");
      hub.sockets.at(-1).readyState = 1;
      hub.send(back);
    } else {
      hub.history = back;
      hub.drop(1006);
    }
    await until(() => JSON.stringify(all()).includes("who asked"));
    await passes(0);
    assert.deepEqual(turns().slice(had), wanted);
    assert.equal(all().filter((one) => JSON.stringify(one ?? null).includes("before it answered your Esc")).length, said);
    if (answered || waits) return;
    // Nothing says that the answer was stopped, for the stop may never have arrived.
    hub.send({ message: says("m-1", "a-1", "Half of an answer.") });
    await passes(0);
    assert.deepEqual(words("m-1"), ["Half of an answer."]);
  });
});

test("an answer drawn as stopped before the message that waits, and whole all the same: only what was not drawn follows", async (t) => {
  /** An answer of which `pieces` were drawn when Esc stopped it, with a message waiting. */
  const cut = async (t, ...pieces) => {
    const w = await watched(t);
    for (const [at, text] of pieces) w.hub.send({ live: { id: "m-1", at, text } });
    await typeOne(w, "two");
    await pressEsc(w, "esc-1");
    answerEsc(w, "esc-1");
    return w;
  };
  await t.test("it comes in the history, after the line was lost", async (t) => {
    const { hub, words } = await cut(t, [0, "Half of "]);
    hub.history = { history: [says("m-1", "a-1", "Half of an answer.")], open: true };
    hub.drop(1006);
    await until(() => words("m-1").length === 2);
    assert.deepEqual(words("m-1"), ["Half of ", "an answer."]);
  });
  await t.test("a later part of it begins with the same words", async (t) => {
    const { hub, words, passes } = await cut(t, [0, "On"]);
    hub.send({ message: says("m-1", "a-1", "On the way.", "One more.") });
    await passes(0);
    assert.deepEqual(words("m-1"), ["On", " the way.", "One more."]);
  });
  await t.test("a part before it was whole", async (t) => {
    const w = await watched(t);
    w.hub.send({ live: { id: "m-1", at: 0, text: "First." } });
    w.hub.send({ message: says("m-1", "a-1", "First.") });
    w.hub.send({ live: { id: "m-1", at: 1, text: "Second ha" } });
    await typeOne(w, "two");
    await pressEsc(w, "esc-1");
    w.hub.send({ message: says("m-1", "a-2", "Second half.") });
    await w.passes(0);
    assert.deepEqual(w.words("m-1"), ["First.", "Second ha", "lf."]);
  });
});

test("a message sent a second time whose turn runs already waits behind none: Esc is that turn's, and the terminal hears of its end from the run alone", async (t) => {
  const hub = standIn({ history: [], open: false, again: true });
  const w = await watched(t, () => shimOf(t, hub));
  const uuid = randomUUID();
  const sent = w.post({ type: "user", uuid, message: { role: "user", content: "do it" } });
  await until(() => hub.got.length === 1);
  hub.history = { history: [typedOf(uuid, "do it")], open: true, again: true };
  hub.drop(1006);
  await until(() => hub.got.length === 2);
  assert.equal(hub.got[1].again, true);
  hub.send({ ack: hub.got[1].ack });
  await sent;
  hub.send({ live: { starts: true } });
  await w.passes(0);
  const had = w.turns().length;
  await pressEsc(w, "esc-1");
  answerEsc(w, "esc-1");
  hub.send({ message: ended("r-1") });
  await w.passes(0);
  assert.deepEqual(w.turns().slice(had), ["r-1"]);
});

test("no message waits behind the turn Esc stops: the terminal hears of its end from the run alone", async (t) => {
  const cases = {
    "the one typed is the turn's own": async (w) => {
      await typeOne(w, "one");
      w.hub.send({ live: { starts: true } });
    },
    "an answer has taken the one typed": async (w) => {
      w.hub.send({ live: { starts: true } });
      await typeOne(w, "two");
      w.hub.send({ message: { ...callOf("t-1"), user_message_uuids: ["two"] } });
    },
    "the run refused the one typed": async (w) => {
      w.hub.send({ live: { starts: true } });
      await typeOne(w, "two", "agentrun: refused here");
    },
    "the line is back in that turn, and no start of it was told": async (w) => {
      w.hub.history = { history: [], open: true };
      w.hub.drop(1006);
      await until(() => w.hub.sockets.length === 2);
      await sleep(30);
      await typeOne(w, "two");
      w.hub.send({ message: callOf("t-1") });
    },
    "an Esc before stopped the one typed": async (w) => {
      w.hub.send({ live: { starts: true } });
      await typeOne(w, "two");
      await pressEsc(w, "esc-a");
      await pressEsc(w, "esc-b");
      for (const id of ["r-a", "r-b"]) w.hub.send({ message: ended(id) });
      await typeOne(w, "three");
      w.hub.send({ live: { starts: true } });
    },
  };
  for (const [name, plays] of Object.entries(cases)) await t.test(name, async (t) => {
    const w = await watched(t);
    await plays(w);
    await w.passes(0);
    const had = w.turns().length;
    await pressEsc(w, "esc-1");
    await w.passes(0);
    assert.deepEqual(w.turns().slice(had), []);
    w.hub.send({ message: ended("r-1") });
    await w.passes(10_000);
    assert.deepEqual(w.turns().slice(had), ["r-1"]);
  });
});

test("a typed message refused late ends the terminal's wait, not the run's turn: the sign of work is given again", async (t) => {
  const hub = standIn();
  const { post, events, passes } = await watched(t, () => shimOf(t, hub, { holdMs: 50, redialMs: 500 }));
  // Typed while there is no line: answered before it goes in, so its refusal is a notice with an end of the wait behind it.
  hub.history = undefined;
  hub.drop(1006);
  await post({ type: "user", uuid: "typed-1", message: { role: "user", content: "and then this" } });
  await until(() => hub.sockets.length === 2);
  hub.send({ history: [], open: true });
  hub.send({ live: { starts: true } });
  await until(() => hub.got.length === 1);
  hub.send({ ack: hub.got[0].ack, error: { message: "agentrun: refused here" } });
  for (const end = Date.now() + 3_000; (await events()).data[0].payload.type !== "result" && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal((await events()).data[0].payload.type, "result");
  const had = await passes(0);
  assert.equal(await passes(2_000), had + 1);
});

test("the timer for the sign of work keeps no program alive and ends when the shim closes", async (t) => {
  // The timers the shim makes, and what is done with each. Restored before the mocked clock is (in `after`), so that the
  // real one is what stays.
  const made = new Map();
  t.after(() => t.mock.restoreAll());
  const spied = () => {
    const { setInterval: set, clearInterval: clear } = globalThis;
    t.mock.method(globalThis, "setInterval", (run, ms, ...args) => {
      const timer = set(run, ms, ...args);
      const did = { ms, unref: false, cleared: false };
      const unref = timer.unref.bind(timer);
      timer.unref = () => ((did.unref = true), unref());
      made.set(timer, did);
      return timer;
    });
    t.mock.method(globalThis, "clearInterval", (timer) => {
      if (made.has(timer)) made.get(timer).cleared = true;
      clear(timer);
    });
    return shimOf(t);
  };
  const { hub, shim, passes, starts } = await watched(t, spied);
  hub.send({ live: { starts: true } });
  assert.equal(await passes(0), 1);
  const working = [...made.values()].filter((one) => one.ms === 2_000);
  assert.deepEqual(working, [{ ms: 2_000, unref: true, cleared: false }]);
  shim.close();
  assert.equal(working[0].cleared, true);
  t.mock.timers.tick(10_000);
  assert.equal(starts().length, 1);
});

const HELD = { history: fixture("history.jsonl"), open: false, again: true, questions: true };
const AT = "2026-01-01T00:00:00.000Z";
const LATER_AT = "2026-01-01T00:01:00.000Z";
const WHICH = "Which colour? [Blue, Green]";
const WHICH_SAID = `agentrun: the run asks you: ${WHICH} Your next message here is the answer.`;
const heldAsk = (asked_at = AT, text = WHICH) => ({ question: { text, asked_at } });
/** A shim on a line that stays up, whose run names its questions: `typed` sends a turn and answers with what the TUI got
 *  once the run answered its frame (`refused`: the ack's error). */
async function heldShim(t, history = HELD, options = {}) {
  const hub = standIn(history);
  const made = await shimOf(t, hub, options);
  const notices = async () => (await made.events("limit=500&sort_order=asc")).data.map((event) => event.payload).filter((payload) => payload.subtype === "informational").map((payload) => payload.content);
  let turns = 0;
  const typed = async (content, refused) => {
    const sent = hub.got.length;
    const answer = made.post(typedTurn(content, `0a0a0a0a-1111-4222-8333-44444444444${turns++}`));
    await until(() => hub.got.length > sent);
    const frame = hub.got.at(-1);
    hub.send({ ack: frame.ack, ...(refused ? { error: refused } : {}) });
    return { ...(await answer), frame };
  };
  return { ...made, notices, typed };
}

test("a question whose session is held: the run's frame becomes the sentence of a parked run, once, also after a reconnect; the answer names its question, and no message after it does", async (t) => {
  const { hub, notices, typed } = await heldShim(t);
  hub.send(heldAsk());
  hub.send(heldAsk());
  assert.deepEqual(await notices(), [WHICH_SAID]);
  hub.drop(1006);
  await until(() => hub.attaches === 2);
  await sleep(20);
  hub.send(heldAsk());
  assert.deepEqual(await notices(), [WHICH_SAID]);
  assert.equal((await typed("Blue")).frame.question_asked_at, AT);
  assert.equal((await typed("and then go on")).frame.question_asked_at, null);
  hub.send(heldAsk(LATER_AT, "Sure?"));
  assert.deepEqual(await notices(), [WHICH_SAID, "agentrun: the run asks you: Sure? Your next message here is the answer."]);
  assert.equal((await typed("yes")).frame.question_asked_at, LATER_AT);
});

test("words typed before a held question was shown never answer it: sent before it they name none, and not yet sent they come back with the question", async (t) => {
  const { hub, post, notices, typed } = await heldShim(t, HELD, { redialMs: 500 });
  // Sent as it was typed, the question not here yet: it names none, and the run's refusal is what the TUI says.
  const early = post(typedTurn("run the tests"));
  await until(() => hub.got.length === 1);
  assert.equal(hub.got[0].question_asked_at, null);
  hub.send(heldAsk());
  hub.send({ ack: hub.got[0].ack, error: { message: `agentrun: your message was not sent: the run asks you: ${WHICH} Your next message here is the answer.` } });
  const refused = await early;
  assert.equal(refused.status, 422);
  assert.match(refused.body, /your message was not sent: the run asks you: Which colour\? \[Blue, Green\]/);
  assert.deepEqual(await notices(), [WHICH_SAID]);
  assert.equal((await typed("Blue")).frame.question_asked_at, AT, "typed after it was shown");

  // Typed while the line was cut, before the next question came with it.
  hub.history = undefined;
  hub.drop(1006);
  const waiting = post(typedTurn("carry on", "0b0b0b0b-1111-4222-8333-444444444444"));
  await until(() => hub.attaches === 2);
  await sleep(20);
  hub.send(HELD);
  hub.send(heldAsk(LATER_AT, "Sure?"));
  const back = await waiting;
  assert.equal(back.status, 422);
  assert.match(back.body, /your message was not sent: the run asks you: Sure\? Your next message here is the answer\./);
  assert.equal(hub.got.length, 2, "nothing of it reached the run");
  assert.equal((await typed("yes")).frame.question_asked_at, LATER_AT);
});

test("Esc on an unsent answer leaves the held question for the next answer typed before reconnecting", async (t) => {
  const hub = standIn(HELD);
  const back = Promise.withResolvers();
  const made = await shimOf(t, hub, { attach: async () => {
    if (hub.attaches) await back.promise;
    return hub.attach();
  } });
  hub.send(heldAsk());
  hub.drop(1006);
  const first = made.post(userSaid("first", "Blue"));
  await until(() => made.shim.unsent.includes("Blue"));
  await pressEsc(made, "esc");
  assert.equal((await first).status, 422);
  const second = made.post(userSaid("second", "Green"));
  await until(() => made.shim.unsent.includes("Green"));
  back.resolve();
  await until(() => hub.got.length > 0);
  hub.send({ ack: hub.got[0].ack });
  assert.equal((await second).status, 200);
  assert.deepEqual(hub.got.map(({ event, question_asked_at }) => [event, question_asked_at]), [[userSaid("second", "Green"), AT]]);
});

test("an answer the run refused leaves the question to the next message; one the run says it is past does not", async (t) => {
  const { hub, typed } = await heldShim(t);
  hub.send(heldAsk());
  assert.equal((await typed("Blue", { message: "agentrun: no budget is left" })).status, 422);
  assert.equal((await typed("Blue")).frame.question_asked_at, AT);
  hub.send(heldAsk(LATER_AT, "Sure?"));
  const past = { message: "agentrun: your message was not sent: the run has gone on meanwhile", data: { error: { code: "precondition_failed", details: { reason: "question_not_pending", question_asked_at: null } } } };
  assert.equal((await typed("yes", past)).status, 422);
  assert.equal((await typed("yes")).frame.question_asked_at, null);
});

test("a held question is over once the run goes on: a turn begins, a person's message comes, or a history says one runs", async (t) => {
  const goesOn = [
    { live: { starts: true } },
    { message: userSaid("elsewhere-1", "Blue") },
    { ...HELD, open: true },
  ];
  for (const frame of goesOn) {
    const { hub, typed } = await heldShim(t);
    hub.send(heldAsk());
    hub.send(frame);
    assert.equal((await typed("and more")).frame.question_asked_at, null, JSON.stringify(frame).slice(0, 80));
  }
});

test("a frame the shim doesn't know is ignored; a run whose history names no questions is sent no mark", async (t) => {
  const { hub, notices, typed } = await heldShim(t, { ...HELD, questions: undefined });
  for (const frame of [{ approval: { text: "x" } }, { question: "x" }, { question: { text: 1, asked_at: AT } }, { question: {} }]) hub.send(frame);
  assert.deepEqual(await notices(), []);
  assert.equal("question_asked_at" in (await typed("go on")).frame, false);
});

test("a held question whose run then parks: not said a second time, and a message typed while the line was cut is its answer", async (t) => {
  const { run, hub, notices, type } = await sessionLost(t, { asks: WHICH, id: AT, at: AT });
  hub.history = { ...hub.history, questions: true };
  hub.send(hub.history);
  hub.send(heldAsk());
  assert.deepEqual(await notices(), [WHICH_SAID]);
  run.leave(1000, "the run ended");
  assert.equal((await type("typed-1", "Blue")).status, 200);
  assert.deepEqual(run.posts, [{ content: "Blue", key: "typed-1" }]);
  assert.deepEqual(run.to, [AT]);
  assert.deepEqual(await notices(), [WHICH_SAID]);
});

test("a held question with choices whose run then parks: said in words while held, then its picker opens with no words again, and the pick names the question", async (t) => {
  const { run, hub, notices, shown, dialed, post } = await sessionLost(t, { asks: WHICH, id: AT, at: AT, questions: CHOICES });
  hub.history = { ...hub.history, questions: true };
  hub.send(hub.history);
  hub.send(heldAsk());
  assert.deepEqual([await notices(), pickersIn(await shown())], [[WHICH_SAID], []], "no picker while the session is held");
  run.leave(1000, "the run ended");
  await dialed();
  const picker = await pickerOf(shown);
  assert.deepEqual([await notices(), pickersIn(await shown()).length], [[WHICH_SAID], 1]);
  await post(answersIn(picker, { answers: { "Which color?": "Red" } }));
  assert.deepEqual([run.posts.map((one) => one.content), run.to], [[{ answers: [{ question: 0, picked: ["Red"] }] }], [AT]]);
});

test("a pick made in the picker leaves no question to answer: a message typed before the run is back goes in once and names none", async (t) => {
  const { run, hub, shown, dialed, post, type } = await sessionLost(t, CHOICE);
  hub.history = { ...hub.history, questions: true };
  hub.send(hub.history);
  run.leave();
  await dialed();
  await post(answersIn(await pickerOf(shown), { answers: { "Which color?": "Red" } }));
  const next = type("0c0c0c0c-1111-4222-8333-444444444444", "and then go on");
  await dialed();
  run.back();
  hub.history = { ...hub.history, questions: true };
  await until(() => hub.got.length === 1);
  hub.send({ ack: hub.got[0].ack });
  assert.equal((await next).status, 200);
  assert.deepEqual([hub.got.length, hub.got[0].question_asked_at, run.posts.length], [1, null, 1]);
});

test("a message never sent, typed before the held question was shown, waits for no turn: Esc on the answer's turn says nothing of one behind it", async (t) => {
  const w = await watched(t, () => shimOf(t, standIn(HELD), { redialMs: 500 }));
  const { hub, turns, passes } = w;
  hub.history = undefined;
  hub.drop(1006);
  const early = w.post(typedTurn("carry on", "0d0d0d0d-1111-4222-8333-444444444444"));
  await until(() => hub.attaches === 2);
  await sleep(20);
  hub.send(HELD);
  hub.send(heldAsk());
  assert.match((await early).body, /your message was not sent: the run asks you: /);
  const answer = w.post(typedTurn("Blue", "0e0e0e0e-1111-4222-8333-444444444444"));
  await until(() => hub.got.length === 1);
  hub.send({ ack: hub.got[0].ack });
  assert.equal((await answer).status, 200);
  hub.send({ live: { starts: true } });
  await passes(0);
  const had = turns().length;
  await pressEsc(w, "esc-1");
  await passes(0);
  assert.deepEqual(turns().slice(had), [], "the terminal hears of that turn's end from the run alone");
});

