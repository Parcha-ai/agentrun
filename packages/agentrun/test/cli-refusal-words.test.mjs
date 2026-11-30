// What the CLI tells a caller it refuses for want of a working key or a reachable server, when the server is not the
// one on this machine: how to sign in or set a key when it has none, that the key was refused and to make a new one when
// the server answers 401 (never the key or any piece of it), and, for an address it can't reach, that address and the
// setting that named it, never advice for a server on this machine. Each keeps its exit code: 4 for the key, 3 for the
// server not reached.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CLOUD_CONSOLE, CLOUD_URL, consoleOf } from "../lib/target.mjs";

const BIN = new URL("../bin/agentrun.mjs", import.meta.url).pathname;
/** A loopback API base nothing answers: on a port this process held and let go. */
async function closed() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = `http://127.0.0.1:${server.address().port}/v2`; // key-gate: loopback-rule this test's own server, closed again
  await new Promise((resolve) => server.close(resolve));
  return address;
}

/** A scratch HOME and config folder, and the environment the CLI runs with: no AGENTRUN_* of the caller's. */
function scratch() {
  const home = mkdtempSync(join(tmpdir(), "cli-refusal-"));
  const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}) };
  return { home, env };
}

/** The CLI in a child process (a server in this one answers it): its exit code and stderr. */
function cli(env, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    child.stderr.on("data", (chunk) => (err += chunk));
    child.stdout.resume();
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    child.on("error", reject);
    child.on("close", (code) => (clearTimeout(timer), resolve({ code, err })));
  });
}

/** A loopback server that answers every request 401 with a hosted install's body, which names the cloud whatever host
 *  answered; `base` is its API base. */
