// installEnvProxy (env-proxy.ts) installs this package's undici as the process's global dispatcher, proxy or none, so
// fetch with no dispatcher of its own (Node's global fetch under a model's client, undici's fetch under a webhook) reads
// its answers through it. Each case runs in a process of its own (the install is the process's), against a raw server on
// loopback, and the process must answer and exit by itself.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import net from "node:net";
import test from "node:test";
import { gzipSync } from "node:zlib";

const INSTALL = new URL("../dist/env-proxy.js", import.meta.url).href;
const RUN_INSTALL = new URL("../dist/runner/run-dispatcher.js", import.meta.url).href;
const RUN_CHILD = new URL("../dist/runner/run-child.js", import.meta.url);

/** A child running `script` as a module from this package, with `env` and none of this process's proxy variables: its
 *  exit code and what it printed last. Killed after a minute, so a child that never ends fails the test. */
function inChild(script, env = {}) {
	const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(https?_proxy|no_proxy|grpc_proxy|no_grpc_proxy|NODE_USE_ENV_PROXY|NODE_OPTIONS)$/i.test(name)));
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ["--input-type=module", "-e", script], { cwd: new URL("..", import.meta.url), env: { ...base, ...env }, stdio: ["ignore", "pipe", "pipe"] });
		let out = "";
		let err = "";
		child.stdout.on("data", (chunk) => (out += chunk));
		child.stderr.on("data", (chunk) => (err += chunk));
		const deadline = setTimeout(() => child.kill("SIGKILL"), 60_000);
		child.on("error", reject);
		child.on("close", (code, signal) => {
			clearTimeout(deadline);
			resolve({ code, signal, last: out.trim().split("\n").at(-1) ?? "", err });
		});
	});
}

