// A server only this machine's https proxy can reach: HTTPS_PROXY and NO_PROXY, as curl reads them.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import dns from "node:dns";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttp } from "node:http";
import { createServer as createHttps } from "node:https";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setDefaultCACertificates } from "node:tls";
import { proxied, throughProxy } from "../lib/https-proxy.mjs";
import { installConnectorPython } from "../lib/connect.mjs";
import { probe } from "../lib/pane.mjs";

const HOST = "agentrun.invalid"; // a name no resolver answers
const dir = mkdtempSync(join(tmpdir(), "https-proxy-"));
const cert = join(dir, "cert.pem");
const key = join(dir, "key.pem");
const seen = []; // what the proxy was asked
let silent = false;
let server, plain, proxy, archive;

const listen = (made) => new Promise((resolve) => made.listen(0, "127.0.0.1", () => resolve(made)));
const portOf = (made) => made.address().port;
const answer = (req, res) => res.setHeader("content-type", "application/json").end(JSON.stringify({ data: [], authorization: req.headers.authorization }));
const upgrade = (req, socket) => {
  const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  socket.on("error", () => {}).on("data", () => socket.end()).write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
};

before(async () => {
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", "/CN=x", "-addext", `subjectAltName=DNS:${HOST},DNS:localhost`, "-keyout", key, "-out", cert], { stdio: "ignore" });
  setDefaultCACertificates([readFileSync(cert, "utf8")]);
  mkdirSync(join(dir, "python/bin"), { recursive: true });
  writeFileSync(join(dir, "python/bin/python3"), "test runtime", { mode: 0o700 });
  archive = execFileSync("tar", ["-czf", "-", "-C", dir, "python"]);
  server = await listen(createHttps({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    if (req.url === "/python.tar.gz") res.end(archive);
    else answer(req, res);
  }).on("upgrade", upgrade));
  plain = await listen(createHttp(answer));
  proxy = await listen(createHttp((req, res) => (seen.push(`${req.method} ${req.url}`), res.writeHead(502).end())).on("connect", (req, socket) => {
    seen.push(`CONNECT ${req.url}${req.headers["proxy-authorization"] ? ` ${req.headers["proxy-authorization"]}` : ""}`);
    socket.on("error", () => {});
    if (silent) return;
    if (!req.url.startsWith(`${HOST}:`)) return void socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    const on = connect(Number(req.url.split(":")[1]), "127.0.0.1", () => (socket.write("HTTP/1.1 200 Connection established\r\n\r\n"), socket.pipe(on).pipe(socket)));
    on.on("error", () => socket.destroy());
  }));
});
after(() => {
  for (const made of [server, plain, proxy]) made.closeAllConnections(), made.close();
  rmSync(dir, { recursive: true, force: true });
});

/** What the proxy was asked while `work` ran behind `env`'s proxy settings. */
async function behind(env, work) {
  seen.length = 0;
  const direct = throughProxy(env);
  try {
    await work();
  } finally {
    direct();
  }
  return [...seen];
}
const far = () => new URL(`https://${HOST}:${portOf(server)}/v2`);
const opens = (url) => new Promise((resolve) => {
  const ws = new WebSocket(url);
  ws.onopen = () => (ws.close(), resolve(true));
  ws.onerror = () => resolve(false);
});

test("requests, a terminal's connection and a WebSocket to an https server go through HTTPS_PROXY, its password to the proxy alone", async () => {
  const login = "me:p%40ss"; // made up; kept out of the address as written, which reads as a leaked password
  const env = { HTTPS_PROXY: `http://${login}@127.0.0.1:${portOf(proxy)}` };
  const through = [`CONNECT ${far().host} Basic ${Buffer.from("me:p@ss").toString("base64")}`];
  assert.deepEqual(await behind(env, async () => assert.equal((await (await fetch(`${far()}/runs`, { headers: { authorization: "Bearer k" } })).json()).authorization, "Bearer k")), through);
  assert.deepEqual(await behind(env, async () => assert.equal((await probe(far(), "/v2/runs/r1/attach/claude", "k")).status, 101)), through);
  assert.deepEqual(await behind(env, async () => assert.equal(await opens(`wss://${far().host}/v2/runs/r1/attach/grok`), true)), through);
  assert.equal((await probe(far(), "/v2", "k")).status, 0, "and none of it once the command is done");
});

