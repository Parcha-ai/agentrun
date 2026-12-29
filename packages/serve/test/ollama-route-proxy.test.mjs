// The runner's route to an Ollama model sends its requests with serve's uncut fetch (uncut-fetch.ts), proxied as Node's
// fetch reads the environment's proxy (env-proxy.ts fetchProxyOf): a remote Ollama goes through the proxy, tunnelled,
// and one on this machine's loopback goes direct. Neither connection takes undici's 5-minute bound on headers or on the
// gap between body pieces, so a local model that is slow to load or to think is never cut by the transport. The
// 400-second waits here run on a mocked clock, so the file takes about a second. No network beyond loopback: the
// proxy answers each CONNECT itself and opens it to a model server of this test, so no other name is resolved or dialled.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import net from "node:net";
import { mock, test } from "node:test";
import { fetch } from "undici";

const { messagesFetch } = await import("../dist/runner/model-route.js");
const { OLLAMA_PROVIDER } = await import("../dist/ollama-provider.js");
const { dispatcherOf, fetchProxyOf } = await import("../dist/env-proxy.js");

/** Longer than undici's default 300 s on headers and on a body gap. */
const STALL_MS = 400_000;

/** Mock setTimeout for this test, put back after it. undici keeps its 300 s timeouts on its own clock (lib/util/timers.js),
 *  which one setTimeout advances: it calls refresh() on that timer to re-arm it, else (as for mocked timers) makes a new
 *  one. node:test's mocked timers have a refresh() that does not re-arm a timer that has fired, so undici's clock would
 *  stop after its first tick. With refresh hidden, undici takes the new-timer route. The control row below shows the
 *  clock reaches undici's timeouts. */
function mockedClock(t) {
  const real = globalThis.setTimeout;
  mock.timers.enable({ apis: ["setTimeout"] });
  const mocked = globalThis.setTimeout;
  globalThis.setTimeout = (...args) => Object.assign(mocked(...args), { refresh: undefined });
  t.after(() => {
    mock.timers.reset();
    globalThis.setTimeout = real;
  });
}

/** Moves the mocked clock `ms` forward a half second at a time, letting I/O run between steps. */
async function elapse(ms) {
  for (let left = ms; left > 0; left -= 500) {
    mock.timers.tick(500);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Every proxy variable fetchProxyOf reads, unset for this test, then `HTTP_PROXY` set; each one put back after it. */
function proxyEnv(t, url) {
  const names = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"];
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) value === undefined ? delete process.env[name] : (process.env[name] = value);
  });
  for (const name of names) delete process.env[name];
  process.env.HTTP_PROXY = url;
}

/** A model on loopback that holds each request until `stalled` answers it, and a proxy on loopback that opens each CONNECT
 *  to that model, logging the target. */
async function modelBehindProxy(t) {
  const held = [];
  const model = createServer((_req, res) => held.push(res));
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  const asked = [];
  const proxy = createServer((_req, res) => res.writeHead(502).end());
  proxy.on("connect", (req, socket, head) => {
    asked.push(`CONNECT ${req.url}`);
    socket.on("error", () => {});
    const upstream = net.connect(model.address().port, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    proxy.closeAllConnections();
    model.closeAllConnections();
    return Promise.all([new Promise((resolve) => proxy.close(resolve)), new Promise((resolve) => model.close(resolve))]);
  });
  return { held, asked, model: `http://127.0.0.1:${model.address().port}`, proxy: `http://127.0.0.1:${proxy.address().port}` };
}

/** One chat request sent with `send` to `url`. The model's headers come STALL_MS late, then its first line, then a gap of
 *  STALL_MS before its second. Returns the answer's text, or the failure's code. */
async function stalled(send, url, held) {
  const before = held.length;
  const outcome = send(url, { method: "POST", body: "{}" })
    .then((res) => res.text())
    .catch((error) => `failed: ${error.cause?.code ?? error.code ?? error.message}`);
  await elapse(STALL_MS);
  const res = held[before];
  res?.writeHead(200, { "content-type": "application/x-ndjson" }).write('{"done":false}\n');
  await elapse(STALL_MS);
  res?.end('{"done":true}\n');
  return outcome;
}

const WHOLE = '{"done":false}\n{"done":true}\n';

// The control: without the uncut options, the same proxied dispatcher is cut at 300 s, so the clock does reach undici's
// timeouts and the route's row below passes because the route waits, not because time stood still.
test("control: a proxied dispatcher with undici's default timeouts is cut while the model is silent", async (t) => {
  mockedClock(t);
  const { held, asked, proxy } = await modelBehindProxy(t);
  const dispatcher = dispatcherOf(fetchProxyOf({ HTTP_PROXY: proxy }));
  t.after(() => dispatcher.destroy());
  const outcome = await stalled((url, init) => fetch(url, { ...init, dispatcher }), "http://ollama.remote.example/api/chat", held);
  assert.equal(outcome, "failed: UND_ERR_HEADERS_TIMEOUT");
  assert.deepEqual(asked, ["CONNECT ollama.remote.example:80"]);
});

test("the Ollama model route behind HTTP_PROXY: a remote model goes through the proxy and a loopback one direct, and each answers whole after its headers and a body gap each past 300 s", async (t) => {
  mockedClock(t);
  const { held, asked, model, proxy } = await modelBehindProxy(t);
  proxyEnv(t, proxy);
  // The fetch the route hands pi-ai for an Ollama model, which pi-ai sends the model's requests with.
  let network;
  const models = {
    streamSimple: (_target, _context, options) => {
      network = options.fetch;
      return (async function* () {})();
    },
  };
  const route = messagesFetch(models, { provider: OLLAMA_PROVIDER, id: "synth-tools:2b", api: "ollama", baseUrl: "http://ollama.remote.example" });
  await (await route("http://route/v1/messages", { body: JSON.stringify({ model: "synth-tools:2b", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }) })).text();
  assert.equal(typeof network, "function", "the route hands pi-ai its own fetch for an Ollama model");

  const remote = await stalled(network, "http://ollama.remote.example/api/chat", held);
  assert.deepEqual(asked, ["CONNECT ollama.remote.example:80"], "a remote Ollama goes through the proxy, tunnelled");
  assert.equal(remote, WHOLE, "the proxied answer is never cut");

  const local = await stalled(network, `${model}/api/chat`, held);
  assert.deepEqual(asked, ["CONNECT ollama.remote.example:80"], "a loopback Ollama goes direct");
  assert.equal(local, WHOLE, "the direct answer is never cut");
});
