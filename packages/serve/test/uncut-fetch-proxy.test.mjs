// A local model's requests leave through serve's own uncut dispatcher (uncut-fetch.ts), not the global one the
// environment's proxy is installed on (env-proxy.ts). It takes the proxy the same way: this machine's loopback and
// no_proxy's hosts go direct, so a local model on loopback is never sent to the outbound proxy; any other host goes
// through it. No network beyond loopback: the proxy and the model are servers of this test.
import assert from "node:assert/strict";
import { createServer } from "node:http";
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

test("with HTTP_PROXY set and no loopback in NO_PROXY, a model on loopback is reached direct; a remote host goes through the proxy", async (t) => {
  const proxy = await server(t, "proxy");
  const model = await server(t, "model");
  const env = { HTTP_PROXY: proxy.url, NO_PROXY: "internal.example" };
  const send = uncutFetch(true, env);
  assert.equal(await (await send(`${model.url}/api/tags`)).text(), "model");
  assert.deepEqual(model.asked, ["/api/tags"]);
  assert.deepEqual(proxy.asked, [], "loopback never goes to the outbound proxy");
  assert.equal(await (await send("http://ollama.remote.example/api/tags")).text(), "proxy");
  assert.deepEqual(proxy.asked, ["http://ollama.remote.example/api/tags"], "a remote model goes through it");
});

test("NO_PROXY '*' sends every host direct; no proxy set, the same", async (t) => {
  const model = await server(t, "model");
  for (const env of [{ HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "*" }, {}]) {
    assert.equal(await (await uncutFetch(true, env)(`${model.url}/api/tags`)).text(), "model", JSON.stringify(env));
  }
});
