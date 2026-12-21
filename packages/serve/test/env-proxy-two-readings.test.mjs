// Node reads the proxy variables two ways under --use-env-proxy, and each of this process's clients reads them as its
// Node counterpart does (env-proxy.ts): http(s).request on Node's http agent as Node's http(s).request reads them
// (envProxyOf: an empty lowercase value passed over, a "*" anywhere in no_proxy sending every host direct, "*.a.test" the
// subdomains only, no_proxy split on commas alone, an https target with only http_proxy set direct); fetch, WebSocket and
// a local model's route as Node's fetch reads them (fetchProxyOf: an empty lowercase value kept, "*" every host only as
// the whole list, "*.a.test" the apex too, no_proxy split on whitespace too, an https target with only http_proxy set
// through it). Each row runs a real `node` with NODE_USE_ENV_PROXY=1 against this package's install, every request
// through one of two recording proxies (the lowercase variables name one, the uppercase the other) or straight to a
// `.test` host that never answers. gRPC's variables and the proxy the computer clients read stay as they were.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import test from "node:test";

const INSTALL = new URL("../dist/env-proxy.js", import.meta.url).href;
const UNCUT = new URL("../dist/uncut-fetch.js", import.meta.url).href;

/** A child running `script` as a module from this package, with `env` and none of this process's proxy variables: what it
 *  printed last, and its exit code. Killed after a minute. */
function inChild(script, env) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(https?_proxy|no_proxy|grpc_proxy|no_grpc_proxy|NODE_USE_ENV_PROXY|NODE_OPTIONS|AGENTRUN_PUBLIC_URL|RENDER_EXTERNAL_URL)$/i.test(name)));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { cwd: new URL("..", import.meta.url), env: { ...base, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    const deadline = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(deadline);
      resolve({ code, last: out.trim().split("\n").at(-1) ?? "", err });
    });
  });
}

/** A proxy on loopback that logs each request it is sent, tagged (a CONNECT's target, or a request's method and absolute
 *  URL), and refuses it. A request with a relative path is none sent to a proxy (a client of another test's server whose
 *  port this one took): not logged. */