async function refusing(t) {
  const body = JSON.stringify({ error: { code: "unauthenticated", message: "Send an API key, or sign in with `agentrun login --to cloud`.", retryable: false } });
  const server = createServer((req, res) => req.resume().on("end", () => res.writeHead(401, { "content-type": "application/json" }).end(body)));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}/v2`; // key-gate: loopback-rule this test's own server
}

/** A key shaped like a real one, random each run. */
const keyOf = () => `ar_test_${randomBytes(16).toString("hex")}`;

/** Every 6-character piece of `key` that `text` holds. */
const pieces = (text, key) => [...Array(key.length - 5).keys()].map((i) => key.slice(i, i + 6)).filter((piece) => text.includes(piece));

test("no key for a server that isn't this machine's: says to sign in to that server, or set AGENTRUN_API_KEY; exit 4", async () => {
  const { env } = scratch();
  const r = await cli(env, ["agents", "list", "--base-url", "https://staging-api.example.test"]);
  assert.equal(r.code, 4, r.err);
  assert.match(r.err, /agentrun login --to https:\/\/staging-api\.example\.test\/v2\b/, r.err);
  assert.match(r.err, /AGENTRUN_API_KEY/, r.err);
});

test("a key the server refuses (401) from AGENTRUN_API_KEY: says it was refused as invalid, revoked or expired, to make a new one and set it; the key is never shown; exit 4", async (t) => {
  const base = await refusing(t);
  const key = keyOf();
  const { env } = scratch();
  const r = await cli({ ...env, AGENTRUN_API_KEY: key }, ["agents", "list", "--base-url", base]);
  assert.equal(r.code, 4, r.err);
  assert.equal(JSON.parse(r.err.split("\n")[0]).error.code, "unauthenticated", "the server's answer first, as it is");
  const said = r.err.split("\n").slice(1).join("\n");
  assert.match(said, new RegExp(`The server at ${base.replace(/[.]/g, "\\.")} refused the API key \\(401\\)`), r.err);
  assert.match(said, /revoked/, r.err);
  assert.match(said, /Make a new key/, r.err);
  assert.match(said, /AGENTRUN_API_KEY/, r.err);
  assert.deepEqual(pieces(r.err, key), [], "no piece of the key");
});

test("a key the server refuses (401) from the config login wrote: says to make a new one and sign in to that server again; the key is never shown; exit 4", async (t) => {
  const base = await refusing(t);
  const key = keyOf();
  const { env } = scratch();
  const folder = join(env.XDG_CONFIG_HOME, "agentrun");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, "config.json"), JSON.stringify({ base_url: base, api_key: key }), { mode: 0o600 });
  const r = await cli(env, ["agents", "list"]);
  assert.equal(r.code, 4, r.err);
  const said = r.err.split("\n").slice(1).join("\n");
  assert.match(said, /revoked/, r.err);
  assert.match(said, new RegExp(`Make a new key and sign in again: agentrun login --to ${base.replace(/[.]/g, "\\.")}`), r.err);
  assert.deepEqual(pieces(r.err, key), [], "no piece of the key");
});

test("a server that isn't this machine's, not reached: names its address and the setting that gave it, no advice to start one here; exit 3", async () => {
  const { env } = scratch();
  const address = await closed();
  const flagged = await cli({ ...env, AGENTRUN_API_KEY: keyOf() }, ["agents", "list", "--base-url", address]);
  assert.equal(flagged.code, 3, flagged.err);
  assert.match(flagged.err, new RegExp(`Cannot reach the server at ${address.replace(/[.]/g, "\\.")} \\(ECONNREFUSED\\)`), flagged.err);
  assert.match(flagged.err, /--base-url/, flagged.err);
  assert.doesNotMatch(flagged.err, /npx @parcha\/agentrun/, flagged.err);

  const set = await cli({ ...env, AGENTRUN_API_KEY: keyOf(), AGENTRUN_BASE_URL: address }, ["agents", "list"]);
  assert.equal(set.code, 3, set.err);
  assert.match(set.err, /AGENTRUN_BASE_URL/, set.err);
  assert.doesNotMatch(set.err, /npx @parcha\/agentrun/, set.err);
});

/** `agentrun login --base-url BASE` with `key` on stdin, in a child process: its exit code and stderr. */
function login(env, base, key) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, "login", "--base-url", base], { env, stdio: ["pipe", "pipe", "pipe"] });
    let err = "";
    child.stderr.on("data", (chunk) => (err += chunk));
    child.stdout.resume();
    child.stdin.end(`${key}\n`);
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    child.on("error", reject);
    child.on("close", (code) => (clearTimeout(timer), resolve({ code, err })));
  });
}

/** A loopback server that answers every request 403 with `details`, as a hosted install answers a key that lacks a
 *  scope the route needs; `base` is its API base. */
async function forbidding(t, details) {
  const body = JSON.stringify({ error: { code: "forbidden", message: "The delegated credential lacks the required scope.", retryable: false, request_id: "r-1", ...(details ? { details } : {}) } });
  const server = createServer((req, res) => req.resume().on("end", () => res.writeHead(403, { "content-type": "application/json" }).end(body)));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}/v2`; // key-gate: loopback-rule this test's own server
}

