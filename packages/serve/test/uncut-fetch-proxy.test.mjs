// A local model's requests leave through serve's own uncut dispatcher (uncut-fetch.ts), not the global one the
// environment's proxy is installed on (env-proxy.ts). It reads the proxy as Node's fetch does (fetchProxyOf): this
// machine's loopback and no_proxy's hosts go direct, so a local model on loopback is never sent to the outbound proxy; any
// other host goes through it, tunnelled with CONNECT as Node's fetch tunnels it. No network beyond loopback: the proxy
// and the model are servers of this test.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import net from "node:net";
import { test } from "node:test";

const { uncutFetch } = await import("../dist/uncut-fetch.js");

/** A server on loopback that answers `name` and counts what it was asked: the path, or the whole URL a proxy is asked. */
async function server(t, name) {
  const asked = [];
  const s = createServer((req, res) => {
    asked.push(req.url);
    res.end(name);
  });
  await new Promise((resolve) => s.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => s.close(resolve)));
  return { url: `http://127.0.0.1:${s.address().port}`, asked };
}

/** A proxy on loopback that opens each CONNECT it is asked for to `to` (a server on loopback), logging the target. */
async function tunnel(t, to) {
  const asked = [];
  const proxy = createServer((req, res) => res.writeHead(502).end());
  proxy.on("connect", (req, socket, head) => {
    asked.push(`CONNECT ${req.url}`);
    socket.on("error", () => {});
    const upstream = net.connect(Number(new URL(to).port), "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => (proxy.closeAllConnections(), new Promise((resolve) => proxy.close(resolve))));
  return { url: `http://127.0.0.1:${proxy.address().port}`, asked };
}

test("with HTTP_PROXY set and no loopback in NO_PROXY, a model on loopback is reached direct; a remote host goes through the proxy, tunnelled", async (t) => {
  const remote = await server(t, "remote");
  const proxy = await tunnel(t, remote.url);
  const model = await server(t, "model");
  const env = { HTTP_PROXY: proxy.url, NO_PROXY: "internal.example" };
  const send = uncutFetch(true, env);
  assert.equal(await (await send(`${model.url}/api/tags`)).text(), "model");
  assert.deepEqual(model.asked, ["/api/tags"]);
  assert.deepEqual(proxy.asked, [], "loopback never goes to the outbound proxy");
  assert.equal(await (await send("http://ollama.remote.example/api/tags")).text(), "remote");
  assert.deepEqual(proxy.asked, ["CONNECT ollama.remote.example:80"], "a remote model goes through it, in a tunnel as Node's fetch sends it");
  assert.deepEqual(remote.asked, ["/api/tags"]);
});

test("each pool of a dispatcher, with no proxy, direct beside one and through it, takes the options it is given: a short headers timeout ends a slow answer each way", async (t) => {
  const { dispatcherOf } = await import("../dist/env-proxy.js");
  const { fetch } = await import("undici");
  const slow = createServer((_req, res) => void setTimeout(() => res.end("late"), 1500));
  await new Promise((resolve) => slow.listen(0, "127.0.0.1", resolve));
  t.after(() => (slow.closeAllConnections(), new Promise((resolve) => slow.close(resolve))));
  const slowUrl = `http://127.0.0.1:${slow.address().port}`;
  const proxy = await tunnel(t, slowUrl);
  const routed = { plain: proxy.url, direct: ["127.0.0.1"] };
  for (const [name, proxy, target] of [["no proxy", undefined, `${slowUrl}/`], ["direct", routed, `${slowUrl}/`], ["through the proxy", routed, "http://slow.example/"]]) {
    const short = dispatcherOf(proxy, { headersTimeout: 200 });
    const failed = await fetch(target, { dispatcher: short }).then(() => "answered", (error) => error.cause?.code ?? String(error));
    assert.equal(failed, "UND_ERR_HEADERS_TIMEOUT", name);
    await short.close();
    const patient = dispatcherOf(proxy, {});
    assert.equal(await (await fetch(target, { dispatcher: patient })).text(), "late", name);
    await patient.close();
  }
  assert.deepEqual(proxy.asked, ["CONNECT slow.example:80", "CONNECT slow.example:80"]);
});

test("NO_PROXY '*' sends every host direct; no proxy set, the same", async (t) => {
  const model = await server(t, "model");
  for (const env of [{ HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "*" }, {}]) {
    assert.equal(await (await uncutFetch(true, env)(`${model.url}/api/tags`)).text(), "model", JSON.stringify(env));
  }
});
