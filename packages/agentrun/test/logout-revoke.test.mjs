// `agentrun logout` revokes the key `agentrun login` kept on the server it names, where that server's capabilities say
// it serves DELETE /caller (features.caller_revoke), then removes the config file; it says both results, and exits 1
// when the key may still open the server. The key is in no output, and a server that offers no revoke is said to.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { main } from "../lib/cli.mjs";
import { removeAtEnd } from "./support.mjs";

const HOST = "127.0.0.1";

/** A fake server on loopback: GET /v2/capabilities (with `features`), and DELETE /v2/caller answered by `revoke`, which
 *  gets the request's Authorization. Every request it took, as "METHOD path auth?". */
async function fakeServer(t, { features = { caller: true, caller_revoke: true }, revoke = () => 204 } = {}) {
  const seen = [];
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, "http://h").pathname;
    seen.push(`${req.method} ${path}${req.headers.authorization ? " auth" : ""}`);
    req.resume();
    if (req.method === "GET" && path === "/v2/capabilities") {
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ features }));
    }
    if (req.method === "DELETE" && path === "/v2/caller") {
      const status = await revoke(req.headers.authorization);
      if (status === "drop") return void req.socket.destroy();
      res.writeHead(status, status === 204 ? {} : { "content-type": "application/json" });
      return void res.end(status === 204 ? undefined : JSON.stringify({ error: { code: "x", message: "SERVER-WORDS" } }));
    }
    res.writeHead(404).end();
  });
  await new Promise((done) => server.listen(0, HOST, done));
  t.after(() => new Promise((done) => (server.closeAllConnections(), server.close(() => done()))));
  return { base: `http://${HOST}:${server.address().port}/v2`, seen };
}

/** A signed-in config home: `{env, file}` with the config file login writes, for `base` and `token`. */
function signedIn(base, token) {
  const home = mkdtempSync(join(tmpdir(), "agentrun-logout-"));
  removeAtEnd(home);
  mkdirSync(join(home, "agentrun"), { recursive: true, mode: 0o700 });
  const file = join(home, "agentrun", "config.json");
  writeFileSync(file, JSON.stringify({ base_url: base, api_key: token }), { mode: 0o600 });
  return { env: { XDG_CONFIG_HOME: home }, file };
}

async function logout(env) {
  const out = [];
  const err = [];
  const stdin = Object.assign(Readable.from([]), { isTTY: false });
  const io = { stdin, stdout: { write: (text) => out.push(String(text)), on() {}, isTTY: false }, stderr: { write: (text) => err.push(String(text)) } };
  const code = await main(["logout"], env, io);
  return { code, json: JSON.parse(out.join("") || "null"), err: err.join("") };
}

const keyOf = () => `ar_test_${randomBytes(12).toString("hex")}`;

test("logout revokes the kept key on its server with DELETE /caller, that key alone, then removes the file: revoked, exit 0", async (t) => {
  const token = keyOf();
  const sent = [];
  const server = await fakeServer(t, { revoke: (auth) => (sent.push(auth), 204) });
  const { env, file } = signedIn(server.base, token);
  const out = await logout(env);
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(out.json, { config_file: file, removed: true, revoked: true, revoke: "revoked" });
  assert.deepEqual(sent, [`Bearer ${token}`]);
  assert.deepEqual(server.seen, ["GET /v2/capabilities", "DELETE /v2/caller auth"], "capabilities read with no key, then the one revoke");
  assert.equal(existsSync(file), false);
  assert.ok(!out.err.includes(token) && !JSON.stringify(out.json).includes(token), "the key is in no output");
});

test("logout: a key the server already refuses (401) opens nothing there: revoked, already_invalid, exit 0", async (t) => {
  const server = await fakeServer(t, { revoke: () => 401 });
  const { env, file } = signedIn(server.base, keyOf());
  const out = await logout(env);
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(out.json, { config_file: file, removed: true, revoked: true, revoke: "already_invalid" });
});

test("logout: a server that offers no revoke is said to, the file removed, the key not sent: not revoked, exit 0", async (t) => {
  const server = await fakeServer(t, { features: { caller: true } });
  const { env, file } = signedIn(server.base, keyOf());
  const out = await logout(env);
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(out.json, { config_file: file, removed: true, revoked: false, revoke: "not_offered" });
  assert.deepEqual(server.seen, ["GET /v2/capabilities"], "the key is sent nowhere");
  assert.match(out.err, /^Not revoked: the server at \S+ offers no revoke to a key, so it still opens the server until it expires\. Revoke it in the console at http:\/\/127\.0\.0\.1:\d+, under API keys\./);
  assert.equal(existsSync(file), false);
});

