// `agentrun whoami`: which server the CLI talks to and where its key comes from, once that server has taken the key on
// an authenticated read: GET /v2/caller where capabilities says the server serves it (features.caller), whose answer
// (the credential's kind, key and workspace) it prints; else GET /v2/agents?limit=1, with `caller` null. Capabilities
// answers anyone, so a 200 there proves nothing about the key. It names the key's source only, never the key or any piece of it. A key the server refuses, a
// server not reached and no key at all end as every other command's do (4, 3, 4), and this machine's server token goes
// only to this machine's server.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { keptEnv, refusedPort, scratch as serverScratch, server as serve } from "./support.mjs";

const BIN = new URL("../bin/agentrun.mjs", import.meta.url).pathname;

function scratch() {
  const home = mkdtempSync(join(tmpdir(), "cli-whoami-"));
  const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}) };
  return { home, env };
}

function cli(env, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    child.on("error", reject);
    child.on("close", (code) => (clearTimeout(timer), resolve({ code, out, err })));
  });
}

/** A loopback server as both backends are: GET /v2/capabilities answers anyone (200, with any key or none), and GET
 *  /v2/agents?limit=1 answers the one key `key` (200, an empty list) and 401 to any other. `agents` replaces the list's
 *  body. With `caller`, capabilities says `features.caller: true` and GET /v2/caller answers the key with it (401 to any
 *  other); `capabilities` (`{status, body}`) replaces capabilities' answer. Each request is recorded with the
 *  authorization it carried. */
async function serverTaking(t, key, { agents = { agents: [], next_cursor: null }, caller, capabilities } = {}) {
  const requests = [];
  const server = createServer((req, res) => req.resume().on("end", () => {
    requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
    if (req.url === "/v2/capabilities") {
      if (capabilities) return res.writeHead(capabilities.status, { "content-type": "application/json" }).end(capabilities.body);
      return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ harnesses: [], tools: [], features: caller === undefined ? {} : { caller: true } }));
    }
    if (req.headers.authorization !== `Bearer ${key}`) return res.writeHead(401, { "content-type": "application/json" }).end('{"error":{"code":"unauthenticated","message":"Unknown key."}}');
    if (caller !== undefined && req.url === "/v2/caller") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(caller));
    if (req.url !== "/v2/agents?limit=1") return res.writeHead(404, { "content-type": "application/json" }).end('{"error":{"code":"not_found","message":"No such route."}}');
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(agents));
  }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return { base: `http://127.0.0.1:${server.address().port}/v2`, requests }; // key-gate: loopback-rule this test's own server
}

const keyOf = () => `ar_test_${randomBytes(16).toString("hex")}`;

/** Every 6-character piece of `key` that `text` holds. */
const pieces = (text, key) => [...Array(key.length - 5).keys()].map((i) => key.slice(i, i + 6)).filter((piece) => text.includes(piece));

test("whoami with AGENTRUN_API_KEY: the server's address, the key's source by name, and that the server took it; no piece of the key", async (t) => {
  const key = keyOf();
  const server = await serverTaking(t, key);
  const { env } = scratch();
  const r = await cli({ ...env, AGENTRUN_API_KEY: key }, ["whoami", "--base-url", server.base]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), { base_url: server.base, key: "AGENTRUN_API_KEY", key_file: null, accepted: true, caller: null });
  assert.deepEqual(server.requests.map((one) => `${one.method} ${one.url}`), ["GET /v2/capabilities", "GET /v2/agents?limit=1"]);
  assert.deepEqual(pieces(r.out + r.err, key), [], "no piece of the key");
});

test("whoami after agentrun login: names login and its config file as the key's source; no piece of the key", async (t) => {
  const key = keyOf();
  const server = await serverTaking(t, key);
  const { env } = scratch();
  const folder = join(env.XDG_CONFIG_HOME, "agentrun");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const config = join(folder, "config.json");
  writeFileSync(config, JSON.stringify({ base_url: server.base, api_key: key }), { mode: 0o600 });
  const r = await cli(env, ["whoami"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), { base_url: server.base, key: "agentrun login", key_file: config, accepted: true, caller: null });
  assert.deepEqual(pieces(r.out + r.err, key), [], "no piece of the key");
});

