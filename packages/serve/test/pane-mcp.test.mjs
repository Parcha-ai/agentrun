// EXPERIMENTAL (AGENTRUN_EXPERIMENTAL_CODEX_TUI=1): the agentrun MCP server a pane's Codex is given (runner/pane-mcp.ts),
// and the session config that gives it (codex-attach.ts sessionConfig). The server answers only its bearer token; its two
// tools push the workspace's HEAD (never to the default branch) and open a pull request from the branch pushed; each call
// is journaled as a tool call with every secret redacted. Git's HTTP server on loopback and a fake REST API stand in for
// GitHub.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "smol-toml";
import { IMAGE_ENV_FILE } from "@parcha/agentrun-computer";
import { git, gitHttp, pullRepo } from "./fixtures/git-http.mjs";

const { startPaneMcp, PANE_MCP_NAME, PANE_MCP_TOKEN_ENV } = await import("../dist/runner/pane-mcp.js");
const { cloneAgentRepo } = await import("../dist/runner/agent-repo.js");
const { BOX_NOTES, bridgeConnection, DROP_REASONS, IMAGE_ENV_MAX_BYTES, imageEnvNames, PANE_COMMAND_ENV, PANE_MODEL_KEY_ENV, sessionConfig, withImageNames } = await import("../dist/runner/codex-attach.js");
const { activityClock } = await import("../dist/runner/activity-clock.js");
const { excludedName, SHELL_ENVIRONMENT_POLICY } = await import("@parcha/agentrun-harness-codex/facts");
const { localWorkspace } = await import("../dist/workspace/local.js");
const { KINDS } = await import("../dist/runner/journal-kinds.js");
const { Client, StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client");

test("the session's config gives Codex the agentrun MCP server by URL, its bearer token named by an environment variable (never written), and every thread the pane's words", () => {
  const instructions = 'The server cloned acme/widgets: "main" at abc.\nPush with push_branch.';
  const text = sessionConfig({ model: "gpt-6-luna", proxyUrl: "http://proxy.test", keyEnv: "K", instructions, mcp: { name: "agentrun", url: "http://loopback.test:4321/mcp", tokenEnv: "AGENTRUN_PANE_MCP_TOKEN", toolTimeoutSec: 620 } });
  const config = JSON.parse(JSON.stringify(parse(text)));
  assert.equal(config.developer_instructions, `${instructions}\n\n${BOX_NOTES}`, "a top-level key, before any table: the pane's words, then the box's");
  assert.deepEqual(config.mcp_servers, { agentrun: { url: "http://loopback.test:4321/mcp", bearer_token_env_var: "AGENTRUN_PANE_MCP_TOKEN", startup_timeout_sec: 30, tool_timeout_sec: 620 } });
  assert.equal(config.model_providers.agentrun.env_key, "K", "the rest is as before");
  const plain = parse(sessionConfig({ model: "gpt-6-luna", proxyUrl: "http://proxy.test", keyEnv: "K" }));
  assert.equal(plain.mcp_servers, undefined, "no repository, no server");
  assert.equal(plain.developer_instructions, BOX_NOTES, "the box's alone");
  assert.match(BOX_NOTES, /timeout_ms of at least 600000/);
  assert.match(BOX_NOTES, /DATABASE_URL and REDIS_URL/);
  assert.equal(PANE_MCP_NAME, "agentrun");
  assert.equal(PANE_MCP_TOKEN_ENV, "AGENTRUN_PANE_MCP_TOKEN");
});

// app-server holds both credentials in its own environment (its provider's env_key, its MCP client's
// bearer_token_env_var): the policy keeps them out of the environment Codex builds for a command, never out of its own.
test("the session's config cuts a model command's environment to a list of 18 names, the headless harness's patterns and the model proxy's key excluded as a second guard", () => {
  assert.equal(PANE_MODEL_KEY_ENV, "AGENTRUN_SESSION_MODEL_KEY");
  // A name matches a pattern as Codex matches it: `*` any run of characters, case-insensitive.
  const excluded = (name, patterns) => patterns.some((p) => new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`, "i").test(name));
  for (const mcp of [undefined, { name: PANE_MCP_NAME, url: "http://loopback.test:4321/mcp", tokenEnv: PANE_MCP_TOKEN_ENV }]) {
    const config = JSON.parse(JSON.stringify(parse(sessionConfig({ model: "gpt-6-luna", proxyUrl: "http://proxy.test", keyEnv: PANE_MODEL_KEY_ENV, ...(mcp ? { mcp } : {}) }))));
    // The harness's own policy, its patterns first, then the one credential name they miss: the key (no TOKEN in it).
    assert.deepEqual(config.shell_environment_policy, { inherit: "all", include_only: [...PANE_COMMAND_ENV], exclude: [...SHELL_ENVIRONMENT_POLICY.exclude, PANE_MODEL_KEY_ENV] }, `the pane's policy${mcp ? " with its MCP server" : ""}`);
    assert.equal(SHELL_ENVIRONMENT_POLICY.inherit, "core", "the headless harness's own stays core");
    for (const name of [PANE_MODEL_KEY_ENV, PANE_MCP_TOKEN_ENV]) assert.ok(excluded(name, config.shell_environment_policy.exclude), `${name} is excluded`);
    assert.equal(config.model_providers.agentrun.env_key, PANE_MODEL_KEY_ENV, "app-server's provider still reads the key from its own environment");
    if (mcp) assert.equal(config.mcp_servers.agentrun.bearer_token_env_var, PANE_MCP_TOKEN_ENV, "and its MCP client the token");
  }
  assert.equal(excludedName(PANE_MODEL_KEY_ENV), false, "the harness's patterns miss the key, so the pane names it");
  assert.equal(excludedName(PANE_MCP_TOKEN_ENV), true, "*TOKEN* covers the token");
  // A credential name the patterns cover is not named twice.
  const covered = parse(sessionConfig({ model: "m", proxyUrl: "http://x", keyEnv: "HARNESS_KEY", mcp: { name: "agentrun", url: "http://x/mcp", tokenEnv: "X_TOKEN" } }));
  assert.deepEqual(covered.shell_environment_policy.exclude, [...SHELL_ENVIRONMENT_POLICY.exclude]);
});

test("the list is 18 exact names: Codex's 11 core names and computerd's 7 egress proxy variables, no pattern among them", () => {
  assert.deepEqual([...PANE_COMMAND_ENV], ["PATH", "SHELL", "TMPDIR", "TEMP", "TMP", "HOME", "LANG", "LC_ALL", "LC_CTYPE", "LOGNAME", "USER", "HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "NO_PROXY", "no_proxy", "NODE_USE_ENV_PROXY"]);
  assert.ok(Object.isFrozen(PANE_COMMAND_ENV));
});

test("an image's declared names are taken only when plain, not a credential's, and held in the box with the value declared; each drop told by name, never with a value", () => {
  const drops = [];
  // Each line its own value, so a reason that carries any of them is caught.
  const lines = [["APP_MODE", "dv01"], ["*", "dv02"], ["*TOKEN*", "dv03"], ["A?B", "dv04"], ["X[1]", "dv05"], ["1BAD", "dv06"], ["FOO_TOKEN", `ghs_${"T".repeat(36)}`], ["harness_x", "dv08"], [PANE_MODEL_KEY_ENV, "dv09"], ["agentrun_session_model_key", "dv10"], ["ZZ_PLATFORM_SECRET", "dv11"], ["HOME", "dv12"], ["", "dv13"], ["WITH_EQ", "dv14=b"]];
  const values = lines.map(([, value]) => value);
  assert.equal(new Set(values).size, values.length, "every value distinct");
  const declared = [...lines.map(([name, value]) => `${name}=${value}`), "NOEQUALS", "APP_MODE=dv01", ""].join("\n");
  const box = { APP_MODE: "dv01", "*": "dv02", "*TOKEN*": "dv03", FOO_TOKEN: values[6], harness_x: "dv08", [PANE_MODEL_KEY_ENV]: "dv09", ZZ_PLATFORM_SECRET: "platval", HOME: "/home/box", WITH_EQ: "dv14=b" };
  assert.deepEqual(imageEnvNames(declared, box, (name, why) => drops.push([name, why])), ["APP_MODE", "WITH_EQ"]);
  assert.deepEqual(drops.map(([name]) => name), ["*", "*TOKEN*", "A?B", "X[1]", "1BAD", "FOO_TOKEN", "harness_x", PANE_MODEL_KEY_ENV, "agentrun_session_model_key", "ZZ_PLATFORM_SECRET", "HOME"]);
  for (const [name, why] of drops) for (const value of [...values, "platval", "/home/box"]) assert.ok(!why.includes(value), `${name}'s reason carries no value`);
  assert.ok(IMAGE_ENV_MAX_BYTES <= 512 * 1024, "one read of the computer's (MAX_CHUNK_BYTES)");
});

test("an image's name is dropped when the box holds another case of it the image does not declare with the box's value: Codex matches include_only case-insensitively", () => {
  const drops = [];
  // The image's lower-case name would let the platform's upper-case one through.
  assert.deepEqual(imageEnvNames("zz_platform_secret=imgval\n", { zz_platform_secret: "imgval", ZZ_PLATFORM_SECRET: "platval" }, (name, why) => drops.push([name, why])), []);
  assert.deepEqual(drops.map(([name]) => name), ["zz_platform_secret"]);
  assert.ok(drops.every(([, why]) => !/imgval|platval/.test(why)), "no value in a reason");
  // Both cases declared, each with the box's value: both are the image's.
  assert.deepEqual(imageEnvNames("Mixed_Name=a1\nMIXED_NAME=b2\n", { Mixed_Name: "a1", MIXED_NAME: "b2" }), ["Mixed_Name", "MIXED_NAME"]);
  // Declared in the other case, but with another value than the box's: still dropped.
  assert.deepEqual(imageEnvNames("Mixed_Name=a1\nMIXED_NAME=b2\n", { Mixed_Name: "a1", MIXED_NAME: "other" }), []);
});

test("an image's upper-case name is dropped when the box holds a lower or mixed case of it: both sides of the match are folded", () => {
  for (const other of ["zz_x", "Zz_x"]) assert.deepEqual(imageEnvNames("ZZ_X=a1\n", { ZZ_X: "a1", [other]: "platval" }), [], other);
});

// The texts a box's user could put in image.env and the box's environment, each a secret-like text with a random part:
// a name for each reason a name is dropped (and HARNESS_, the second excluded), a name kept, a name only the box holds, and
// every value. A text shows in a sink when any 8 characters of its random part do, in any case.
function imageEnvTexts() {
  const parts = [];
  const make = (label, prefix) => {
    const part = randomBytes(12).toString("hex");
    parts.push({ label, part });
    return `${prefix}${part}`;
  };
  const s = {
    plain: make("not-a-plain-name", "sk-live-"),
    token: make("excluded *TOKEN*", "ghs_TOKEN"),
    harness: make("excluded HARNESS_", "HARNESS_"),
    differs: make("box-value-differs", "ghs_"),
    cased: make("other-case-in-box", "ghs_"),
    kept: make("kept name", "ghk_"),
    boxOnly: make("box-only name", "BOXONLY_"),
    vPlain: make("declared value, not-a-plain-name", ""),
    vToken: make("declared value, excluded", ""),
    vDiffers: make("declared value, box-value-differs", ""),
    vBoxDiffers: make("box value, box-value-differs", ""),
    vCased: make("declared value, other-case-in-box", ""),
    vBoxCased: make("box value of the other case", ""),
    vKept: make("kept value", ""),
    vBoxOnly: make("box-only value", ""),
  };
  const declared = [[s.plain, s.vPlain], [s.token, s.vToken], [s.harness, s.vToken], [s.differs, s.vDiffers], [s.cased, s.vCased], [s.kept, s.vKept]].map(([name, value]) => `${name}=${value}\n`).join("");
  const names = [s.plain, s.token, s.harness, s.differs, s.cased, s.kept, s.boxOnly];
  // The box holds each name as a granted key's value too: a name in image.env may be a value a command was given.
  const box = { PATH: "/usr/bin:/bin", ...Object.fromEntries(names.map((name, i) => [`GRANTED_${i}`, name])), [s.plain]: s.vPlain, [s.token]: s.vToken, [s.harness]: s.vToken, [s.differs]: s.vBoxDiffers, [s.cased]: s.vCased, [s.cased.toUpperCase()]: s.vBoxCased, [s.kept]: s.vKept, [s.boxOnly]: s.vBoxOnly };
  return { s, parts, declared, box };
}

function shown(text, parts) {
  const low = text.toLowerCase();
  return parts.filter(({ part }) => {
    for (let i = 0; i + 8 <= part.length; i++) if (low.includes(part.slice(i, i + 8).toLowerCase())) return true;
    return false;
  }).map(({ label }) => label);
}

const b64 = (text) => Buffer.from(text).toString("base64");
const envOutput = (box) => b64(Object.entries(box).map(([name, value]) => `${name}=${value}\0`).join(""));
const readAnswer = (declared) => ({ ok: true, value: { data: b64(declared), eof: true, size: Buffer.byteLength(declared) } });
const envAnswer = (box, more = {}) => ({ ok: true, value: { exitCode: 0, stdout: envOutput(box), truncated: false, ...more } });
// A call the computer never answers until it is given up.
const unanswered = (options) => new Promise((resolve) => options?.signal?.addEventListener("abort", () => resolve({ ok: false, error: { message: "aborted" } })));

/** One relay connection over a fake computer (`answer(method, params, options)` answers a call, or leaves it to the
 *  default), Codex's initialize and one process/start sent. Returns how it went ("start": exec-server started; "closed":
 *  the connection closed first), the relay's log, what reached console and the process's stdout and stderr meanwhile, and
 *  what was written to exec-server. */
async function relayImageEnv(t, answer, { closeAfter } = {}) {
  const lines = [];
  const printed = [];
  const own = { log: console.log, warn: console.warn, error: console.error, info: console.info, debug: console.debug, out: process.stdout.write, err: process.stderr.write };
  const consoles = ["log", "warn", "error", "info", "debug"];
  for (const k of consoles) console[k] = (...args) => void printed.push(args.map(String).join(" "));
  process.stdout.write = function (chunk, ...rest) { printed.push(String(chunk)); return own.out.call(this, chunk, ...rest); };
  process.stderr.write = function (chunk, ...rest) { printed.push(String(chunk)); return own.err.call(this, chunk, ...rest); };
  const restore = () => { for (const k of consoles) console[k] = own[k]; process.stdout.write = own.out; process.stderr.write = own.err; };
  t.after(restore);
  const written = [];
  const started = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const client = {
    async call(method, params, options) {
      const answered = await answer(method, params, options);
      if (answered !== undefined) return answered;
      if (method === "process.start") return started.resolve("start"), { ok: true, value: { id: "p1" } };
      if (method === "process.write") return written.push(Buffer.from(params.data, "base64").toString()), { ok: true, value: {} };
      if (method === "process.read") return unanswered(options);
      return { ok: true, value: {} };
    },
  };
  const ws = Object.assign(new EventEmitter(), { readyState: 1, OPEN: 1, CONNECTING: 0, send() {}, close() { if (this.readyState === 3) return; this.readyState = 3; this.emit("close"); closed.resolve("closed"); } });
  t.after(() => ws.close());
  bridgeConnection(ws, { get: async () => ({ client, codex: "/fake/codex" }) }, new Set(), { underClaim: (operation) => operation(), clock: activityClock(), log: (line) => lines.push(line) });
  ws.emit("message", Buffer.from(JSON.stringify({ id: 1, method: "initialize" })));
  ws.emit("message", Buffer.from(JSON.stringify({ id: 2, method: "process/start", params: { processId: "x", argv: ["true"], env: {}, envPolicy: { inherit: "all", exclude: [], includeOnly: ["PATH"] } } })));
  if (closeAfter) setTimeout(() => ws.close(), closeAfter);
  const how = await Promise.race([started.promise, closed.promise, new Promise((resolve) => setTimeout(() => resolve("neither"), 5_000))]);
  // Let the queued write, or the end, go out.
  await new Promise((resolve) => setTimeout(resolve, 100));
  restore();
  return { how, lines, printed, written: written.join("") };
}

function noneShown(r, parts) {
  assert.deepEqual(shown(r.lines.join("\n"), parts), [], `a name or value reached the relay's log:\n${r.lines.join("\n")}`);
  assert.deepEqual(shown(r.printed.join("\n"), parts), [], "a name or value reached console, stdout or stderr");
}

test("the relay logs the image names it drops as a count for each reason, never by name: no name dropped or kept, and no value, reaches its log or the process's output, in any case or any part", async (t) => {
  const { s, parts, declared, box } = imageEnvTexts();
  const r = await relayImageEnv(t, async (method) => {
    if (method === "files.read") return readAnswer(declared);
    if (method === "exec.run") return envAnswer(box);
  });
  assert.equal(r.how, "start", r.lines.join("\n"));
  assert.ok(r.written.includes(`"${s.kept}"`), "the kept name did go to exec-server, in the process/start's include_only");
  for (const name of [s.plain, s.token, s.harness, s.differs, s.cased, s.boxOnly]) assert.equal(r.written.includes(name), false, "a name not kept went nowhere");
  noneShown(r, parts);
  assert.deepEqual(r.lines, ["codex-attach: dropped 5 image env names: 1 not-a-plain-name, 2 excluded, 1 box-value-differs, 1 other-case-in-box", "codex-attach: the sandbox's exec-server p1 started"], "the count line, reason keys and integers alone, and nothing else");
  assert.deepEqual(DROP_REASONS, ["not-a-plain-name", "excluded", "box-value-differs", "other-case-in-box"]);
});

// Each way the read can fail after the box's user wrote names into image.env: none is taken, and neither a name nor a value
// reaches a sink on the way out.
const NOT_READ = "codex-attach: model commands get none of the image's env: the box's environment could not be read";
const failedReads = [
  { why: "exec.run refused", exec: () => ({ ok: false, error: { kind: "internal", message: "refused" } }) },
  { why: "env exits 1, its output on stdout", exec: (box) => envAnswer(box, { exitCode: 1 }) },
  { why: "env's output truncated", exec: (box) => envAnswer(box, { truncated: true }) },
  { why: "env never answers, given up at the read's deadline", exec: (_box, options) => unanswered(options) },
  { why: "exec.run throws", exec: () => { throw new Error("socket gone"); } },
  { why: "the connection closes during the read", exec: (_box, options) => unanswered(options), closeAfter: 300, lines: ["codex-attach: the sandbox's exec-server - ends (connection closed)", NOT_READ] },
  { why: "image.env longer than one read, its first bytes holding the names", read: (declared) => ({ ok: true, value: { data: b64(declared), eof: false, size: 400 * 1024 } }), lines: [`codex-attach: model commands get none of the image's env: ${IMAGE_ENV_FILE} is longer than ${IMAGE_ENV_MAX_BYTES} bytes`, "codex-attach: the sandbox's exec-server p1 started"] },
];
test("when the image's env cannot be read, the relay takes none of its names and logs a fixed line: no name or value reaches its log or the process's output, on any way the read fails", { timeout: 60_000 }, async (t) => {
  for (const { why, read, exec, closeAfter, lines = [NOT_READ, "codex-attach: the sandbox's exec-server p1 started"] } of failedReads) {
    await t.test(why, async (t) => {
      const { s, parts, declared, box } = imageEnvTexts();
      const r = await relayImageEnv(t, async (method, _params, options) => {
        if (method === "files.read") return read ? read(declared) : readAnswer(declared);
        if (method === "exec.run") return exec ? exec(box, options) : envAnswer(box);
      }, { closeAfter });
      assert.equal(r.how, closeAfter ? "closed" : "start", r.lines.join("\n"));
      assert.equal(r.written.includes(s.kept), false, "no image name taken");
      noneShown(r, parts);
      assert.deepEqual(r.lines.toSorted(), lines.toSorted(), "fixed lines alone");
    });
  }
});

test("the relay adds the image's names to a process/start's include_only, and touches no other frame or a policy with no list", () => {
  const start = (includeOnly) => JSON.stringify({ id: 1, method: "process/start", params: { argv: ["true"], env: { TERM: "dumb" }, envPolicy: { inherit: "all", exclude: [], includeOnly } } });
  assert.deepEqual(JSON.parse(withImageNames(start(["PATH"]), ["APP_MODE", "PATH"])).params, { argv: ["true"], env: { TERM: "dumb" }, envPolicy: { inherit: "all", exclude: [], includeOnly: ["PATH", "APP_MODE"] } });
  assert.equal(withImageNames(start([]), ["APP_MODE"]), start([]), "no list: as it came");
  assert.equal(withImageNames(start(["PATH"]), []), start(["PATH"]));
  const other = JSON.stringify({ id: 2, method: "process/read", params: { processId: "process/start" } });
  assert.equal(withImageNames(other, ["APP_MODE"]), other);
});

async function scratch(t) {
  const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "pane-mcp-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** acme/private on git's HTTP server (its token alone), cloned into a workspace; a fake REST API for its pull requests;
 *  a redactor that holds what it is handed; and the pane's MCP server over all of it, journaling into `journal`. */
async function paneServer(t, { where = "copy", disk, pushFrom } = {}) {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  const pull = pullRepo(gh, "acme/private");
  for (const [key, value] of [["uploadpack.allowFilter", "true"], ["uploadpack.allowAnySHA1InWant", "true"], ["http.receivepack", "true"]]) git(pull.bare, "config", key, value);
  const token = `ghs_${"M".repeat(36)}`;
  const site = await gitHttp(t, gh, { authorization: `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}` });
  const pulls = [];
  const api = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      // Only the API's calls (POSTs): a host's probe of a new loopback listener (GET /) is no call of the server's.
      if (req.method === "POST") pulls.push({ url: req.url, authorization: req.headers.authorization, body: JSON.parse(body || "null") });
      res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ number: 3, html_url: "https://github.com/acme/private/pull/3" }));
    });
  });
  await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => api.close(resolve)));
  const folder = join(dir, "workspace");
  await mkdir(folder);
  const workspace = localWorkspace(folder);
  const held = [];
  const hold = (secrets) => held.push(...secrets);
  const redact = (text) => held.reduce((out, secret) => out.split(secret).join("[redacted]"), text);
  const access = { workspace, repo: "acme/private", mint: async () => ({ ok: true, token, expires_at: Date.now() + 3600_000 }), revoke: async () => {}, hold, web: site.url };
  const cloned = await cloneAgentRepo(access);
  assert.equal(cloned.cloned, true, cloned.note);
  const journal = [];
  const mcp = await startPaneMcp({ repo: { ...access, ...(disk ? { workspace: disk(workspace) } : {}), where }, ...(pushFrom ? { pushFrom: (push) => pushFrom(workspace, push) } : {}), api: `http://127.0.0.1:${api.address().port}`, journal: async (kind, data) => void journal.push({ kind, data }), redact, hold });
  t.after(() => mcp.close());
  return { dir, folder, pull, token, mcp, journal, pulls, held };
}

