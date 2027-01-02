// A browser in a sandbox of its own that reaches only the hosts it is given (src/listed-browser): its settings, the
// DevTools relay and its secret, the way out, and the supervisor over a stand-in Chrome (fake-chrome.mjs), all as this
// one user on this machine. The image, its two users and a real Chromium: test/docker/listed-browser.docker.test.mjs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request } from "node:http";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after } from "node:test";
import { ephemeralLow } from "../../serve/test/fixtures/ports.mjs";
import { startBrowserEgress } from "../dist/browser-egress.js";
import { configOf } from "../dist/listed-browser/config.js";
import { RELAY_HEADER, RELAY_PATH, startDevToolsRelay } from "../dist/listed-browser/devtools-relay.js";
import { givenAddresses } from "../dist/listed-browser/gate.js";
import { supervise } from "../dist/listed-browser/main.js";

const LOOPBACK = "127.0.0.1"; // key-gate: loopback-rule these tests' own servers
const ADDRESS = "93.184.215.14";
const SECRET = "s3cr3t-".padEnd(43, "x");
const KEY = "dGhlIHNhbXBsZSBub25jZQ==";
const scratch = mkdtempSync(join("/tmp", "lsb-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const inMs = (ms) => new Date(Date.now() + ms).toISOString();
const settings = (given = {}) => ({ only: [{ host: "app.example.com", addresses: [ADDRESS] }], secret: SECRET, deadline: inMs(60_000), ...given });

test("its settings: exact hosts with their public addresses, a secret of 256 bits, a deadline within a day; a window is optional", () => {
	const config = configOf(JSON.stringify(settings({ only: [{ host: "App.Example.com.", addresses: [ADDRESS] }] })));
	assert.deepEqual(config.only, [{ host: "app.example.com", addresses: [ADDRESS] }]);
	assert.deepEqual(config.window, { width: 1280, height: 800 });
	assert.deepEqual(configOf(JSON.stringify(settings({ window: { width: 390, height: 844 } }))).window, { width: 390, height: 844 });
});

test("settings it can't hold to are refused in words, and no refusal repeats the secret", () => {
	const host = (entry) => settings({ only: [entry] });
	const cases = [
		[settings({ only: [] }), /only is a list of 1 to 64 hosts/],
		[settings({ only: undefined }), /only is a list/],
		[host({ host: "*.example.com", addresses: [ADDRESS] }), /exact host names, not "\*\.example\.com"/],
		[host({ host: "93.184.215.0/24", addresses: [ADDRESS] }), /exact host names/],
		[host({ host: "https://app.example.com", addresses: [ADDRESS] }), /https:\/\/app\.example\.com/],
		[host({ host: "app.example.com", addresses: [] }), /needs 1 to 16 addresses/],
		[host({ host: "app.example.com", addresses: ["nowhere"] }), /"nowhere", which is not an address/],
		[host({ host: "app.example.com", addresses: [ADDRESS, "10.0.0.1"] }), /10\.0\.0\.1, which is not a public address \(private\)/], // key-gate: denylist a refused test address
		[host({ host: "app.example.com", addresses: ["169.254.169.254"] }), /not a public address \(link-local\)/], // key-gate: denylist a refused test address
		[host({ host: "app.example.com" }), /each entry of only is/],
		[settings({ only: [...settings().only, ...settings().only] }), /names a host twice/],
		[settings({ secret: `${SECRET.slice(1)}` }), /secret is 43 to 128/],
		[settings({ secret: `${SECRET}\r\nx: y` }), /secret is 43 to 128/],
		[settings({ deadline: inMs(-1) }), /deadline is an ISO time/],
		[settings({ deadline: inMs(25 * 3_600_000) }), /deadline is an ISO time/],
		[settings({ deadline: "soon" }), /deadline is an ISO time/],
		[settings({ window: { width: 0, height: 800 } }), /window is/],
		[settings({ args: ["--no-sandbox"] }), /it takes no "args"/],
	];
	for (const [given, words] of cases) {
		assert.throws(() => configOf(JSON.stringify(given)), (error) => words.test(error.message) && !error.message.includes(SECRET.slice(1)), JSON.stringify(given));
	}
	// Node's own words for text that is not JSON quote it.
	assert.throws(() => configOf(`{"secret": "${SECRET}" oops`), (error) => error.message === "its settings are not JSON");
});

/** Opens the relay on a stand-in for Chrome's DevTools port, which keeps the bytes it hears and echoes what follows the upgrade. */
async function relay(t, { path = "/devtools/browser/abc" } = {}) {
	const heard = [];
	const chrome = createServer((socket) => {
		let text = "";
		socket.on("error", () => undefined);
		socket.on("data", (chunk) => {
			const done = text.includes("\r\n\r\n");
			text += chunk.toString("latin1");
			if (done) return void socket.write(`echo:${chunk}`);
			const end = text.indexOf("\r\n\r\n");
			if (end < 0) return;
			heard.push(text.slice(0, end));
			socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`);
			if (text.length > end + 4) socket.write(`echo:${text.slice(end + 4)}`);
		});
	});
	await new Promise((done) => chrome.listen(0, LOOPBACK, done));
	const state = { path };
	const opened = await startDevToolsRelay({ host: LOOPBACK, port: 0, secret: SECRET, devtools: { port: chrome.address().port, path: () => state.path } });
	t.after(async () => {
		await opened.close();
		chrome.close();
	});
	return { port: opened.port, heard, state, opened };
}

/** What the relay answers a request with `headers`: its status, and its socket when it is 101. */
function ask(port, { path = RELAY_PATH, method = "GET", headers = {} } = {}) {
	return new Promise((done, failed) => {
		const req = request({ host: LOOPBACK, port, path, method, headers });
		req.on("upgrade", (res, socket) => done({ status: res.statusCode, socket }));
		req.on("response", (res) => {
			res.resume();
			res.on("end", () => done({ status: res.statusCode, headers: res.headers }));
		});
		req.on("error", failed);
		req.end();
	});
}
const UPGRADE = { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": KEY };

test("the relay reads the secret first: without it every request is 401, whatever it asks for, and Chrome hears nothing", async (t) => {
	const { port, heard } = await relay(t);
	for (const shown of [{}, { [RELAY_HEADER]: "" }, { [RELAY_HEADER]: SECRET.slice(0, -1) }, { [RELAY_HEADER]: `${SECRET}x` }, { [RELAY_HEADER]: [SECRET, SECRET] }, { authorization: `Bearer ${SECRET}` }]) {
		for (const path of [RELAY_PATH, "/json/version", "/"]) {
			assert.equal((await ask(port, { path, headers: { ...UPGRADE, ...shown } })).status, 401, `upgrade ${path} ${JSON.stringify(shown)}`);
			assert.equal((await ask(port, { path, headers: shown })).status, 401, `request ${path} ${JSON.stringify(shown)}`);
		}
	}
	assert.equal((await ask(port, { path: `${RELAY_PATH}?${RELAY_HEADER}=${SECRET}`, headers: UPGRADE })).status, 401, "a secret in the address is none");
	assert.deepEqual(heard, []);
});

test("with the secret it takes one thing, a WebSocket at its one path: DevTools' own pages, another method and a plain request are refused", async (t) => {
	const { port, heard, state } = await relay(t);
	const shown = { [RELAY_HEADER]: SECRET };
	for (const path of ["/json/version", "/json/list", "/json/new?https://example.com", "/devtools/browser/abc", "/devtools/page/1", `${RELAY_PATH}?x`]) {
		assert.equal((await ask(port, { path, headers: { ...UPGRADE, ...shown } })).status, 404, path);
	}
	assert.equal((await ask(port, { method: "PUT", headers: { ...UPGRADE, ...shown } })).status, 404);
	assert.equal((await ask(port, { headers: shown })).status, 400, "not an upgrade");
	assert.equal((await ask(port, { headers: { ...UPGRADE, ...shown, "sec-websocket-key": "short" } })).status, 400);
	state.path = undefined;
	assert.equal((await ask(port, { headers: { ...UPGRADE, ...shown } })).status, 503, "before Chrome answers");
	assert.deepEqual(heard, []);
});

test("a client that shows it is passed through both ways, and Chrome is told nothing of the client but its WebSocket key", async (t) => {
	const { port, heard } = await relay(t);
	const { status, socket } = await ask(port, { headers: { ...UPGRADE, [RELAY_HEADER]: SECRET, "x-vendor-token": "vendor", cookie: "a=b", origin: "https://example.com", "sec-websocket-extensions": "permessage-deflate" } });
	assert.equal(status, 101);
	socket.write("ping");
	const [answer] = await new Promise((done) => socket.once("data", (chunk) => done([chunk.toString()])));
	assert.equal(answer, "echo:ping");
	assert.equal(heard.length, 1);
	const [line, ...headers] = heard[0].split("\r\n");
	assert.equal(line, "GET /devtools/browser/abc HTTP/1.1");
	assert.deepEqual(headers.map((header) => header.split(":")[0].toLowerCase()).sort(), ["connection", "host", "sec-websocket-key", "sec-websocket-version", "upgrade"]);
	assert.ok(headers.includes(`Sec-WebSocket-Key: ${KEY}`));
	const closed = new Promise((done) => socket.once("close", done));
	socket.destroy();
	await closed;
});

test("it holds 32 clients at once, and one that leaves gives its place back; closing it ends them all", async (t) => {
	const { port, opened } = await relay(t);
	const headers = { ...UPGRADE, [RELAY_HEADER]: SECRET };
	const held = [];
	for (let n = 0; n < 32; n++) held.push(await ask(port, { headers }));
	assert.ok(held.every(({ status }) => status === 101));
	assert.equal((await ask(port, { headers })).status, 503);
	held[0].socket.destroy();
	let again = { status: 503 };
	for (let tries = 0; tries < 100 && again.status !== 101; tries++) {
		again = await ask(port, { headers });
		await new Promise((done) => setTimeout(done, 20));
	}
	assert.equal(again.status, 101);
	const ended = Promise.all(held.slice(1).map(({ socket }) => new Promise((done) => socket.once("close", done))));
	await opened.close();
	await ended;
});

/** The proxy's answer to a CONNECT, and its socket. */
const connectTo = (url, target) =>
	new Promise((done, failed) => {
		const { hostname, port } = new URL(url);
		const socket = connect(Number(port), hostname, () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
		socket.once("data", (chunk) => {
			done(chunk.toString("latin1").split("\r\n")[0]);
			socket.destroy();
		});
		socket.once("error", failed);
	});

test("the way out: a listed host is dialled at the address given, on port 443 alone; any other name or port is refused before a lookup", async (t) => {
	const site = createHttpServer((_req, res) => res.end("site"));
	await new Promise((done) => site.listen(0, LOOPBACK, done));
	const dials = [];
	const asked = [];
	const given = givenAddresses([{ host: "app.example.com", addresses: [ADDRESS] }]);
	const egress = await startBrowserEgress({
		socketPath: join(scratch, "way-out.sock"),
		logPath: join(scratch, "way-out.log"),
		allow: ["app.example.com"],
		ports: [443],
		lookup: (name, options, callback) => {
			asked.push(name);
			given(name, options, callback);
		},
		dial: (address, port) => {
			dials.push(`${address}:${port}`);
			return connect(site.address().port, LOOPBACK);
		},
	});
	t.after(async () => {
		await egress.close();
		site.close();
	});
	assert.match(await connectTo(egress.url, "app.example.com:443"), /^HTTP\/1\.1 200 /);
	assert.deepEqual(dials, [`${ADDRESS}:443`]);
	assert.match(await connectTo(egress.url, "app.example.com:80"), /^HTTP\/1\.1 403 app\.example\.com:80 is not open .* which takes port 443 only$/);
	for (const target of ["other.example.com:443", "app.example.com.evil.example:443", `${ADDRESS}:443`, `${LOOPBACK}:443`]) assert.match(await connectTo(egress.url, target), /^HTTP\/1\.1 403 /, target);
	assert.deepEqual(asked, ["app.example.com"], "no other name was looked up");
	assert.equal(dials.length, 1);
	const plain = await new Promise((done) => request({ host: LOOPBACK, port: egress.port, path: "http://app.example.com/", headers: { host: "app.example.com" } }, (res) => done(res.resume().statusCode)).end());
	assert.equal(plain, 403, "plain HTTP too");
});

test("a name that was given no address is not found: nothing falls back to DNS", async () => {
	const lookup = givenAddresses([{ host: "app.example.com", addresses: [ADDRESS, "2606:2800:21f:cb07:6820:80da:af6b:8b2c"] }]);
	const ask = (name) => new Promise((done) => lookup(name, { all: true, verbatim: true }, (error, found) => done(error ? error.code : found)));
	assert.deepEqual(await ask("APP.example.com."), [{ address: ADDRESS, family: 4 }, { address: "2606:2800:21f:cb07:6820:80da:af6b:8b2c", family: 6 }]);
	assert.equal(await ask("localhost"), "ENOTFOUND");
});

// The supervisor, over the stand-in Chrome.
const FAKE = fileURLToPath(new URL("./fake-chrome.mjs", import.meta.url));
let made = 0;
/** The stand-in as a program, with settings of its own. */
function chrome(setting = "FAKE_CHROME_LIST_PROBES=1") {
	const program = join(scratch, `chrome-${++made}`);
	writeFileSync(program, `#!/bin/sh\nexport ${setting}\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
	chmodSync(program, 0o755);
	return program;
}
const freePort = () =>
	new Promise((done) => {
		const server = createServer().listen(0, LOOPBACK, () => {
			const { port } = server.address();
			server.close(() => done(port));
		});
	});
const place = async (given = {}) => ({ dir: join(scratch, `b${++made}`), chrome: chrome(), relay: { host: LOOPBACK, port: 0 }, devtoolsPort: await freePort(), ...given });
/** The processes whose arguments name `dir`, as [pid, what /proc says of its arguments and environment]. */
const processesIn = (dir) =>
	readdirSync("/proc")
		.filter((name) => /^\d+$/.test(name) && Number(name) !== process.pid)
		.flatMap((pid) => {
			try {
				const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8");
				return argv.includes(dir) ? [[Number(pid), argv, readFileSync(`/proc/${pid}/environ`, "utf8")]] : [];
			} catch {
				return [];
			}
		});

/** Starts a browser: the line it said, what ends it, and what it answers in the end. */
async function browser(where, config = {}) {
	const stop = new AbortController();
	const lines = [];
	let said;
	const first = new Promise((done) => (said = done));
	const ended = supervise(configOf(JSON.stringify(settings(config))), where, (line) => { lines.push(line); said(line); }, stop.signal);
	return { line: await first, lines, stop, ended };
}
const json = (...path) => JSON.parse(readFileSync(join(...path), "utf8"));

test("each stand-in Chrome gets a distinct DevTools port below the host's ephemeral range", async () => {
	const low = ephemeralLow();
	const first = await place();
	const second = await place();
	for (const { devtoolsPort } of [first, second]) {
		assert.ok(devtoolsPort > 0 && devtoolsPort < low, `DevTools port ${devtoolsPort} must be below ${low}`);
	}
	assert.notEqual(first.devtoolsPort, second.devtoolsPort);
});

test("a browser starts behind its gate and is driven through the relay; the secret is in no argument, environment or file; stopping it leaves no process", { timeout: 60_000 }, async () => {
	const where = await place();
	const { line, lines, stop, ended } = await browser(where, { window: { width: 390, height: 844 } });
	assert.equal(line.ready, true, JSON.stringify(line));
	const profile = join(where.dir, "page", "profile");
	assert.deepEqual(json(profile, "size.json"), { windowId: 7, width: 390, height: 844, front: "page-2" }, "sized before it was ready, by a new tab");
	assert.deepEqual(json(profile, "pages.json"), ["page-2"], "the first tab, with Chrome's own bar on it, is closed");

	const client = new WebSocket(`ws://${LOOPBACK}:${line.port}${RELAY_PATH}`, { headers: { [RELAY_HEADER]: SECRET, "x-vendor-token": "vendor" } });
	const reply = await new Promise((done, failed) => {
		client.onopen = () => client.send(JSON.stringify({ id: 1, method: "Browser.getVersion" }));
		client.onmessage = (event) => done(JSON.parse(String(event.data)));
		client.onerror = () => failed(new Error("the relay did not open"));
	});
	assert.deepEqual(reply, { id: 1, result: { product: "FakeChrome/1.0" } });
	const upgrade = readFileSync(join(profile, "upgrade.json"), "utf8");
	assert.ok(!upgrade.includes(SECRET) && !upgrade.includes("vendor"), "Chrome is not told the client's headers");

	const argv = json(profile, "argv.json");
	const proxy = argv.find((arg) => arg.startsWith("--proxy-server=")).slice("--proxy-server=".length);
	for (const flag of ["--headless=new", "--window-size=390,844", `--remote-debugging-port=${where.devtoolsPort}`, `--remote-debugging-address=${LOOPBACK}`, "--proxy-bypass-list=<-loopback>", "--disable-quic"]) assert.ok(argv.includes(flag), flag);
	assert.ok(argv.some((arg) => arg.startsWith("--host-resolver-rules=") && arg.endsWith("MAP * ~NOTFOUND")));
	assert.ok(!argv.some((arg) => arg.includes("no-sandbox")));
	const probe = json(profile, "probe.json");
	for (const [what, status] of Object.entries(probe)) assert.match(status, / 403 /, what);
	assert.match(await connectTo(proxy, "app.example.com:80"), /which takes port 443 only$/);

	const running = processesIn(where.dir);
	assert.ok(running.length >= 2, "the gate and Chrome");
	for (const [, args, env] of running) {
		assert.ok(!args.includes(SECRET) && !env.includes(SECRET), "no secret where /proc shows it");
		assert.ok(!/\0(?!PATH=|HOME=|TMPDIR=|LANG=|PWD=|OLDPWD=|SHLVL=|_=|FAKE_CHROME)[A-Za-z_]+=/.test(`\0${env}`), `nothing of this process's environment: ${env}`);
	}
	const files = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
	for (const file of files(where.dir)) assert.ok(!readFileSync(file, "latin1").includes(SECRET), `no secret in ${file}`);
	for (const who of ["gate", "page"]) assert.equal(statSync(join(where.dir, who)).mode & 0o777, 0o700, `${who}'s directory is its own`);

	const closed = new Promise((done) => (client.onclose = done));
	stop.abort();
	assert.equal(await ended, true);
	await closed;
	assert.deepEqual(processesIn(where.dir), []);
	assert.equal(lines.length, 1);

	const second = await browser(where);
	assert.match(second.line.failed, /a sandbox takes one browser in its life/);
	assert.equal(await second.ended, false);
});

test("it ends at its deadline, when Chrome ends, and when its gate does, which leaves Chrome no way out", { timeout: 60_000 }, async () => {
	const late = await place();
	const started = Date.now();
	const deadline = await browser(late, { deadline: inMs(4_000) });
	assert.equal(deadline.line.ready, true, JSON.stringify(deadline.line));
	assert.equal(await deadline.ended, true);
	assert.ok(Date.now() - started >= 3_900, "not before it");
	assert.deepEqual(processesIn(late.dir), []);

	for (const which of ["fake-chrome.mjs", "gate.js"]) {
		const where = await place();
		const one = await browser(where);
		assert.equal(one.line.ready, true, JSON.stringify(one.line));
		process.kill(processesIn(where.dir).find(([, args]) => args.includes(which))[0], "SIGKILL");
		assert.equal(await one.ended, true);
		assert.deepEqual(processesIn(where.dir), [], `after ${which} ended`);
	}
});

test("a browser that can't start says why in one line and leaves nothing running", { timeout: 60_000 }, async () => {
	const failed = async (given) => {
		const where = await place(given);
		const one = await browser(where);
		assert.equal(await one.ended, false);
		assert.deepEqual(one.lines, [one.line]);
		assert.deepEqual(processesIn(where.dir), []);
		return one.line.failed;
	};
	assert.match(await failed({ chrome: chrome("FAKE_CHROME_MODE=sandbox") }), /could not start its sandbox.*Chrome said:\n.*No usable sandbox/s);
	assert.match(await failed({ chrome: chrome("FAKE_CHROME_MODE=hang"), readyMs: 1_500 }), /did not answer in time/);
	assert.match(await failed({ chrome: chrome("FAKE_CHROME_MODE=no-size") }), /^Chrome could not make its page 1280x800 pixels \(Browser\.setContentsSize: Active contents not found\)/);
	assert.match(await failed({ chrome: join(scratch, "no-such-chrome") }), /Chrome could not be started/);
	const taken = createServer();
	await new Promise((done) => taken.listen(0, LOOPBACK, done));
	assert.match(await failed({ relay: { host: LOOPBACK, port: taken.address().port } }), /EADDRINUSE/);
	taken.close();
});

test("the command: start needs root, and says so in its one line; anything else is its usage", { skip: process.getuid() === 0 ? "this process is root" : false }, () => {
	const main = fileURLToPath(new URL("../dist/listed-browser/main.js", import.meta.url));
	const run = (...args) => spawnSync(process.execPath, [main, ...args], { input: JSON.stringify(settings()), encoding: "utf8" });
	const started = run("start");
	assert.equal(started.status, 1);
	assert.match(JSON.parse(started.stdout).failed, /start it as root/);
	assert.equal(run("start", "--no-sandbox").status, 2);
	assert.equal(run().status, 2);
	assert.ok(!existsSync("/var/lib/agentrun-browser"));
});