test("a % in the proxy's login that starts no escape is a %, and never ends the command", async () => {
  for (const [login, read] of [["me:p%ZZ%40", "me:p%ZZ@"], ["me:50%", "me:50%"], ["%ff:pw", "%ff:pw"]]) {
    const asked = await behind({ HTTPS_PROXY: `http://${login}@127.0.0.1:${portOf(proxy)}` }, async () => {
      assert.equal((await fetch(`${far()}/runs`)).status, 200);
      assert.equal((await probe(far(), "/v2/runs/r1/attach/claude", "k")).status, 101);
    });
    assert.deepEqual(asked, Array(2).fill(`CONNECT ${far().host} Basic ${Buffer.from(read).toString("base64")}`));
  }
});

test("NO_PROXY, this machine and a plain http server are reached directly, HTTP_PROXY set or not", async () => {
  const address = `http://127.0.0.1:${portOf(proxy)}`;
  process.env.HTTP_PROXY = address;
  try {
    const near = new URL(`https://localhost:${portOf(server)}/v2`);
    const asked = await behind({ HTTPS_PROXY: address, HTTP_PROXY: address, NO_PROXY: "example.com, .corp.invalid other.invalid:8443" }, async () => {
      assert.equal((await fetch(`${near}/runs`)).status, 200);
      assert.equal((await probe(near, "/v2", "k")).status, 101);
      assert.equal((await fetch(`http://127.0.0.1:${portOf(plain)}/v2`)).status, 200);
      for (const url of ["https://example.com", "https://a.example.com/v2", "https://corp.invalid", "https://b.corp.invalid", "https://other.invalid:8443", "https://a.other.invalid:8443", "http://agentrun.example"]) assert.equal(proxied(url), false, url);
      for (const url of ["https://notexample.com", "https://other.invalid", far()]) assert.equal(proxied(url), true, `${url}`);
    });
    assert.deepEqual(asked, []);
    assert.equal(process.env.HTTP_PROXY, address);
  } finally {
    delete process.env.HTTP_PROXY;
  }
});

test("a proxy's address may leave out http://; none is used for NO_PROXY=* or a SOCKS address", async () => {
  const bare = `127.0.0.1:${portOf(proxy)}`;
  assert.deepEqual(await behind({ https_proxy: bare }, async () => assert.equal((await fetch(far())).status, 200)), [`CONNECT ${far().host}`]);
  for (const env of [{ https_proxy: bare, no_proxy: "*" }, { https_proxy: `socks5://${bare}` }, {}]) assert.deepEqual(await behind(env, async () => assert.equal(proxied(far()), false)), []);
});

test("a proxy that refuses, is gone or never answers is no connection, and a terminal that leaves waits for none", async () => {
  const HTTPS_PROXY = `http://127.0.0.1:${portOf(proxy)}`;
  await behind({ HTTPS_PROXY }, async () => {
    assert.deepEqual(await probe(new URL("https://refused.invalid/v2"), "/v2", "k"), { status: 0 });
    silent = true;
    const left = new AbortController();
    setTimeout(() => left.abort(), 50);
    const from = Date.now();
    assert.deepEqual(await probe(far(), "/v2", "k", left.signal), { status: 0 });
    assert.ok(Date.now() - from < 5_000);
    silent = false;
  });
  await behind({ HTTPS_PROXY: "http://127.0.0.1:1" }, async () => assert.deepEqual(await probe(far(), "/v2", "k"), { status: 0 }));
});