async function connect(t, url, authorization) {
  const client = new Client({ name: "pane-mcp-test", version: "1.0.0" }, { capabilities: {} });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), authorization ? { requestInit: { headers: { authorization } } } : {}));
  t.after(() => client.close());
  return client;
}

test("the pane's MCP server listens on loopback and answers only its bearer token: none, or another, is 401 before any tool runs", { timeout: 120_000 }, async (t) => {
  const { mcp, journal, held } = await paneServer(t);
  assert.match(mcp.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  assert.ok(held.includes(mcp.token), "its token is held by the run's redactor");
  for (const authorization of [undefined, "Bearer nope", `Bearer ${mcp.token}x`, mcp.token]) {
    const answer = await fetch(mcp.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(authorization ? { authorization } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "push_branch", arguments: {} } }) });
    assert.equal(answer.status, 401, String(authorization));
  }
  assert.equal((await fetch(mcp.url.replace("/mcp", "/other"), { headers: { authorization: `Bearer ${mcp.token}` } })).status, 404);
  assert.deepEqual(journal, [], "nothing ran");
});

test("push_branch and open_pull_request through the MCP server: the default branch refused, a branch pushed, a pull request opened from it; each call journaled as a tool call, redacted", { timeout: 120_000 }, async (t) => {
  const { folder, pull, token, mcp, journal, pulls } = await paneServer(t);
  const client = await connect(t, mcp.url, `Bearer ${mcp.token}`);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ["open_pull_request", "push_branch"]);
  const schema = Object.fromEntries(tools.map((tool) => [tool.name, tool.inputSchema]));
  assert.deepEqual(Object.keys(schema.push_branch.properties), ["branch"]);
  assert.deepEqual(schema.open_pull_request.required, ["title", "body"]);
  assert.deepEqual(Object.keys(schema.open_pull_request.properties).sort(), ["base", "body", "title"]);

  const early = await client.callTool({ name: "open_pull_request", arguments: { title: "t", body: "b" } });
  assert.equal(early.isError, true);
  assert.match(early.content[0].text, /pushed no branch/);

  const onMain = await client.callTool({ name: "push_branch", arguments: {} });
  assert.equal(onMain.isError, true);
  assert.match(onMain.content[0].text, /default branch/);
  assert.equal(git(pull.bare, "rev-parse", "refs/heads/main"), pull.base, "main never moved");

  git(folder, "switch", "-q", "-c", "fix-build");
  writeFileSync(join(folder, "fix.txt"), "fixed\n");
  git(folder, "add", "fix.txt");
  git(folder, "commit", "-q", "-m", "fix", `--author=t <t@example.com>`);
  const sha = git(folder, "rev-parse", "HEAD");
  const pushed = await client.callTool({ name: "push_branch", arguments: {} });
  assert.notEqual(pushed.isError, true, pushed.content[0].text);
  assert.equal(git(pull.bare, "rev-parse", "refs/heads/fix-build"), sha);

  const opened = await client.callTool({ name: "open_pull_request", arguments: { title: "Fix the build", body: "Done." } });
  assert.notEqual(opened.isError, true, opened.content[0].text);
  assert.match(opened.content[0].text, /#3 from fix-build into main/);
  assert.deepEqual(pulls.map((one) => [one.url, one.authorization, one.body]), [["/repos/acme/private/pulls", `Bearer ${token}`, { title: "Fix the build", head: "fix-build", base: "main", body: "Done." }]]);

  const starts = journal.filter((entry) => entry.kind === KINDS.callStart).map((entry) => entry.data);
  const ends = journal.filter((entry) => entry.kind === KINDS.callEnd).map((entry) => entry.data);
  assert.deepEqual(starts.map((one) => one.tool), ["agentrun.open_pull_request", "agentrun.push_branch", "agentrun.push_branch", "agentrun.open_pull_request"]);
  assert.deepEqual(ends.map((one) => one.status), ["refused", "failed", "done", "done"]);
  assert.deepEqual(ends.map((one) => one.callId), starts.map((one) => one.callId), "each start has its end, in order");
  assert.deepEqual(starts[3].input, { title: "Fix the build", body: "Done." });
  assert.equal(starts[0].replaySafe, false, "a push is never run again on its own");
  const written = JSON.stringify(journal);
  for (const secret of [token, mcp.token, Buffer.from(`x-access-token:${token}`).toString("base64")]) assert.ok(!written.includes(secret), "no secret in the journal");
});