test("whoami on this machine's server: its own token, sent only to its own address; another address with no key gets none of it (exit 4)", async (t) => {
  const token = keyOf();
  const local = await serverTaking(t, token);
  const other = await serverTaking(t, keyOf());
  const { home, env } = scratch();
  const data = join(home, "data");
  mkdirSync(data, { recursive: true, mode: 0o700 });
  writeFileSync(join(data, ".token"), token, { mode: 0o600 });
  writeFileSync(join(data, ".server.json"), JSON.stringify({ base_url: local.base, pid: process.pid, token_file: ".token" }), { mode: 0o600 });
  const here = await cli(env, ["whoami", "--data", data]);
  assert.equal(here.code, 0, here.err);
  assert.deepEqual(JSON.parse(here.out), { base_url: local.base, key: "this machine's server token", key_file: join(data, ".token"), accepted: true, caller: null });
  assert.equal(local.requests.at(-1).authorization, `Bearer ${token}`);
  assert.deepEqual(pieces(here.out + here.err, token), [], "no piece of the token");

  const elsewhere = await cli(env, ["whoami", "--data", data, "--base-url", other.base]);
  assert.equal(elsewhere.code, 4, elsewhere.err);
  assert.match(elsewhere.err, /^No token for /);
  assert.deepEqual(other.requests, [], "nothing sent to another address");
});

test("whoami with a key the server refuses: the server's answer, the CLI's words for a refused key, exit 4; nothing on stdout", async (t) => {
  const server = await serverTaking(t, keyOf());
  const key = keyOf();
  const { env } = scratch();
  const r = await cli({ ...env, AGENTRUN_API_KEY: key }, ["whoami", "--base-url", server.base]);
  assert.equal(r.code, 4, r.err);
  assert.equal(r.out, "");
  assert.match(r.err, /refused the API key \(401\): it is not a valid key there, or it was revoked or has expired\. Make a new key and set AGENTRUN_API_KEY to it\./, r.err);
  assert.deepEqual(pieces(r.err, key), [], "no piece of the key");
});

test("a server not reached stays not reached while the servers of tests running beside it take ports: exit 3, never another server's answer", async (t) => {
  const { env } = scratch();
  const port = await refusedPort(t);
  // What a test running beside this one does: a server of its own on whatever port it is given, here this one, on each
  // address a server listens on. One that took the port would answer the key with its own refusal, and whoami would end 4.
  for (const host of ["127.0.0.1", "0.0.0.0", "::"]) {
    const beside = createServer((req, res) => req.resume().on("end", () => res.writeHead(403, { "content-type": "application/json" }).end('{"error":{"code":"forbidden","message":"The delegated credential lacks the required scope."}}')));
    beside.on("error", () => {});
    await new Promise((resolve) => { beside.once("error", resolve); beside.listen(port, host, resolve); });
    t.after(() => beside.close());
  }
  const unreached = await cli({ ...env, AGENTRUN_API_KEY: keyOf() }, ["whoami", "--base-url", `http://127.0.0.1:${port}/v2`]); // key-gate: loopback-rule a port of this test's own that refuses
  assert.equal(unreached.code, 3, unreached.err);
  assert.match(unreached.err, /Cannot reach the server at .+ \(ECONNREFUSED\)/);
});

test("whoami with no key for a remote server, or a server not reached: exit 4 and exit 3, as every command", async (t) => {
  const { env } = scratch();
  const none = await cli(env, ["whoami", "--base-url", "https://staging-api.example.test"]);
  assert.equal(none.code, 4, none.err);
  assert.match(none.err, /agentrun login --to https:\/\/staging-api\.example\.test\/v2/);

  const address = `http://127.0.0.1:${await refusedPort(t)}/v2`; // key-gate: loopback-rule a port of this test's own that refuses
  const unreached = await cli({ ...env, AGENTRUN_API_KEY: keyOf() }, ["whoami", "--base-url", address]);
  assert.equal(unreached.code, 3, unreached.err);
  assert.match(unreached.err, /Cannot reach the server at .+ \(ECONNREFUSED\), the address --base-url names/);
});

test("whoami takes only the agents list as the key's check: a 200 of another shape is no check, exit 1 and nothing on stdout", async (t) => {
  const key = keyOf();
  const server = await serverTaking(t, key, { agents: { ok: true } });
  const { env } = scratch();
  const r = await cli({ ...env, AGENTRUN_API_KEY: key }, ["whoami", "--base-url", server.base]);
  assert.equal(r.code, 1, r.err);
  assert.equal(r.out, "");
  assert.match(r.err, /answered the key check with 200, not an agents list/);
});

test("whoami on a real server: capabilities answers a wrong key 200, so whoami checks the key on GET /v2/caller and refuses it (exit 4); its own token is taken and named", async (t) => {
  const { dir, env } = serverScratch("whoami");
  const running = await serve(t, { data: join(dir, "data"), env: keptEnv() });
  const wrong = keyOf();
  const open = await fetch(`${running.base}/capabilities`, { headers: { authorization: `Bearer ${wrong}` } });
  await open.arrayBuffer();
  assert.equal(open.status, 200, "capabilities answers any caller, a wrong key too: it checks no key");

  const refused = await cli({ ...env, AGENTRUN_API_KEY: wrong }, ["whoami", "--base-url", running.base]);
  assert.equal(refused.code, 4, refused.err);
  assert.equal(refused.out, "");
  assert.match(refused.err, /refused the API key \(401\)/);
  assert.deepEqual(pieces(refused.err, wrong), [], "no piece of the key");

  const own = await cli(env, ["whoami", "--data", running.data]);
  assert.equal(own.code, 0, own.err);
  assert.deepEqual(JSON.parse(own.out), { base_url: running.base, key: "this machine's server token", key_file: join(running.data, ".token"), accepted: true, caller: { kind: "server_token", key: { id: "default", name: "default" }, workspace: null } });
  assert.deepEqual(pieces(own.out + own.err, running.token), [], "no piece of the token");
});