test("logout: a revoke the server refuses, or a server not reached, leaves a key that may still open it: removed, not revoked, exit 1, in this CLI's words", async (t) => {
  const server = await fakeServer(t, { revoke: () => 403 });
  const refused = signedIn(server.base, keyOf());
  const out = await logout(refused.env);
  assert.equal(out.code, 1);
  assert.deepEqual(out.json, { config_file: refused.file, removed: true, revoked: false, revoke: "refused" });
  assert.match(out.err, /^Not revoked: the server at \S+ answered 403, so the key may still open it\. Revoke it in the console at/);
  assert.ok(!out.err.includes("SERVER-WORDS"), "the server's words are not printed");

  // The connection closed before the revoke's answer: the key may still open the server.
  const dropping = await fakeServer(t, { revoke: () => "drop" });
  const dropped = signedIn(dropping.base, keyOf());
  const lost = await logout(dropped.env);
  assert.equal(lost.code, 1);
  assert.deepEqual(lost.json, { config_file: dropped.file, removed: true, revoked: false, revoke: "unreachable" });
  assert.match(lost.err, /^Not revoked: could not reach the server at \S+ \(\w+\), so the key may still open it/);

  // No server at all: no capabilities to read, so nothing says it offers a revoke and the key is sent nowhere.
  const port = await new Promise((resolve) => {
    const probe = createServer();
    probe.listen(0, HOST, () => {
      const free = probe.address().port;
      probe.close(() => resolve(free));
    });
  });
  const nowhere = signedIn(`http://${HOST}:${port}/v2`, keyOf());
  const off = await logout(nowhere.env);
  assert.deepEqual([off.code, off.json.revoke, off.json.removed], [0, "not_offered", true]);
});

test("logout: no file, or a file not private, sends no key and removes what is there", async (t) => {
  const server = await fakeServer(t);
  const none = signedIn(server.base, keyOf());
  assert.equal((await logout(none.env)).code, 0);
  const again = await logout(none.env);
  assert.deepEqual([again.code, again.json], [0, { config_file: none.file, removed: false, revoked: false, revoke: "no_key" }]);

  const open = signedIn(server.base, keyOf());
  chmodSync(open.file, 0o644);
  const seenBefore = server.seen.length;
  const out = await logout(open.env);
  assert.deepEqual([out.code, out.json.revoke, out.json.removed], [0, "no_key", true]);
  assert.equal(server.seen.length, seenBefore, "a file another user could have written sends its key nowhere");
});

test("logout: a config whose server address is no URL is not sent anywhere, and the file still goes: unreachable, exit 1", async () => {
  for (const base of ["", "not a url", "file:///etc/agentrun"]) {
    const { env, file } = signedIn(base, keyOf());
    const out = await logout(env);
    assert.equal(out.code, 1, `${JSON.stringify(base)}: ${out.err}`);
    assert.deepEqual(out.json, { config_file: file, removed: true, revoked: false, revoke: "unreachable" });
    assert.match(out.err, /^Not revoked: the server address in \S+ is not an http\(s\) URL, so the key was sent nowhere/);
    assert.equal(existsSync(file), false);
  }
});

test("logout: a login that writes a new config while the revoke waits keeps it; logout removes only the file it read, and says so, exit 1", async (t) => {
  const first = keyOf();
  const second = keyOf();
  let signed;
  const server = await fakeServer(t, {
    // The second login lands while the first key's revoke is in flight.
    revoke: async () => {
      writeFileSync(signed.file, JSON.stringify({ base_url: server.base, api_key: second }), { mode: 0o600 });
      return 204;
    },
  });
  signed = signedIn(server.base, first);
  const out = await logout(signed.env);
  assert.equal(out.code, 1);
  assert.deepEqual(out.json, { config_file: signed.file, removed: false, revoked: true, revoke: "revoked" });
  assert.match(out.err, /was written by another login while logout ran, so it was left as it is/);
  assert.equal(JSON.parse(readFileSync(signed.file, "utf8")).api_key, second, "the newer login's key is kept");
  assert.ok(!out.err.includes(first) && !out.err.includes(second), "no key in any output");
});

test("logout: another logout that removes the file while this one's revoke waits is no replacement: nothing left to remove, revoked, exit 0", async (t) => {
  let signed;
  const server = await fakeServer(t, {
    // The overlapping logout removes the file while this one's revoke is in flight.
    revoke: async () => {
      rmSync(signed.file);
      return 204;
    },
  });
  signed = signedIn(server.base, keyOf());
  const out = await logout(signed.env);
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(out.json, { config_file: signed.file, removed: false, revoked: true, revoke: "revoked" });
  assert.doesNotMatch(out.err, /written by another login/);
  assert.equal(existsSync(signed.file), false);
});

test("logout: a file swapped for one this user could not have written while the revoke waits is left as it is, exit 1", async (t) => {
  let signed;
  const server = await fakeServer(t, {
    revoke: async () => {
      writeFileSync(signed.file, "{}");
      chmodSync(signed.file, 0o644);
      return 204;
    },
  });
  signed = signedIn(server.base, keyOf());
  const out = await logout(signed.env);
  assert.equal(out.code, 1);
  assert.deepEqual(out.json, { config_file: signed.file, removed: false, revoked: true, revoke: "revoked" });
  assert.match(out.err, /was written by another login while logout ran, so it was left as it is/);
  assert.equal(existsSync(signed.file), true);
});