test("a secret in a call's input or answer is redacted in the journal", { timeout: 120_000 }, async (t) => {
  const { mcp, journal, token } = await paneServer(t);
  const client = await connect(t, mcp.url, `Bearer ${mcp.token}`);
  await client.callTool({ name: "push_branch", arguments: { branch: `x-${token}` } });
  const written = JSON.stringify(journal);
  assert.ok(written.includes("[redacted]"), written);
  assert.ok(!written.includes(token), written);
});

test("web_search and web_fetch: the server searches and reads for the pane (offered with or without a repository), each answer reaches Codex, and each call is journaled as one safe to run again", { timeout: 120_000 }, async (t) => {
  const journal = [];
  const asked = [];
  const mcp = await startPaneMcp({
    web: {
      web_search: async (args, signal) => (asked.push({ tool: "web_search", args, aborted: signal.aborted }), { ok: true, text: "1. Node.js 24.23.0 https://nodejs.org/" }),
      web_fetch: async (args, signal) => (asked.push({ tool: "web_fetch", args, aborted: signal.aborted }), { ok: true, text: `# Example Domain\n${args.url}` }),
    },
    journal: async (kind, data) => void journal.push({ kind, data }),
    redact: (text) => text,
  });
  t.after(() => mcp.close());
  const client = await connect(t, mcp.url, `Bearer ${mcp.token}`);
  assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name).sort(), ["web_fetch", "web_search"], "no repository: no push, no pull request");
  const found = await client.callTool({ name: "web_search", arguments: { objective: "the latest Node.js 24", queries: ["node 24 release"] } });
  assert.equal(found.content[0].text, "1. Node.js 24.23.0 https://nodejs.org/");
  const answer = await client.callTool({ name: "web_fetch", arguments: { url: "https://example.com/", objective: "the title" } });
  assert.equal(answer.isError, undefined);
  assert.equal(answer.content[0].text, "# Example Domain\nhttps://example.com/");
  assert.deepEqual(asked, [
    { tool: "web_search", args: { objective: "the latest Node.js 24", queries: ["node 24 release"] }, aborted: false },
    { tool: "web_fetch", args: { url: "https://example.com/", objective: "the title" }, aborted: false },
  ]);
  assert.deepEqual(journal.map((entry) => [entry.kind, entry.data.tool ?? entry.data.status]), [[KINDS.callStart, `${PANE_MCP_NAME}.web_search`], [KINDS.callEnd, "done"], [KINDS.callStart, `${PANE_MCP_NAME}.web_fetch`], [KINDS.callEnd, "done"]]);
  assert.deepEqual(journal.filter((entry) => entry.kind === KINDS.callStart).map((entry) => entry.data.replaySafe), [true, true]);

  const { mcp: withRepo } = await paneServer(t);
  const both = await connect(t, withRepo.url, `Bearer ${withRepo.token}`);
  assert.deepEqual((await both.listTools()).tools.map((tool) => tool.name).sort(), ["open_pull_request", "push_branch"], "no web given: no web tools");
});