const TEAM = { kind: "workspace_key", key: { id: "key_7", name: "deploy bot" }, workspace: { id: "team:42", name: "Research" } };

test("whoami where capabilities says features.caller: GET /v2/caller is the check, and its kind, key and workspace are printed; no list read, no piece of the key", async (t) => {
  for (const caller of [TEAM, { kind: "personal_key", key: { id: "key_9", name: "laptop" }, workspace: { id: "user:5", name: "Personal" } }, { kind: "session", key: null, workspace: null }]) {
    const key = keyOf();
    const server = await serverTaking(t, key, { caller });
    const { env } = scratch();
    const r = await cli({ ...env, AGENTRUN_API_KEY: key }, ["whoami", "--base-url", server.base]);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(JSON.parse(r.out), { base_url: server.base, key: "AGENTRUN_API_KEY", key_file: null, accepted: true, caller });
    assert.deepEqual(server.requests.map((one) => `${one.method} ${one.url}`), ["GET /v2/capabilities", "GET /v2/caller"]);
    assert.deepEqual(server.requests.map((one) => one.authorization), [undefined, `Bearer ${key}`], "capabilities is read with no key");
    assert.deepEqual(pieces(r.out + r.err, key), [], "no piece of the key");
  }
});

test("whoami prints only the caller's kind, key and workspace: a field the contract doesn't name is left out", async (t) => {
  const key = keyOf();
  const server = await serverTaking(t, key, { caller: { ...TEAM, extra: "x", key: { ...TEAM.key, owner: "someone" } } });
  const { env } = scratch();
  const r = await cli({ ...env, AGENTRUN_API_KEY: key }, ["whoami", "--base-url", server.base]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out).caller, TEAM);
});

test("whoami where the server serves GET /v2/caller and refuses the key there: the refused-key words, exit 4, nothing on stdout", async (t) => {
  const server = await serverTaking(t, keyOf(), { caller: TEAM });
  const key = keyOf();
  const { env } = scratch();
  const r = await cli({ ...env, AGENTRUN_API_KEY: key }, ["whoami", "--base-url", server.base]);
  assert.equal(r.code, 4, r.err);
  assert.equal(r.out, "");
  assert.match(r.err, /refused the API key \(401\)/);
  assert.deepEqual(server.requests.map((one) => `${one.method} ${one.url}`), ["GET /v2/capabilities", "GET /v2/caller"]);
  assert.deepEqual(pieces(r.err, key), [], "no piece of the key");
});

test("whoami takes only a caller answer from GET /v2/caller: another shape is no check, exit 1 and nothing on stdout", async (t) => {
  for (const caller of [{ ok: true }, { kind: "root", key: null, workspace: null }, { kind: "workspace_key", key: { id: 7, name: "x" }, workspace: null }, { kind: "session", key: null }, []]) {
    const key = keyOf();
    const server = await serverTaking(t, key, { caller });
    const { env } = scratch();
    const r = await cli({ ...env, AGENTRUN_API_KEY: key }, ["whoami", "--base-url", server.base]);
    assert.equal(r.code, 1, `${JSON.stringify(caller)}: ${r.err}`);
    assert.equal(r.out, "");
    assert.match(r.err, /answered GET \/v2\/caller with 200, not a caller/);
  }
});

test("whoami where capabilities can't be read (an error, not JSON, no features): the agents list is the check, caller null", async (t) => {
  for (const capabilities of [{ status: 500, body: '{"error":{"code":"internal","message":"x"}}' }, { status: 200, body: "not json" }, { status: 200, body: '{"features":{"caller":"yes"}}' }]) {
    const key = keyOf();
    const server = await serverTaking(t, key, { capabilities });
    const { env } = scratch();
    const r = await cli({ ...env, AGENTRUN_API_KEY: key }, ["whoami", "--base-url", server.base]);
    assert.equal(r.code, 0, `${capabilities.body}: ${r.err}`);
    assert.equal(r.err, "");
    assert.deepEqual(JSON.parse(r.out), { base_url: server.base, key: "AGENTRUN_API_KEY", key_file: null, accepted: true, caller: null });
  }
});