/** A raw server on loopback that answers every request with `head` and `body`. */
async function rawServer(t, head, body) {
	const server = net.createServer((socket) => {
		socket.on("error", () => {});
		let got = "";
		socket.on("data", (chunk) => {
			got += chunk;
			if (!got.includes("\r\n\r\n")) return;
			socket.removeAllListeners("data");
			socket.write(`HTTP/1.1 200 OK\r\n${head}connection: close\r\n\r\n`);
			socket.write(body, () => socket.end());
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise((resolve) => server.close(resolve)));
	return `http://127.0.0.1:${server.address().port}`;
}

// Each environment the install sees: no proxy, a proxy (loopback still direct), and a proxy with every host direct.
const ENVS = { "no proxy": {}, "a proxy": { HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9" }, "every host direct": { HTTPS_PROXY: "http://127.0.0.1:9", NO_PROXY: "*" } };

test("the install puts this package's undici on the global dispatcher: proxy, none, or every host direct", async () => {
	const script = `
import { installEnvProxy } from ${JSON.stringify(INSTALL)};
installEnvProxy();
const undici = await import("undici");
const installed = undici.getGlobalDispatcher();
const legacy = globalThis[Symbol.for("undici.globalDispatcher.1")];
console.log(JSON.stringify({ kind: installed.constructor.name, ours: installed instanceof undici.Dispatcher, legacyOurs: legacy instanceof undici.Dispatcher }));
`;
	const kinds = {};
	for (const [name, env] of Object.entries(ENVS)) {
		const ran = await inChild(script, env);
		assert.equal(ran.code, 0, ran.err);
		kinds[name] = JSON.parse(ran.last);
	}
	assert.deepEqual(kinds, {
		"no proxy": { kind: "Agent", ours: true, legacyOurs: true },
		"a proxy": { kind: "NodeEnvProxyAgent", ours: true, legacyOurs: true },
		"every host direct": { kind: "Agent", ours: true, legacyOurs: true },
	});
});

test("through a proxy, the installed dispatcher sends what Node's own install sends: http and https targets each tunnelled", async (t) => {
	const seen = [];
	const proxy = createHttpServer((req, res) => {
		seen.push(`${req.method} ${req.url}`);
		res.writeHead(502).end();
	});
	proxy.on("connect", (req, socket) => {
		seen.push(`CONNECT ${req.url}`);
		socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
	});
	await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		proxy.closeAllConnections();
		return new Promise((resolve) => proxy.close(resolve));
	});
	const url = `http://127.0.0.1:${proxy.address().port}`;
	// Each target once, the answer ignored (the proxy refuses every one), then the dispatcher's kind.
	const calls = `
for (const target of ["http://plain.test/a", "https://secure.test/b"]) await fetch(target).catch(() => undefined);
const undici = await import("undici");
console.log(JSON.stringify(undici.getGlobalDispatcher() instanceof undici.Dispatcher));
`;
	const routes = {};
	for (const [name, env] of Object.entries({ "HTTP_PROXY alone": { HTTP_PROXY: url }, "HTTPS_PROXY alone": { HTTPS_PROXY: url }, both: { HTTP_PROXY: url, HTTPS_PROXY: url } })) {
		for (const [who, install] of Object.entries({ node: `(await import("node:http")).setGlobalProxyFromEnv(${JSON.stringify({ ...env, NO_PROXY: "localhost,127.0.0.1,::1,[::1]" })});`, ours: `(await import(${JSON.stringify(INSTALL)})).installEnvProxy();` })) {
			seen.length = 0;
			const ran = await inChild(install + calls, env);
			assert.equal(ran.code, 0, `${name}, ${who}: ${ran.err}`);
			assert.equal(JSON.parse(ran.last), who === "ours", `${name}, ${who}: the dispatcher's undici`);
			(routes[name] ??= {})[who] = [...seen];
		}
	}
	for (const [name, { node, ours }] of Object.entries(routes)) assert.deepEqual(ours, node, name);
	assert.deepEqual(routes.both.ours, ["CONNECT plain.test:80", "CONNECT secure.test:443"]);
	assert.deepEqual(routes["HTTPS_PROXY alone"].ours, ["CONNECT secure.test:443"], "an http:// target goes direct when only HTTPS_PROXY is set");
});

test("a run's process installs this package's undici, routed as Node's env proxy routes it, on or off", async (t) => {
	const { readFile } = await import("node:fs/promises");
	const entry = await readFile(RUN_CHILD, "utf8");
	assert.ok(entry.indexOf('import "./run-dispatcher.js"') > -1 && entry.indexOf('import "./run-dispatcher.js"') < entry.indexOf("import {"), "run-child.js loads the install before its other modules");
	const seen = [];
	const proxy = createHttpServer((req, res) => {
		seen.push(`${req.method} ${req.url}`);
		res.writeHead(502).end();
	});
	proxy.on("connect", (req, socket) => {
		seen.push(`CONNECT ${req.url}`);
		socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
	});
	await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		proxy.closeAllConnections();
		return new Promise((resolve) => proxy.close(resolve));
	});
	const url = `http://127.0.0.1:${proxy.address().port}`;
	const calls = `
for (const target of ["http://plain.test/a", "https://secure.test/b", "https://skip.test/c"]) await fetch(target).catch(() => undefined);
const undici = await import("undici");
const installed = undici.getGlobalDispatcher();
console.log(JSON.stringify({ kind: installed.constructor.name, ours: installed instanceof undici.Dispatcher }));
`;
	const rows = {
		"HTTP_PROXY": { NODE_USE_ENV_PROXY: "1", HTTP_PROXY: url },
		"https_proxy, no_proxy": { NODE_USE_ENV_PROXY: "1", https_proxy: url, no_proxy: "skip.test" },
		"both, NO_PROXY": { NODE_USE_ENV_PROXY: "1", http_proxy: url, HTTPS_PROXY: url, NO_PROXY: "skip.test" },
		"every host direct": { NODE_USE_ENV_PROXY: "1", HTTPS_PROXY: url, NO_PROXY: "*" },
		"switch in NODE_OPTIONS": { NODE_OPTIONS: "--use-env-proxy", HTTPS_PROXY: url },
		"switch quoted in NODE_OPTIONS": { NODE_OPTIONS: '"--use-env-proxy"', HTTPS_PROXY: url },
		"switch off": { HTTPS_PROXY: url },
		"switch not 1": { NODE_USE_ENV_PROXY: "true", HTTPS_PROXY: url },
	};
	const kinds = {};
	for (const [name, env] of Object.entries(rows)) {
		const routes = {};
		for (const [who, install] of Object.entries({ node: "", ours: `await import(${JSON.stringify(RUN_INSTALL)});` })) {
			seen.length = 0;
			const ran = await inChild(install + calls, env);
			assert.equal(ran.code, 0, `${name}, ${who}: ${ran.err}`);
			if (who === "ours") kinds[name] = JSON.parse(ran.last);
			routes[who] = [...seen];
		}
		assert.deepEqual(routes.ours, routes.node, name);
	}
	const proxied = { kind: "NodeEnvProxyAgent", ours: true };
	const direct = { kind: "Agent", ours: true };
	assert.deepEqual(kinds, { "HTTP_PROXY": proxied, "https_proxy, no_proxy": proxied, "both, NO_PROXY": proxied, "every host direct": proxied, "switch in NODE_OPTIONS": proxied, "switch quoted in NODE_OPTIONS": proxied, "switch off": direct, "switch not 1": direct });
});

/** A proxy on loopback that logs each request it is sent (a CONNECT's target, or a request's method and absolute URL) and
 *  refuses it. A request with a relative path is none sent to a proxy (a client of another test's server whose port this
 *  one took): not logged. */
async function loggingProxy(t) {
	const seen = [];
	const proxy = createHttpServer((req, res) => {
		if (!req.url.startsWith("/")) seen.push(`${req.method} ${req.url}`);
		res.writeHead(502).end();
	});
	proxy.on("connect", (req, socket) => {
		seen.push(`CONNECT ${req.url}`);
		socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
	});
	await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		proxy.closeAllConnections();
		return new Promise((resolve) => proxy.close(resolve));
	});
	return { seen, url: `http://127.0.0.1:${proxy.address().port}` };
}