test("a command's requests go through it, and one that fails names the proxy, or the certificate", async () => {
  const run = async (HTTPS_PROXY, trust = cert) => {
    const { HTTP_PROXY, http_proxy, https_proxy, NO_PROXY, no_proxy, NODE_USE_SYSTEM_CA, ...env } = process.env;
    const child = spawn(process.execPath, [new URL("../bin/agentrun.mjs", import.meta.url).pathname, "runs", "list", "--base-url", `${far()}`], { env: { ...env, HOME: dir, AGENTRUN_API_KEY: "k", AGENTRUN_TELEMETRY: "0", NODE_EXTRA_CA_CERTS: trust, HTTPS_PROXY } });
    let out = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (out += chunk));
    const code = await new Promise((resolve) => child.once("close", resolve));
    return { code, out };
  };
  const good = await run(`http://127.0.0.1:${portOf(proxy)}`);
  assert.equal(good.code, 0, good.out);
  assert.match(good.out, /"data": ?\[\]/);
  const unused = "me:secret";
  const bad = await run(`http://${unused}@127.0.0.1:1`);
  assert.equal(bad.code, 3);
  assert.match(bad.out, /^Cannot reach the server at https:\/\/agentrun\.invalid:\d+\/v2 \(ECONNREFUSED\), the address --base-url names\. It is reached through the proxy HTTPS_PROXY names: check that proxy, name the server in NO_PROXY, or /);
  assert.doesNotMatch(bad.out, /secret/);
  const untrusted = await run(`http://127.0.0.1:${portOf(proxy)}`, "");
  assert.equal(untrusted.code, 3);
  assert.match(untrusted.out, /\(DEPTH_ZERO_SELF_SIGNED_CERT\), the address --base-url names\. Node\.js does not trust the certificate it answered with: .* set NODE_USE_SYSTEM_CA=1 to trust what this machine trusts, or /);
});

function localOnly(t, direct) {
  seen.length = 0;
  const lookup = dns.lookup;
  t.mock.method(dns, "lookup", (name, ...args) => {
    if (name !== direct) throw new Error("No direct route");
    return lookup("127.0.0.1", ...args);
  });
}

function download(env, host = HOST, digest = createHash("sha256").update(archive).digest("hex")) {
  return installConnectorPython({
    root: mkdtempSync(join(dir, "cache-")), digest, env,
    url: `https://${host}:${portOf(server)}/python.tar.gz`, signal: AbortSignal.timeout(5000),
  });
}

test("connect downloads and verifies Python through HTTPS_PROXY", async t => {
  localOnly(t);
  const env = { HTTPS_PROXY: `http://127.0.0.1:${portOf(proxy)}` };
  assert.equal(readFileSync(await download(env), "utf8"), "test runtime");
  assert.deepEqual(seen, [`CONNECT ${far().host}`]);
  assert.equal(proxied(far()), false);
  await assert.rejects(download(env, HOST, "0".repeat(64)), /SHA-256/);
});

test("connect downloads Python directly for a host in NO_PROXY", async t => {
  localOnly(t, HOST);
  const env = { HTTPS_PROXY: `http://127.0.0.1:${portOf(proxy)}`, NO_PROXY: HOST };
  assert.equal(readFileSync(await download(env), "utf8"), "test runtime");
  await assert.rejects(download(env, HOST, "0".repeat(64)), {
    message: `Could not download connector Python from ${HOST} directly (SHA-256 mismatch) — install Python 3.12 or newer on PATH to avoid the download.`,
  });
  assert.deepEqual(seen, []);
});

test("connect names the Python host, proxy route and PATH alternative on refusal", async t => {
  localOnly(t);
  const login = "sample:secret";
  const env = { https_proxy: `http://${login}@127.0.0.1:${portOf(proxy)}` };
  await assert.rejects(download(env, "refused.invalid"), {
    message: "Could not download connector Python from refused.invalid through the proxy — install Python 3.12 or newer on PATH to avoid the download.",
  });
  assert.equal(seen.length, 1);
  assert.match(seen[0], /^CONNECT refused\.invalid:/);
  assert.equal(proxied(far()), false);
});