async function recordingProxy(t, tag, seen) {
  const proxy = createServer((req, res) => {
    if (!req.url.startsWith("/")) seen.push(`${tag} ${req.method} ${req.url}`);
    res.writeHead(502).end();
  });
  proxy.on("connect", (req, socket) => {
    seen.push(`${tag} CONNECT ${req.url}`);
    socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => (proxy.closeAllConnections(), new Promise((resolve) => proxy.close(resolve))));
  return `http://127.0.0.1:${proxy.address().port}`;
}

/** Each input, from the lowercase variables' proxy `L` and the uppercase ones' `U`. */
const INPUTS = (L, U) => ({
  "NO_PROXY=c.test,*": { HTTP_PROXY: U, HTTPS_PROXY: U, NO_PROXY: "c.test,*" },
  'NO_PROXY=" *"': { HTTP_PROXY: U, HTTPS_PROXY: U, NO_PROXY: " *" },
  'NO_PROXY="c.test, *"': { HTTP_PROXY: U, HTTPS_PROXY: U, NO_PROXY: "c.test, *" },
  'no_proxy="" over NO_PROXY=a.test': { HTTP_PROXY: U, HTTPS_PROXY: U, no_proxy: "", NO_PROXY: "a.test" },
  'https_proxy="" over HTTPS_PROXY': { https_proxy: "", HTTPS_PROXY: U },
  'https_proxy="" over HTTPS_PROXY, with http_proxy': { https_proxy: "", HTTPS_PROXY: U, http_proxy: L },
  'http_proxy="" over HTTP_PROXY': { http_proxy: "", HTTP_PROXY: U, HTTPS_PROXY: U },
  "NO_PROXY=*.a.test": { HTTP_PROXY: U, HTTPS_PROXY: U, NO_PROXY: "*.a.test" },
  'NO_PROXY="a.test c.test"': { HTTP_PROXY: U, HTTPS_PROXY: U, NO_PROXY: "a.test c.test" },
  "HTTP_PROXY only": { HTTP_PROXY: U },
  "both cases of each": { https_proxy: L, HTTPS_PROXY: U, http_proxy: L, HTTP_PROXY: U, no_proxy: "c.test", NO_PROXY: "a.test" },
  "NO_PROXY=*": { HTTP_PROXY: U, HTTPS_PROXY: U, NO_PROXY: "*" },
  "no proxy": {},
});
const TARGETS = ["http://a.test/", "https://a.test/", "http://sub.a.test/", "https://sub.a.test/", "http://c.test/", "https://c.test/", "https://other.test/"];

const FETCHES = `for (const target of ${JSON.stringify(TARGETS)}) await fetch(target, { signal: AbortSignal.timeout(5000) }).catch(() => undefined);`;
const REQUESTS = `const http = await import("node:http"), https = await import("node:https");
for (const target of ${JSON.stringify(TARGETS)}) await new Promise((done) => {
  const asked = (target.startsWith("https:") ? https : http).get(target, { timeout: 5000 }, (res) => (res.resume(), res.on("end", done)));
  asked.on("error", done).on("timeout", () => (asked.destroy(), done()));
});`;
const INSTALLED = `(await import(${JSON.stringify(INSTALL)})).installEnvProxy();`;
const UNCUT_FETCHES = `const send = (await import(${JSON.stringify(UNCUT)})).uncutFetch(true);
for (const target of ${JSON.stringify(TARGETS)}) await send(target, { signal: AbortSignal.timeout(5000) }).catch(() => undefined);`;

test("each client routes every input as its Node counterpart does: fetch and a local model's route as Node's fetch, http(s).request as Node's http(s).request", { timeout: 600_000 }, async (t) => {
  const seen = [];
  const L = await recordingProxy(t, "lower", seen);
  const U = await recordingProxy(t, "upper", seen);
  const routesOf = async (script, env) => {
    seen.length = 0;
    const ran = await inChild(`${script}\nconsole.log("done");`, env);
    assert.equal(ran.code, 0, ran.err);
    return [...seen].sort();
  };
  const differ = [];
  const nodeOf = {};
  for (const [name, env] of Object.entries(INPUTS(L, U))) {
    const node = { fetch: await routesOf(FETCHES, { ...env, NODE_USE_ENV_PROXY: "1" }), request: await routesOf(REQUESTS, { ...env, NODE_USE_ENV_PROXY: "1" }) };
    nodeOf[name] = node;
    const ours = {
      "fetch (installEnvProxy)": [await routesOf(`${INSTALLED}\n${FETCHES}`, env), node.fetch],
      "a local model's route (uncutFetch)": [await routesOf(UNCUT_FETCHES, env), node.fetch],
      "http(s).request (installEnvProxy)": [await routesOf(`${INSTALLED}\n${REQUESTS}`, env), node.request],
    };
    for (const [client, [got, want]] of Object.entries(ours)) if (JSON.stringify(got) !== JSON.stringify(want)) differ.push({ input: name, client, ours: got, node: want });
  }
  assert.deepEqual(differ, []);
  // Node's own two readings, as measured: the rows above compare against each, not one rule.
  const connects = (tag, hosts) => hosts.map((host) => `${tag} CONNECT ${host}`).sort();
  assert.deepEqual(nodeOf["NO_PROXY=c.test,*"].request, [], "http(s).request: a * anywhere, every host direct");
  assert.deepEqual(nodeOf["NO_PROXY=c.test,*"].fetch, connects("upper", ["a.test:80", "a.test:443", "sub.a.test:80", "sub.a.test:443", "other.test:443"]), "fetch: a * inside the list matches no host");
  assert.deepEqual(nodeOf['https_proxy="" over HTTPS_PROXY'].fetch, [], "fetch: the empty lowercase value names no proxy");
  assert.deepEqual(nodeOf['https_proxy="" over HTTPS_PROXY'].request, connects("upper", ["a.test:443", "sub.a.test:443", "c.test:443", "other.test:443"]), "http(s).request: passed over, the uppercase one is used");
  assert.ok(nodeOf["both cases of each"].fetch.every((route) => route.startsWith("lower ")) && nodeOf["both cases of each"].fetch.length > 0, "lowercase first");
});

// What installEnvProxy left for gRPC and for the computer clients (Node's https agent's proxy, which
// @parcha/agentrun-computer reads) for each input before fetch took its own reading, written out.
const KEPT = {
  "NO_PROXY=c.test,*": {
    "grpc_proxy": null,
    "no_grpc_proxy": ",",
    "http": null,
    "https": null
  },
  "NO_PROXY=\" *\"": {
    "grpc_proxy": null,
    "no_grpc_proxy": ",",
    "http": null,
    "https": null
  },
  "NO_PROXY=\"c.test, *\"": {
    "grpc_proxy": null,
    "no_grpc_proxy": ",",
    "http": null,
    "https": null
  },
  "no_proxy=\"\" NO_PROXY=a.test": {
    "grpc_proxy": "http://127.0.0.1:9",
    "no_grpc_proxy": "a.test,localhost,127.0.0.1,::1,[::1]",
    "http": null,
    "https": {
      "HTTPS_PROXY": "http://127.0.0.1:9",
      "HTTP_PROXY": "http://127.0.0.1:9",
      "NO_PROXY": "a.test,localhost,127.0.0.1,::1,[::1]"
    }
  },
  "https_proxy=\"\" HTTPS_PROXY=P": {
    "grpc_proxy": "http://127.0.0.1:9",
    "no_grpc_proxy": "localhost,127.0.0.1,::1,[::1]",
    "http": null,
    "https": {
      "HTTPS_PROXY": "http://127.0.0.1:9",
      "NO_PROXY": "localhost,127.0.0.1,::1,[::1]"
    }
  },
  "NO_PROXY=*.a.test": {
    "grpc_proxy": "http://127.0.0.1:9",
    "no_grpc_proxy": ".a.test,localhost,127.0.0.1,::1,[::1]",
    "http": null,
    "https": {
      "HTTPS_PROXY": "http://127.0.0.1:9",
      "HTTP_PROXY": "http://127.0.0.1:9",
      "NO_PROXY": "*.a.test,localhost,127.0.0.1,::1,[::1]"
    }
  },
  "NO_PROXY=\"a.test c.test\"": {
    "grpc_proxy": "http://127.0.0.1:9",
    "no_grpc_proxy": "a.test c.test,localhost,127.0.0.1,::1,[::1]",
    "http": null,
    "https": {
      "HTTPS_PROXY": "http://127.0.0.1:9",
      "HTTP_PROXY": "http://127.0.0.1:9",
      "NO_PROXY": "a.test c.test,localhost,127.0.0.1,::1,[::1]"
    }
  },
  "HTTP_PROXY only": {
    "grpc_proxy": "http://127.0.0.1:9",
    "no_grpc_proxy": "localhost,127.0.0.1,::1,[::1]",
    "http": null,
    "https": null
  },
  "both cases": {
    "grpc_proxy": "http://127.0.0.1:8",
    "no_grpc_proxy": "c.test,localhost,127.0.0.1,::1,[::1]",
    "http": null,
    "https": {
      "HTTPS_PROXY": "http://127.0.0.1:8",
      "HTTP_PROXY": "http://127.0.0.1:8",
      "NO_PROXY": "c.test,localhost,127.0.0.1,::1,[::1]"
    }
  },
  "NO_PROXY=*": {
    "grpc_proxy": null,
    "no_grpc_proxy": ",",
    "http": null,
    "https": null
  },
  "no proxy": {
    "grpc_proxy": null,
    "no_grpc_proxy": null,
    "http": null,
    "https": null
  }
};

test("gRPC's variables and the proxy the computer clients read are what they were, for every input", async () => {
  const P = "http://127.0.0.1:9";
  const L = "http://127.0.0.1:8";
  const inputs = {
    "NO_PROXY=c.test,*": { HTTP_PROXY: P, HTTPS_PROXY: P, NO_PROXY: "c.test,*" },
    'NO_PROXY=" *"': { HTTP_PROXY: P, HTTPS_PROXY: P, NO_PROXY: " *" },
    'NO_PROXY="c.test, *"': { HTTP_PROXY: P, HTTPS_PROXY: P, NO_PROXY: "c.test, *" },
    'no_proxy="" NO_PROXY=a.test': { HTTP_PROXY: P, HTTPS_PROXY: P, no_proxy: "", NO_PROXY: "a.test" },
    'https_proxy="" HTTPS_PROXY=P': { https_proxy: "", HTTPS_PROXY: P },
    "NO_PROXY=*.a.test": { HTTP_PROXY: P, HTTPS_PROXY: P, NO_PROXY: "*.a.test" },
    'NO_PROXY="a.test c.test"': { HTTP_PROXY: P, HTTPS_PROXY: P, NO_PROXY: "a.test c.test" },
    "HTTP_PROXY only": { HTTP_PROXY: P },
    "both cases": { https_proxy: L, HTTPS_PROXY: P, http_proxy: L, HTTP_PROXY: P, no_proxy: "c.test", NO_PROXY: "a.test" },
    "NO_PROXY=*": { HTTP_PROXY: P, HTTPS_PROXY: P, NO_PROXY: "*" },
    "no proxy": {},
  };
  const script = `${INSTALLED}
const http = await import("node:http"), https = await import("node:https");
console.log(JSON.stringify({ grpc_proxy: process.env.grpc_proxy ?? null, no_grpc_proxy: process.env.no_grpc_proxy ?? null, http: http.globalAgent.options?.proxyEnv ?? null, https: https.globalAgent.options?.proxyEnv ?? null }));`;
  const got = {};
  for (const [name, env] of Object.entries(inputs)) {
    const ran = await inChild(script, env);
    assert.equal(ran.code, 0, `${name}: ${ran.err}`);
    got[name] = JSON.parse(ran.last);
  }
  assert.deepEqual(got, KEPT);
});

test("fetchProxyOf reads the variables as Node's fetch does; envProxyOf as Node's http(s).request does", async () => {
  const { envProxyOf, fetchProxyOf } = await import(INSTALL);
  const P = "http://127.0.0.1:9";
  const own = ["localhost", "127.0.0.1", "::1", "[::1]"];
  assert.deepEqual(fetchProxyOf({ https_proxy: "", HTTPS_PROXY: P }), undefined, "an empty lowercase proxy names none");
  assert.deepEqual(envProxyOf({ https_proxy: "", HTTPS_PROXY: P }), { https: P, direct: own });
  assert.deepEqual(fetchProxyOf({ HTTP_PROXY: P, no_proxy: "", NO_PROXY: "a.test" }), { plain: P, direct: own }, "an empty lowercase no_proxy names no host");
  assert.deepEqual(envProxyOf({ HTTP_PROXY: P, no_proxy: "", NO_PROXY: "a.test" }), { plain: P, direct: ["a.test", ...own] });
  assert.deepEqual(fetchProxyOf({ HTTP_PROXY: P, NO_PROXY: "c.test,*" }), { plain: P, direct: ["c.test,*", ...own] }, "a * inside the list kept for directByNode, which matches no host with it");
  assert.equal(envProxyOf({ HTTP_PROXY: P, NO_PROXY: "c.test,*" }), undefined);
  assert.equal(fetchProxyOf({ HTTP_PROXY: P, NO_PROXY: "*" }), undefined, "* as the whole list: every host direct");
  assert.deepEqual(fetchProxyOf({ HTTP_PROXY: P, NO_PROXY: " *" }), { plain: P, direct: [" *", ...own] });
  assert.deepEqual(fetchProxyOf({ HTTP_PROXY: P, AGENTRUN_PUBLIC_URL: "https://serve.example/x" }), { plain: P, direct: [...own, "serve.example"] }, "the server's own address direct");
  assert.equal(fetchProxyOf({}), undefined);
});
