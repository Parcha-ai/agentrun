// What the CLI tells a caller it refuses for want of a working key or a reachable server, when the server is not the
// one on this machine: how to sign in or set a key when it has none, that the key was refused and to make a new one when
// the server answers 401 (never the key or any piece of it), and, for an address it can't reach, that address and the
// setting that named it, never advice for a server on this machine. Each keeps its exit code: 4 for the key, 3 for the
// server not reached.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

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