test("desk_write: offered on a workspace disk alone, written by the server for the pane (its /ws is read-only), journaled as a tool call; a refusal reaches the agent in words, nothing written", { timeout: 120_000 }, async (t) => {
  const { deskWriter } = await import("../dist/workspace/desk-write.js");
  const { agentFolderKey } = await import("../dist/workspace/workspace-disk.js");
  const puts = [];
  const disk = { putObject: async (key, body) => void puts.push({ key, text: Buffer.from(body).toString("utf8") }) };
  const journal = [];
  const mcp = await startPaneMcp({ desk: deskWriter(disk, "claude"), journal: async (kind, data) => void journal.push({ kind, data }), redact: (text) => text });
  t.after(() => mcp.close());
  assert.deepEqual(mcp.tools, ["desk_write"]);
  const client = await connect(t, mcp.url, `Bearer ${mcp.token}`);
  assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name), ["desk_write"]);
  const wrote = await client.callTool({ name: "desk_write", arguments: { path: "/ws/desk/notes.md", content: "claude was here" } });
  assert.equal(wrote.isError, undefined, wrote.content[0].text);
  assert.match(wrote.content[0].text, /^Wrote desk\/notes\.md/);
  const refused = await client.callTool({ name: "desk_write", arguments: { path: `${agentFolderKey("codex")}/AGENTS.md`, content: "x" } });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /another agent's folder/);
  // The limit's boundary through the client: a file at the limit whose every byte JSON escapes 6-fold still reaches the
  // writer (never the server's 413), and one byte past it is refused in words.
  const { DESK_WRITE_BYTES } = await import("../dist/workspace/desk-write.js");
  const edge = await client.callTool({ name: "desk_write", arguments: { path: "desk/edge.txt", content: "\u0001".repeat(DESK_WRITE_BYTES) } });
  assert.equal(edge.isError, undefined, edge.content[0].text);
  const over = await client.callTool({ name: "desk_write", arguments: { path: "desk/over.txt", content: "x".repeat(DESK_WRITE_BYTES + 1) } });
  assert.equal(over.isError, true);
  assert.match(over.content[0].text, /desk_write writes at most 131072/);
  assert.equal(puts.pop().key, "desk/edge.txt");
  assert.deepEqual(puts, [{ key: "desk/notes.md", text: "claude was here" }]);
  assert.deepEqual(journal.filter(({ kind }) => kind === KINDS.callEnd).map(({ data }) => data.status), ["done", "refused", "done", "refused"]);
  assert.equal(journal.find(({ kind }) => kind === KINDS.callStart).data.tool, `${PANE_MCP_NAME}.desk_write`);

  const none = await startPaneMcp({ journal: async () => {}, redact: (text) => text });
  t.after(() => none.close());
  assert.ok(!none.tools.includes("desk_write"), "on the agent's own disk: not offered");
});