// no_proxy forms this package's undici reads otherwise than Node's does: a "*." wildcard (Node: the apex too), a "*" in a
// list (Node: no host), a trailing dot, a bare IPv6 address, "*" with a port; and forms both read alike.
const NO_PROXY_FORMS = ["*.a.test", "*.A.TEST", ".a.test", "a.test", "a.test.", "c.test,*", "c.test *", "::1", "*:80", "a.test:443"];
const NO_PROXY_TARGETS = ["http://a.test/", "https://a.test/", "http://sub.a.test/", "https://sub.a.test/", "http://a.test./", "http://c.test/", "https://other.test/", "http://[::1]:9/"];

test("no_proxy reads as Node reads it, in the server's process and in a run's: every form, apex, subdomain, port, IPv6 and trailing dot", async (t) => {
	const { seen, url } = await loggingProxy(t);
	const calls = `
for (const target of ${JSON.stringify(NO_PROXY_TARGETS)}) await fetch(target, { signal: AbortSignal.timeout(5000) }).catch(() => undefined);
console.log("done");
`;
	const differ = [];
	for (const noProxy of NO_PROXY_FORMS) {
		const env = { HTTP_PROXY: url, HTTPS_PROXY: url, NO_PROXY: noProxy };
		const installs = {
			// The server's process: Node's install as the server made it (no_proxy's entries, then this machine's loopback),
			// against the server's own. fetch reads a "*" entry as Node's fetch does (it matches no host), as in a run's.
			server: { node: [env, `(await import("node:http")).setGlobalProxyFromEnv(${JSON.stringify({ ...env, NO_PROXY: `${noProxy},localhost,127.0.0.1,::1,[::1]` })});`], ours: [env, `(await import(${JSON.stringify(INSTALL)})).installEnvProxy();`] },
			// A run's process: Node's env proxy switch on, Node's own install against the run's.
			run: { node: [{ ...env, NODE_USE_ENV_PROXY: "1" }, ""], ours: [{ ...env, NODE_USE_ENV_PROXY: "1" }, `await import(${JSON.stringify(RUN_INSTALL)});`] },
		};
		for (const [mode, sides] of Object.entries(installs)) {
			const routes = {};
			for (const [who, [childEnv, install]] of Object.entries(sides)) {
				seen.length = 0;
				const ran = await inChild(install + calls, childEnv);
				assert.equal(ran.code, 0, `${noProxy}, ${mode}, ${who}: ${ran.err}`);
				routes[who] = [...seen].sort();
			}
			if (JSON.stringify(routes.ours) !== JSON.stringify(routes.node)) differ.push({ noProxy, mode, ...routes });
		}
	}
	assert.deepEqual(differ, []);
});

