import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import dns from "node:dns/promises";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, setGlobalProxyFromEnv } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect, createServer as createTcpServer } from "node:net";
import { join } from "node:path";
import tls from "node:tls";
import { test } from "node:test";
import { feedAt, mcpServerAt, systemNetwork } from "../dist/mcp-oauth.js";
import { scratch } from "./support.mjs";

async function listen(t, server) {
  const sockets = new Set();
  server.on("connection", socket => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    return new Promise(resolve => server.close(resolve));
  });
  return server.address().port;
}

async function proxy(t, { forward, refuse = false, hold = false, resolve } = {}) {
  const tunnels = [];
  const resolutions = [];
  const server = createServer((req, res) => {
    resolutions.push({ method: req.method, path: req.url, host: req.headers.host, version: req.headers["x-agentrun-resolve"], target: req.headers["x-agentrun-resolve-target"], auth: req.headers["proxy-authorization"] });
    if (!resolve) return res.writeHead(502).end();
    resolve(req, res);
  });
  server.on("connect", (req, socket, head) => {
    tunnels.push({ target: req.url, host: req.headers["x-agentrun-target-host"], auth: req.headers["proxy-authorization"] });
    if (hold) { socket.resume(); return; }
    if (refuse) return socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    const upstream = connect(forward, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(socket).pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
    socket.once("close", () => upstream.destroy());
    upstream.once("close", () => socket.destroy());
  });
  const port = await listen(t, server);
  const url = new URL(`http://127.0.0.1:${port}`); url.username = "proxy-user"; url.password = "not-a-secret";
  return { server, tunnels, resolutions, url: url.href };
}

test("failed local DNS uses only the URL's selected proxy resolver before checking every answer; working and private DNS never fall back", async t => {
  let local = "unresolved", addresses = ["1.1.1.1", "2606:4700:4700::1111"];
  t.mock.method(dns, "lookup", async () => {
    if (local === "unresolved") throw Object.assign(new Error("test DNS unavailable"), { code: "EAI_AGAIN" });
    return [{ address: local, family: 4 }];
  });
  const reply = (_req, res) => {
    const body = JSON.stringify({ version: 1, addresses });
    res.writeHead(200, { "X-AgentRun-Resolve": "1", "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }).end(body);
  };
  const secure = await proxy(t, { resolve: reply }), plain = await proxy(t, { resolve: reply });
  let restore = setGlobalProxyFromEnv({ HTTPS_PROXY: secure.url, HTTP_PROXY: plain.url });
  const signal = new AbortController().signal;
  try {
    assert.deepEqual(await mcpServerAt(new URL("https://mcp.example.invalid"), signal, systemNetwork), { address: "1.1.1.1" });
    assert.deepEqual(await feedAt(new URL("http://feed.example.invalid"), signal, systemNetwork), { address: "1.1.1.1" });
    assert.deepEqual(secure.resolutions, [{ method: "OPTIONS", path: "*", host: new URL(secure.url).host, version: "1", target: "mcp.example.invalid:443", auth: `Basic ${Buffer.from("proxy-user:not-a-secret").toString("base64")}` }]);
    assert.equal(plain.resolutions[0].target, "feed.example.invalid:80");
    addresses = ["1.1.1.1", "127.0.0.1"];
    assert.match((await mcpServerAt(new URL("https://mcp.example.invalid"), signal, systemNetwork)).refused, /private address/);
    assert.equal(secure.tunnels.length + plain.tunnels.length, 0, "resolution and private refusal never dial the destination");
    const before = secure.resolutions.length;
    for (local of ["1.0.0.1", "127.0.0.1"]) {
      const answer = await mcpServerAt(new URL("https://mcp.example.invalid"), signal, systemNetwork);
      assert.equal("address" in answer, local === "1.0.0.1");
    }
    assert.equal(secure.resolutions.length, before, "resolved private addresses are refused, never retried through another DNS view");
    local = "unresolved";
    restore(); restore = setGlobalProxyFromEnv({ HTTPS_PROXY: secure.url, NO_PROXY: "mcp.example.invalid" });
    assert.equal((await mcpServerAt(new URL("https://mcp.example.invalid"), signal, systemNetwork)).unresolved, true);
    assert.equal(secure.resolutions.length, before, "NO_PROXY forbids resolver fallback too");
  } finally { restore(); }
});

test("buffered OAuth and streamed MCP requests use the installed proxy with the checked IP and original TLS identity, without redirects or direct fallback", async t => {
  const directory = await scratch(t), key = join(directory, "key.pem"), cert = join(directory, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=mcp.example.invalid", "-addext", "subjectAltName=DNS:mcp.example.invalid"], { stdio: "ignore" });
  const roots = tls.getCACertificates();
  tls.setDefaultCACertificates([...roots, readFileSync(cert, "utf8")]);
  t.after(() => tls.setDefaultCACertificates(roots));
  const heard = [];
  const endpoint = createHttpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    heard.push({ host: req.headers.host, sni: req.socket.servername, proxyHost: req.headers["x-agentrun-target-host"], proxyAuth: req.headers["proxy-authorization"] });
    if (req.url === "/redirect") return res.writeHead(302, { location: "https://different.invalid/secret" }).end();
    res.end("checked endpoint");
  });
  const port = await listen(t, endpoint), target = `https://mcp.example.invalid:${port}`;
  const through = await proxy(t, { forward: port, resolve: (_req, res) => {
    const body = JSON.stringify({ version: 1, addresses: ["1.1.1.1"] });
    res.writeHead(200, { "X-AgentRun-Resolve": "1", "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }).end(body);
  } });
  t.mock.method(dns, "lookup", async () => { throw Object.assign(new Error("test DNS unavailable"), { code: "EAI_AGAIN" }); });
  let restore = setGlobalProxyFromEnv({ HTTPS_PROXY: through.url });
  try {
    const checked = await mcpServerAt(new URL(target), new AbortController().signal, systemNetwork);
    assert.deepEqual(checked, { address: "1.1.1.1" });
    for (const method of ["fetch", "dial"]) {
      const res = await systemNetwork[method](`${target}/body`, {}, checked.address);
      assert.equal(await res.text(), "checked endpoint");
      assert.equal(through.tunnels.length, method === "fetch" ? 1 : 3, "the request uses the configured proxy");
      const redirect = await systemNetwork[method](`${target}/redirect`, {}, checked.address);
      assert.equal(redirect.status, 302);
      await redirect.text();
    }
    assert.equal(through.tunnels.length, 4, "both transports go through CONNECT rather than directly to the pinned endpoint");
    assert.ok(through.tunnels.every(entry => entry.target === `1.1.1.1:${port}` && entry.host === "mcp.example.invalid"));
    assert.ok(through.tunnels.every(entry => entry.auth === `Basic ${Buffer.from("proxy-user:not-a-secret").toString("base64")}`));
    assert.ok(heard.every(entry => entry.host === `mcp.example.invalid:${port}` && entry.sni === "mcp.example.invalid" && entry.proxyHost === undefined && entry.proxyAuth === undefined));
    await assert.rejects(systemNetwork.fetch(`https://wrong.example.invalid:${port}/body`, {}, "127.0.0.1"), error => error.cause?.code === "ERR_TLS_CERT_ALTNAME_INVALID");
    assert.equal(heard.length, 4, "a wrong TLS name sends no HTTP request");
    const denied = await mcpServerAt(new URL(target), new AbortController().signal, { ...systemNetwork, lookup: async () => ["127.0.0.1"] });
    assert.ok("refused" in denied, "proxy support does not bypass the private-target check");
    assert.equal(through.tunnels.length, 5);
    restore();
    restore = setGlobalProxyFromEnv({ HTTPS_PROXY: through.url, NO_PROXY: "mcp.example.invalid" });
    assert.equal(await (await systemNetwork.fetch(`${target}/body`, {}, "127.0.0.1")).text(), "checked endpoint");
    assert.equal(through.tunnels.length, 5, "NO_PROXY still uses the checked IP directly");
    restore();
    const deniedProxy = await proxy(t, { refuse: true });
    restore = setGlobalProxyFromEnv({ HTTPS_PROXY: deniedProxy.url });
    const before = heard.length;
    await assert.rejects(systemNetwork.fetch(`${target}/body`, {}, "127.0.0.1"));
    assert.equal(deniedProxy.tunnels.length, 1);
    assert.equal(heard.length, before, "a proxy refusal never falls back to direct access");
  } finally { restore(); }
});

for (const phase of ["CONNECT", "TLS"]) test(`aborting an MCP request closes a proxy tunnel while ${phase} is pending`, async t => {
  const endpoint = createTcpServer(socket => socket.resume());
  const port = await listen(t, endpoint);
  const through = await proxy(t, { forward: port, hold: phase === "CONNECT" });
  const restore = setGlobalProxyFromEnv({ HTTPS_PROXY: through.url });
  try {
    const reached = once(phase === "CONNECT" ? through.server : endpoint, phase === "CONNECT" ? "connect" : "connection");
    const controller = new AbortController();
    const pending = systemNetwork.dial(`https://mcp.example.invalid:${port}/stream`, { signal: controller.signal }, "127.0.0.1");
    const rejected = assert.rejects(pending);
    const observed = await reached;
    const socket = phase === "CONNECT" ? observed[1] : observed[0];
    const ended = once(socket, "end");
    controller.abort(new Error("test stopped the request"));
    await rejected;
    await ended;
    socket.destroy();
    assert.equal(through.tunnels.length, 1);
  } finally { restore(); }
});