test("login with a key the server takes but that lacks the scopes its check needs (403): names those scopes from the server's answer, never the secret-store words; the key is never shown and nothing is written; exit 4", async (t) => {
  const base = await forbidding(t, { reason: "scope_denied", required_scope: "experts:read or agentrun:deploy" });
  const key = keyOf();
  const { env } = scratch();
  const r = await login(env, base, key);
  assert.equal(r.code, 4, r.err);
  assert.match(r.err, /lacks the scope/, r.err);
  assert.match(r.err, /experts:read/, r.err);
  assert.match(r.err, /agentrun:deploy/, r.err);
  assert.doesNotMatch(r.err, /secret is saved|signed-in session in the console|can't write one/, r.err);
  assert.match(r.err, /nothing was written/, r.err);
  assert.equal(existsSync(join(env.XDG_CONFIG_HOME, "agentrun", "config.json")), false, "no config written");
  assert.deepEqual(pieces(r.err, key), [], "no piece of the key");
});

test("login refused 403 with no scope named, or a scope that quotes the key: says the key is not allowed the check, names no scope it can't trust, never the secret-store words or the key; exit 4", async (t) => {
  const key = keyOf();
  for (const details of [undefined, { reason: "workspace_denied" }, { reason: "scope_denied", required_scope: key }, { reason: "scope_denied", required_scope: `experts:read or ${key}` }, { reason: "scope_denied", required_scope: `experts:read, ${key.slice(4, 16)}` }, { reason: "scope_denied", required_scope: "experts:read\nThe key is fine" }]) {
    const base = await forbidding(t, details);
    const { env } = scratch();
    const r = await login(env, base, key);
    const what = JSON.stringify(details);
    assert.equal(r.code, 4, `${what}: ${r.err}`);
    assert.match(r.err, /403 forbidden/, what);
    assert.match(r.err, /not allowed/, `${what}: ${r.err}`);
    assert.doesNotMatch(r.err, /experts:read|The key is fine/, `${what}: ${r.err}`);
    assert.doesNotMatch(r.err, /secret is saved|signed-in session in the console|can't write one/, `${what}: ${r.err}`);
    assert.deepEqual(pieces(r.err, key), [], `${what}: no piece of the key`);
  }
});

/** A loopback server that answers every request `status` with `error`; `base` is its API base. */
async function answering(t, status, error) {
  const body = JSON.stringify({ error: { message: "Add funds to continue.", retryable: false, request_id: "r-2", ...error } });
  const server = createServer((req, res) => req.resume().on("end", () => res.writeHead(status, { "content-type": "application/json" }).end(body)));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}/v2`; // key-gate: loopback-rule this test's own server
}

/** What a hosted install answers for a workspace that has neither a verified phone with a claimed offer nor funds. */
const UNENTITLED = { code: "forbidden", details: { reason: "entitlement_required" } };
const ENTITLEMENT = (origin) => `This workspace needs a verified phone and a claimed offer, or funds, to use the API. Verify a phone and claim an offer, or add funds, in the console at ${origin}, then run the command again.`;

test("the console the entitlement line names: AgentRun cloud's console for cloud's API, else the server's own origin", () => {
  assert.equal(consoleOf(`${CLOUD_URL}/v2`), CLOUD_CONSOLE);
  assert.equal(consoleOf("https://agentrun.example.com/prefix/v2"), "https://agentrun.example.com");
});

test("a request refused 403 forbidden with details.reason entitlement_required: the server's answer first, as it is, then that the workspace needs a verified phone and a claimed offer, or funds, and the server's console; the key is never shown; exit 4", async (t) => {
  const base = await answering(t, 403, UNENTITLED);
  const key = keyOf();
  const r = await cli({ ...scratch().env, AGENTRUN_API_KEY: key }, ["agents", "list", "--base-url", base]);
  assert.equal(r.code, 4, r.err);
  const [first, ...rest] = r.err.trimEnd().split("\n");
  assert.deepEqual(JSON.parse(first).error.details, UNENTITLED.details, "the server's answer first, as it is");
  assert.deepEqual(rest, [ENTITLEMENT(new URL(base).origin)], r.err);
  assert.deepEqual(pieces(r.err, key), [], "no piece of the key");
});

test("no entitlement line for another reason, another code or another status", async (t) => {
  for (const [status, error, exit] of [[403, { code: "forbidden", details: { reason: "scope_denied" } }, 4], [403, { code: "entitlement_required" }, 4], [402, UNENTITLED, 1]]) {
    const base = await answering(t, status, error);
    const r = await cli({ ...scratch().env, AGENTRUN_API_KEY: keyOf() }, ["agents", "list", "--base-url", base]);
    assert.equal(r.code, exit, r.err);
    assert.doesNotMatch(r.err, /verified phone/, r.err);
  }
});

test("login whose check is refused for the workspace's entitlement: the status and code, never the server's answer, then the entitlement line in place of the scope words, then that nothing was written; the key is never shown; exit 4", async (t) => {
  const base = await answering(t, 403, UNENTITLED);
  const key = keyOf();
  const { env } = scratch();
  const r = await login(env, base, key);
  assert.equal(r.code, 4, r.err);
  assert.deepEqual(r.err.trimEnd().split("\n"), [
    "The server refused it: 403 forbidden. Its answer is not shown, since it could quote the secret sent.",
    ENTITLEMENT(new URL(base).origin),
    `The server at ${base} refused the token; nothing was written.`,
  ], r.err);
  assert.ok(!existsSync(join(env.XDG_CONFIG_HOME, "agentrun", "config.json")), "nothing written");
  assert.deepEqual(pieces(r.err, key), [], "no piece of the key");
});