test("directByNode reads a no_proxy list as Node's own undici does", async () => {
	const { directByNode } = await import(INSTALL);
	const direct = (list, host, port) => directByNode(list)(host, port);
	// "*." keeps the apex; "*" goes direct only as the whole list; a trailing dot is a different name; "::1" bare is a port.
	assert.deepEqual([direct("*.a.test", "a.test", 80), direct("*.a.test", "sub.a.test", 443), direct("*.a.test", "xa.test", 80)], [true, true, false]);
	assert.deepEqual([direct("*", "any.test", 80), direct("c.test,*", "any.test", 80), direct("c.test,*", "c.test", 80), direct(" *", "any.test", 80)], [true, false, true, false]);
	assert.deepEqual([direct("a.test.", "a.test", 80), direct("a.test", "a.test.", 80)], [false, false]);
	assert.deepEqual([direct("::1", "[::1]", 1), direct("::1", "[::1]", 80), direct("[::1]", "[::1]", 80)], [false, false, true]);
	assert.deepEqual([direct("a.test:443", "a.test", 443), direct("a.test:443", "a.test", 80), direct("*:80", "any.test", 80)], [true, false, false]);
	assert.deepEqual([direct("A.Test", "a.test", 80), direct("", "a.test", 80)], [true, false]);
});

/** A proxy on loopback that takes CONNECT for each host `origins` names (host:port to a server on loopback) and opens the
 *  tunnel there, as a gateway reaching a host on the network would; it logs each CONNECT's target and refuses any other. */
async function tunnelProxy(t, origins) {
	const seen = [];
	const proxy = createHttpServer((req, res) => res.writeHead(502).end());
	proxy.on("connect", (req, socket, head) => {
		seen.push(`CONNECT ${req.url}`);
		socket.on("error", () => {});
		const origin = origins[req.url];
		if (!origin) return void socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
		const upstream = net.connect(Number(new URL(origin).port), "127.0.0.1", () => {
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
		return new Promise((resolve) => proxy.close(resolve));
	});
	return { seen, url: `http://127.0.0.1:${proxy.address().port}` };
}

test("through a CONNECT tunnel to a host named on the network, a model's stream and a webhook's answer arrive whole and the process ends by itself: the server's process and a run's", async (t) => {
	const { text, events } = modelStream(20_000);
	const page = randomBytes(768 * 1024).toString("base64");
	const streamOrigin = await rawServer(t, "content-type: text/event-stream\r\ncontent-encoding: gzip\r\n", gzipSync(events));
	const hookOrigin = await rawServer(t, "content-type: text/plain\r\ncontent-encoding: gzip\r\n", gzipSync(page));
	const reads = `
const { complete } = await import("@earendil-works/pi-ai/compat");
const model = { id: "m", name: "m", api: "openai-completions", provider: "custom", baseUrl: "http://model.test/v1", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 };
const answer = await complete(model, { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] }, { apiKey: "fake-test-key" });
const said = answer.content.filter((part) => part.type === "text").map((part) => part.text).join("");
const { createHash } = await import("node:crypto");
const { fetch } = await import("undici");
const res = await fetch("http://hook.test/hook", { method: "POST", redirect: "manual", signal: AbortSignal.timeout(15000), headers: { "content-type": "application/json" }, body: "{}" });
const hook = await res.text().catch(() => "");
console.log(JSON.stringify({ stop: answer.stopReason, whole: createHash("sha256").update(said).digest("hex") === ${JSON.stringify(createHash("sha256").update(text).digest("hex"))}, hook: hook.length }));
`;
	for (const [mode, install, extra] of [["server", `(await import(${JSON.stringify(INSTALL)})).installEnvProxy();`, {}], ["run", `await import(${JSON.stringify(RUN_INSTALL)});`, { NODE_USE_ENV_PROXY: "1" }]]) {
		const proxy = await tunnelProxy(t, { "model.test:80": streamOrigin, "hook.test:80": hookOrigin });
		const ran = await inChild(`${install}\n${reads}`, { HTTP_PROXY: proxy.url, ...extra });
		assert.equal(ran.code, 0, `${mode}: ${ran.err}`);
		assert.deepEqual(JSON.parse(ran.last), { stop: "stop", whole: true, hook: page.length }, mode);
		assert.deepEqual(proxy.seen, ["CONNECT model.test:80", "CONNECT hook.test:80"], `${mode}: each read went through the tunnel`);
	}
});

/** A model's streamed answer: `frames` chunk events of incompressible text, its finish and [DONE]. */
function modelStream(frames) {
	const chunk = (delta, finish) => `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
	const pieces = Array.from({ length: frames }, () => randomBytes(150).toString("base64"));
	return { text: pieces.join(""), events: Buffer.from(pieces.map((piece) => chunk({ content: piece }, null)).join("") + chunk({}, "stop") + "data: [DONE]\n\n") };
}

test("a model's stream read through pi-ai answers whole and the process ends by itself, proxy or none", async (t) => {
	const { text, events } = modelStream(20_000);
	const origin = await rawServer(t, "content-type: text/event-stream\r\ncontent-encoding: gzip\r\n", gzipSync(events));
	const script = `
import { installEnvProxy } from ${JSON.stringify(INSTALL)};
installEnvProxy();
const { complete } = await import("@earendil-works/pi-ai/compat");
const model = { id: "m", name: "m", api: "openai-completions", provider: "custom", baseUrl: ${JSON.stringify(`${origin}/v1`)}, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 };
const answer = await complete(model, { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] }, { apiKey: "fake-test-key" });
const said = answer.content.filter((part) => part.type === "text").map((part) => part.text).join("");
const { createHash } = await import("node:crypto");
console.log(JSON.stringify({ stop: answer.stopReason, whole: createHash("sha256").update(said).digest("hex") === ${JSON.stringify(createHash("sha256").update(text).digest("hex"))} }));
`;
	for (const name of ["no proxy", "a proxy"]) {
		const ran = await inChild(script, ENVS[name]);
		assert.equal(ran.code, 0, `${name}: ${ran.err}`);
		assert.deepEqual(JSON.parse(ran.last), { stop: "stop", whole: true }, name);
	}
	// A run's own process: its install, with Node's env proxy off and on (loopback named direct, as a run's NO_PROXY would).
	const inRun = script.replace(`import { installEnvProxy } from ${JSON.stringify(INSTALL)};\ninstallEnvProxy();`, `import ${JSON.stringify(RUN_INSTALL)};`);
	assert.notEqual(inRun, script);
	for (const [name, env] of Object.entries({ "env proxy off": {}, "env proxy on": { NODE_USE_ENV_PROXY: "1", HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1" } })) {
		const ran = await inChild(inRun, env);
		assert.equal(ran.code, 0, `a run's process, ${name}: ${ran.err}`);
		assert.deepEqual(JSON.parse(ran.last), { stop: "stop", whole: true }, `a run's process, ${name}`);
	}
});