test("a web call is the session's work while it runs: the pane's clock holds it from its start to its end, past any settle time", { timeout: 120_000 }, async (t) => {
  const { activityClock } = await import("../dist/runner/activity-clock.js");
  const clock = activityClock();
  const told = [];
  clock.onWork((working) => told.push(working));
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const mcp = await startPaneMcp({
    web: {
      web_search: async () => ({ ok: true, text: "" }),
      web_fetch: async () => (await held, { ok: true, text: "# Example Domain" }),
    },
    journal: async () => undefined,
    work: clock.work,
    redact: (text) => text,
  });
  t.after(() => mcp.close());
  const client = await connect(t, mcp.url, `Bearer ${mcp.token}`);
  const fetching = client.callTool({ name: "web_fetch", arguments: { url: "https://example.com/" } });
  for (const end = Date.now() + 10_000; !clock.busy() && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(clock.busy(), true, "the call is work as it starts");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(clock.busy(), true, "still work while it runs");
  release();
  assert.equal((await fetching).content[0].text, "# Example Domain");
  assert.equal(clock.busy(), false, "its end ends the work");
  assert.deepEqual(told, [true, false]);
});

test("a pane's web_fetch is the run's own, its public-host guard included: a loopback page is refused on the server, never fetched", async () => {
  const { paneFetch } = await import("../dist/runner/pane-web.js");
  // Its own path: a host's probe of a new loopback listener (GET /) is no fetch.
  let hit = false;
  const local = createServer((req, res) => ((hit ||= req.url === "/secret-page"), res.end("secret")));
  await new Promise((resolve) => local.listen(0, "127.0.0.1", resolve));
  try {
    const page = await paneFetch({}, { url: `http://127.0.0.1:${local.address().port}/secret-page` }, new AbortController().signal);
    assert.equal(page.ok, false);
    assert.match(page.text, /private|local|refused/i, page.text);
    assert.equal(hit, false);
  } finally {
    await new Promise((resolve) => local.close(resolve));
  }
});

test("a pane's web_fetch takes offset, max_chars and objective as a headless run's does: the part asked for, never a refusal of the options' shape", async () => {
  const { paneFetch } = await import("../dist/runner/pane-web.js");
  const { fetchFor, fetchAskOf, WEB_FETCH_TOOL } = await import("../dist/web-fetch.js");
  const { fetchOptions, FAUX_WEB_ENV } = await import("../dist/web-run.js");
  const { FAUX_ENV } = await import("../dist/model.js");
  const { webFetchText } = await import("@parcha/agentrun-web");
  const { FAUX } = await import("./support.mjs");
  // The run's network under faux (fixtures/faux-web.mjs): public.example's long notes, 1,200 short paragraphs.
  const env = { PATH: process.env.PATH, [FAUX_ENV]: FAUX, [FAUX_WEB_ENV]: new URL("./fixtures/faux-web.mjs", import.meta.url).pathname };
  const url = "http://public.example/long.txt";
  const signal = new AbortController().signal;
  // With an objective too: what it finds, the part asked for where nothing can be found (no finder runs here).
  for (const part of [{ offset: 20_000, max_chars: 1_500 }, { max_chars: 300 }, { offset: 500 }, { objective: "paragraph 600" }, { objective: "paragraph 600", max_chars: 400 }]) {
    const pane = await paneFetch(env, { url, ...part }, signal);
    const headless = webFetchText(await fetchFor(env, url, { ...(await fetchOptions(env, FAUX_ENV)), ...fetchAskOf({ offset: part.offset, maxChars: part.max_chars, objective: part.objective }), signal }), WEB_FETCH_TOOL);
    assert.equal(pane.ok, true, `${JSON.stringify(part)}: ${pane.text.slice(0, 200)}`);
    assert.equal(pane.text, headless, `${JSON.stringify(part)}: the pane's answer is the headless web_fetch's`);
    assert.doesNotMatch(pane.text, /is now \{ (part|find)/, "no refusal of the options' shape");
  }
  // The part is the one asked for: past the offset, no longer than max_chars.
  const page = JSON.parse((await paneFetch(env, { url, offset: 20_000, max_chars: 1_500 }, signal)).text.split("\n")[0]);
  assert.equal(page.ok, true);
  assert.doesNotMatch(page.text, /Paragraph 1 of the long notes/);
  assert.ok(page.text.length <= 1_500, `${page.text.length} chars`);
});

test("a push runs inside pushFrom, told where to read the workspace at each push: through the session's live sandbox (a copy), never over a disk its mount holds; with none live, the repository's own way", { timeout: 120_000 }, async (t) => {
  // The disk, held by the sandbox's mount: a command on it never comes back in a push's time.
  const execs = [];
  const disk = (workspace) => new Proxy(workspace, { get: (target, key) => (key === "exec" ? async (argv) => (execs.push(argv[0]), Promise.reject(new Error("the disk is held by the sandbox's mount"))) : typeof target[key] === "function" ? target[key].bind(target) : target[key]) });
  let live = true;
  const asked = [];
  // The push runs inside it (pane-loop.ts keeps the sandbox until it ends): the branch is on the remote before it returns.
  const landed = [];
  const pushFrom = async (workspace, push) => {
    asked.push(live);
    const answer = await push(live ? { workspace, where: "copy" } : undefined);
    if (answer.ok) landed.push(git(pull.bare, "rev-parse", `refs/heads/${answer.branch}`));
    return answer;
  };
  const { folder, pull, mcp } = await paneServer(t, { where: "disk", disk, pushFrom });
  const client = await connect(t, mcp.url, `Bearer ${mcp.token}`);
  git(folder, "switch", "-q", "-c", "fix-live");
  writeFileSync(join(folder, "live.txt"), "live\n");
  git(folder, "add", "live.txt");
  git(folder, "commit", "-q", "-m", "live", `--author=t <t@example.com>`);
  const pushed = await client.callTool({ name: "push_branch", arguments: {} });
  assert.notEqual(pushed.isError, true, pushed.content[0].text);
  assert.equal(git(pull.bare, "rev-parse", "refs/heads/fix-live"), git(folder, "rev-parse", "HEAD"), "pushed from the copy read through the live sandbox");
  assert.deepEqual(execs, [], "nothing ran on the disk");
  assert.deepEqual(landed, [git(folder, "rev-parse", "HEAD")], "the push ran inside pushFrom, done before it returned");
  live = false;
  const held = await client.callTool({ name: "push_branch", arguments: { branch: "fix-later" } });
  assert.equal(held.isError, true, "with no sandbox live, the push runs on the disk, as the repository says");
  assert.deepEqual(execs, ["sh"]);
  assert.deepEqual(asked, [true, false], "asked at each push");
});

test("the agent's own MCP servers: each served at /mcp/<name> under its name, behind the pane's token, each call journaled and asked of the pane's one gate by its catalog name before it runs, a refusal journaled refused and never run; none named agentrun, none twice, none with no tool; a stray path is 404", { timeout: 120_000 }, async (t) => {
  const journal = [];
  const logged = [];
  const ran = [];
  const gated = [];
  const add = { name: "add", description: "Add two numbers.", input: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } } }, replaySafe: true, catalog: "mcp:calc/add", call: async (args, _signal, callId) => (ran.push({ args, callId }), { ok: true, text: String(args.a + args.b) }) };
  const mcp = await startPaneMcp({
    gate: async (tool, input, callId) => (gated.push({ tool, callId }), input.a < 0 ? "refused here" : undefined),
    servers: [{ name: "calc", tools: [add] }, { name: "agentrun", tools: [add] }, { name: "calc", tools: [add] }, { name: "empty", tools: [] }],
    journal: async (kind, data) => void journal.push({ kind, data }),
    redact: (text) => text,
    log: (line) => logged.push(line),
  });
  t.after(() => mcp.close());
  assert.deepEqual(mcp.servers, [{ name: "calc", url: mcp.url.replace(/\/mcp$/, "/mcp/calc"), tools: ["add"] }], "one server, under its name");
  assert.equal(logged.filter((line) => line.includes("is not served on the pane")).length, 3, logged.join("\n"));
  const config = parse(sessionConfig({ model: "m", proxyUrl: "http://proxy.test", keyEnv: "K", mcp: { name: PANE_MCP_NAME, url: mcp.url, tokenEnv: PANE_MCP_TOKEN_ENV, token: mcp.token, servers: mcp.servers } }));
  assert.deepEqual(Object.keys(config.mcp_servers).sort(), ["agentrun", "calc"]);
  assert.equal(config.mcp_servers.calc.bearer_token_env_var, PANE_MCP_TOKEN_ENV, "the same token, by name");

  const [calc] = mcp.servers;
  assert.equal((await fetch(calc.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" })).status, 401, "its token alone");
  for (const path of ["/mcp/other", "/mcp/%", "/mcp/agentrun%2F", "/mcp/"]) assert.equal((await fetch(mcp.url.replace(/\/mcp$/, path), { method: "POST", headers: { authorization: `Bearer ${mcp.token}` } })).status, 404, path);
  const client = await connect(t, calc.url, `Bearer ${mcp.token}`);
  assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name), ["add"]);
  assert.equal((await client.callTool({ name: "add", arguments: { a: 2, b: 3 } })).content[0].text, "5");
  const refused = await client.callTool({ name: "add", arguments: { a: -1, b: 3 } });
  assert.equal(refused.isError, true);
  assert.equal(refused.content[0].text, "refused here");
  assert.deepEqual(journal.map((entry) => [entry.kind, entry.data.tool ?? entry.data.status]), [[KINDS.callStart, "calc.add"], [KINDS.callEnd, "done"], [KINDS.callStart, "calc.add"], [KINDS.callEnd, "refused"]]);
  const started = journal.filter((entry) => entry.kind === KINDS.callStart).map((entry) => entry.data.callId);
  assert.deepEqual(gated, started.map((callId) => ({ tool: "mcp:calc/add", callId })), "each call asked of the gate by its catalog name, under the journaled call's id");
  assert.deepEqual(ran.map((one) => one.callId), started.slice(0, 1), "the refused call never ran");
});