test("a webhook's answer read as the Slack outbox reads it arrives whole and the process ends by itself, proxy or none", async (t) => {
	const page = randomBytes(768 * 1024).toString("base64");
	const origin = await rawServer(t, "content-type: text/plain\r\ncontent-encoding: gzip\r\n", gzipSync(page));
	// As webhooks.ts sends a try with no dispatcher of its own, and slack.ts's judged() reads the answer.
	const script = `
import { installEnvProxy } from ${JSON.stringify(INSTALL)};
installEnvProxy();
const { fetch } = await import("undici");
const res = await fetch(${JSON.stringify(`${origin}/hook`)}, { method: "POST", redirect: "manual", signal: AbortSignal.timeout(15000), headers: { "content-type": "application/json" }, body: "{}" });
const said = await res.text().catch(() => "");
console.log(JSON.stringify({ status: res.status, length: said.length }));
`;
	for (const name of ["no proxy", "a proxy"]) {
		const ran = await inChild(script, ENVS[name]);
		assert.equal(ran.code, 0, `${name}: ${ran.err}`);
		assert.deepEqual(JSON.parse(ran.last), { status: 200, length: page.length }, name);
	}
});

test("Node's global WebSocket still connects through the installed dispatcher, proxy or none", async (t) => {
	const { WebSocketServer } = await import("ws");
	const server = createHttpServer();
	const sockets = new WebSocketServer({ server });
	sockets.on("connection", (socket) => socket.on("message", (message) => socket.send(`echo:${message}`)));
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		sockets.close();
		server.closeAllConnections();
		return new Promise((resolve) => server.close(resolve));
	});
	const script = `
import { installEnvProxy } from ${JSON.stringify(INSTALL)};
installEnvProxy();
const ws = new WebSocket(${JSON.stringify(`ws://127.0.0.1:${server.address().port}/`)});
const got = await new Promise((resolve) => { ws.onopen = () => ws.send("hi"); ws.onmessage = (event) => resolve(String(event.data)); ws.onerror = () => resolve("error"); setTimeout(() => resolve("no answer"), 5000).unref(); });
ws.close();
console.log(JSON.stringify(got));
`;
	for (const name of ["no proxy", "a proxy"]) {
		const ran = await inChild(script, ENVS[name]);
		assert.equal(ran.code, 0, `${name}: ${ran.err}`);
		assert.equal(JSON.parse(ran.last), "echo:hi", name);
	}
});
