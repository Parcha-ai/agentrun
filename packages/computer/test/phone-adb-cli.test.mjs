// adbCli, the phone provider's real adb transport, on a port it is given and on one of its own. A stand-in adb CLI (a
// script that records its argv) and a stand-in adb server (a loopback socket on a port the system picks, port 0, so no
// test races another for it) show that every spawned adb names the same server the socket requests go to, and that the
// end of one run's server leaves another run's phone working. No wall-clock wait: each call is awaited to its end.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { fakePhoneHarness, KEY, PHONED_JAR } from "./fake-phone-harness.mjs";

const { adbCli, create } = await import("../dist/phone-harness.js");
const { ADB_ENV_NAMES } = await import("../dist/child-env.js");
const conformance = await import("../dist/conformance/phone-harness.js");

const dir = mkdtempSync(join(tmpdir(), "computer-adb-cli-"));
after(() => rmSync(dir, { recursive: true, force: true }));

/** A stand-in adb server: it answers every request OKAY with an empty message, and records each one. */
async function adbServer() {
	const requests = [];
	const server = createServer((socket) => {
		let buffer = Buffer.alloc(0);
		socket.on("data", (chunk) => {
			buffer = Buffer.concat([buffer, chunk]);
			while (buffer.length >= 4) {
				const head = buffer.subarray(0, 4).toString("latin1");
				// A peer that is not adb (another process on the box probing a new loopback port): its bytes frame nothing.
				if (!/^[0-9a-f]{4}$/i.test(head)) return void socket.destroy();
				const length = Number.parseInt(head, 16);
				if (buffer.length < 4 + length) return;
				requests.push(buffer.subarray(4, 4 + length).toString("utf8"));
				buffer = buffer.subarray(4 + length);
				socket.end("OKAY0000");
			}
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { port: server.address().port, requests, close: () => new Promise((resolve) => server.close(resolve)) };
}

test("adbCli on another port: every spawned adb names that port with -P, as every socket request reaches it", async () => {
	const server = await adbServer();
	try {
		// The stand-in adb CLI: its argv, one JSON line per run.
		const log = join(dir, "argv.log");
		const script = join(dir, "adb");
		writeFileSync(script, `#!${process.execPath}\nrequire("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n`);
		chmodSync(script, 0o755);
		const adb = adbCli(script, { port: server.port });
		const listed = await adb.server("host:devices-l", { timeoutMs: 10_000 });
		assert.equal(listed.ok, true, JSON.stringify(listed));
		const ran = await adb.run(["-t", "1", "shell", "echo ok"], { timeoutMs: 10_000 });
		assert.equal(ran.ok, true, JSON.stringify(ran));
		assert.deepEqual(server.requests, ["host:devices-l"], "the socket request reached the server on that port");
		const argvs = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
		const P = ["-P", String(server.port)];
		assert.deepEqual(argvs, [
			[...P, "start-server"],
			[...P, "-t", "1", "shell", "echo ok"],
		]);
	} finally {
		await server.close();
	}
});

/**
 * A stand-in adb server for open(): host:transport-id:7 binds the socket to its phone (OKAY) and any other id is
 * FAIL with words; then a service is OKAY, and the stream that follows is the phone program's: its first line comes in
 * the same chunk as the OKAY, and every line written to it comes back.
 */
async function streamServer() {
	const requests = [];
	const frame = (status, words) => `${status}${Buffer.byteLength(words).toString(16).padStart(4, "0")}${words}`;
	const server = createServer((socket) => {
		let buffer = Buffer.alloc(0);
		let streaming = false;
		socket.on("data", (chunk) => {
			if (streaming) return void socket.write(chunk);
			buffer = Buffer.concat([buffer, chunk]);
			while (!streaming && buffer.length >= 4) {
				const length = Number.parseInt(buffer.subarray(0, 4).toString("latin1"), 16);
				if (buffer.length < 4 + length) return;
				const request = buffer.subarray(4, 4 + length).toString("utf8");
				buffer = buffer.subarray(4 + length);
				requests.push(request);
				if (request.startsWith("host:transport-id:")) {
					if (request === "host:transport-id:7") socket.write("OKAY");
					else socket.end(frame("FAIL", `device '${request.slice(18)}' not found`));
				} else {
					streaming = true;
					socket.write("OKAY{\"first\":true}\n");
				}
			}
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { port: server.address().port, requests, close: () => new Promise((resolve) => server.close(resolve)) };
}

test("adbCli.open binds a socket to the phone, starts the service, and hands over its stream paused, with nothing of it lost", async () => {
	const server = await streamServer();
	try {
		const script = join(dir, "adb-open");
		writeFileSync(script, `#!${process.execPath}\n`);
		chmodSync(script, 0o755);
		const adb = adbCli(script, { port: server.port });
		const opened = await adb.open("exec:cat", { timeoutMs: 10_000, transport: "7" });
		assert.equal(opened.ok, true, JSON.stringify(opened));
		const stream = opened.value;
		assert.equal(stream.isPaused(), true, "it comes paused: the caller listens first");
		assert.deepEqual(server.requests, ["host:transport-id:7", "exec:cat"]);
		const lines = [];
		let resolveTwo;
		const two = new Promise((resolve) => (resolveTwo = resolve));
		stream.on("data", (chunk) => {
			lines.push(...chunk.toString("utf8").split("\n").filter(Boolean));
			if (lines.length >= 2) resolveTwo();
		});
		stream.resume();
		stream.write("{\"echo\":1}\n");
		await two;
		assert.deepEqual(lines, ['{"first":true}', '{"echo":1}'], "the bytes after the OKAY are the stream's first, then its echo");
		stream.destroy();

		const refused = await adb.open("exec:cat", { timeoutMs: 10_000, transport: "9" });
		assert.equal(refused.ok, false);
		assert.deepEqual([refused.error.code, refused.error.message], ["vendor", "the adb server refused host:transport-id:9: device '9' not found"]);
	} finally {
		await server.close();
	}
});

/**
 * A stand-in adb server whose phone answers a shell: service with `reply(socket)` after its OKAY, and turns every bind of
 * a phone other than 7 away with `refusal`, sent as it is and left open.
 */
async function replyServer({ reply, refusal = "FAIL" }) {
	const sockets = new Set();
	const server = createServer((socket) => {
		sockets.add(socket);
		let bound = false;
		let buffer = Buffer.alloc(0);
		socket.on("error", () => undefined); // The client may let go in the middle of an answer.
		socket.on("close", () => sockets.delete(socket));
		socket.on("data", (chunk) => {
			buffer = Buffer.concat([buffer, chunk]);
			while (buffer.length >= 4) {
				const length = Number.parseInt(buffer.subarray(0, 4).toString("latin1"), 16);
				if (!(buffer.length >= 4 + length)) return;
				const request = buffer.subarray(4, 4 + length).toString("utf8");
				buffer = buffer.subarray(4 + length);
				if (bound) {
					socket.write("OKAY");
					reply(socket);
				} else if (request === "host:transport-id:7") {
					bound = true;
					socket.write("OKAY");
				} else socket.write(refusal);
			}
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const close = () => new Promise((resolve) => {
		server.close(resolve);
		for (const socket of sockets) socket.destroy();
	});
	return { port: server.address().port, close };
}

/** An adb CLI that does nothing and ends well: the server on the given port is up already. */
function idleAdb(name, body = "") {
	const script = join(dir, name);
	writeFileSync(script, `#!${process.execPath}\n${body}`);
	chmodSync(script, 0o755);
	return script;
}

const MIB = 1024 * 1024;

test("a phone's reply is read up to its limit: a longer one ends in words, and the process does its other work meanwhile", { timeout: 60_000 }, async () => {
	let sent = 0;
	let closed;
	const letGo = new Promise((resolve) => (closed = resolve));
	const piece = Buffer.alloc(16 * 1024, "x");
	const server = await replyServer({
		reply: (socket) => {
			socket.once("close", closed);
			// Without end: a piece more whenever there is room for one.
			const more = () => {
				while (!socket.destroyed) {
					sent += piece.length;
					if (!socket.write(piece)) return void socket.once("drain", more);
				}
			};
			more();
		},
	});
	let turns = 0;
	const other = setInterval(() => turns++, 1);
	try {
		const adb = adbCli(idleAdb("adb-long"), { port: server.port });
		const answer = await adb.server("shell:cat secret-name", { timeoutMs: 30_000, transport: "7" });
		assert.equal(answer.ok, false);
		assert.deepEqual([answer.error.code, answer.error.message], ["vendor", "the answer to shell:cat is over the 1 MiB limit of a phone's reply"]);
		await letGo; // The socket is closed, so the phone sends no more.
		assert.ok(sent < 64 * MIB, `${sent} bytes were sent before it ended`);
		assert.ok(turns > 0, "a timer beside it had its turns");
	} finally {
		clearInterval(other);
		await server.close();
	}
});

test("a reply up to the limit is given whole, in however many pieces it comes", { timeout: 60_000 }, async () => {
	const words = "0123456789abcdef".repeat(MIB / 16 - 1);
	const server = await replyServer({
		reply: async (socket) => {
			for (let at = 0; at < words.length; at += 40_000) await new Promise((resolve) => socket.write(words.slice(at, at + 40_000), resolve));
			socket.end();
		},
	});
	try {
		const answer = await adbCli(idleAdb("adb-whole"), { port: server.port }).server("shell:cat", { ...BOUND, transport: "7" });
		assert.equal(answer.ok, true, JSON.stringify(answer).slice(0, 200));
		assert.equal(answer.value === words, true, `${answer.value.length} of ${words.length} characters`);
	} finally {
		await server.close();
	}
});

test("a spawned adb's output has the same limit", { timeout: 60_000 }, async () => {
	const adb = adbCli(idleAdb("adb-loud", `if (process.argv[4] === "shell") { const more = () => { while (process.stdout.write("x".repeat(65536))); process.stdout.once("drain", more); }; more(); }\n`), { port: 1 });
	const answer = await adb.run(["shell", "yes"], { timeoutMs: 30_000 });
	assert.equal(answer.ok, false);
	assert.equal(answer.error.message, "the answer to adb is over the 1 MiB limit of a phone's reply");
});

test("open: a refusal with no length is an answer at once, not a wait for more of it", { timeout: 60_000 }, async () => {
	const server = await replyServer({ reply: () => undefined, refusal: "FAILnone" });
	try {
		const refused = await adbCli(idleAdb("adb-short"), { port: server.port }).open("exec:cat", { ...BOUND, transport: "9" });
		assert.equal(refused.ok, false);
		assert.equal(refused.error.code, "vendor", JSON.stringify(refused.error));
	} finally {
		await server.close();
	}
});

/**
 * A stand-in adb whose start-server leaves a server process behind, as adb's does: a child of its caller's process group,
 * listening on the -P port. The server answers host: requests OKAY with an empty message, binds a socket to any
 * transport, and echoes what a service's stream is sent; kill-server ends it. A start on a port that has a server uses
 * that one, as adb does. servers() is each server started, { pid, port }, in order; calls() each adb's argv.
 */
function adbWithServer(name) {
	const log = join(dir, `${name}.calls`);
	const up = join(dir, `${name}.servers`);
	writeFileSync(log, "");
	writeFileSync(up, "");
	const serverScript = join(dir, `${name}-server.cjs`);
	writeFileSync(serverScript, `
const server = require("node:net").createServer((socket) => {
	let buffer = Buffer.alloc(0), streaming = false, bound = false;
	socket.on("error", () => undefined);
	socket.on("data", (chunk) => {
		if (streaming) return void socket.write(chunk);
		buffer = Buffer.concat([buffer, chunk]);
		while (!streaming && buffer.length >= 4) {
			const length = Number.parseInt(buffer.subarray(0, 4).toString("latin1"), 16);
			if (!(buffer.length >= 4 + length)) return;
			const request = buffer.subarray(4, 4 + length).toString("utf8");
			buffer = buffer.subarray(4 + length);
			if (request === "host:kill") return void socket.end("OKAY", () => process.exit(0));
			if (request.startsWith("host:transport-id:")) { bound = true; socket.write("OKAY"); }
			else if (bound) { streaming = true; socket.write("OKAY"); }
			else socket.end("OKAY0000");
		}
	});
});
server.on("error", () => process.exit(1));
server.listen(Number(process.argv[2]), "127.0.0.1", () => process.send("up", () => process.disconnect()));
`);
	const script = join(dir, name);
	writeFileSync(script, `#!${process.execPath}
const { appendFileSync } = require("node:fs");
const { createConnection } = require("node:net");
const [, port, command] = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + "\\n");
const reach = (request) => new Promise((resolve) => {
	const socket = createConnection({ host: "127.0.0.1", port: Number(port) }, () => { if (request) socket.write(request); else { socket.destroy(); resolve(true); } });
	socket.on("error", () => resolve(false));
	socket.on("close", () => resolve(true));
	socket.resume();
});
(async () => {
	if (command === "kill-server") return void (await reach("0009host:kill"));
	if (command !== "start-server" || (await reach())) return;
	const child = require("node:child_process").spawn(process.execPath, [${JSON.stringify(serverScript)}, port], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
	child.once("exit", () => process.exit(1));
	child.once("message", () => {
		appendFileSync(${JSON.stringify(up)}, JSON.stringify({ pid: child.pid, port: Number(port) }) + "\\n");
		process.exit(0);
	});
})();
`);
	chmodSync(script, 0o755);
	const lines = (file) => readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
	const servers = () => lines(up);
	after(() => {
		for (const { pid } of servers()) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// It ended with its test.
			}
		}
	});
	return { script, servers, calls: () => lines(log) };
}

const env = { PATH: process.env.PATH };
const BOUND = { timeoutMs: 30_000 };

/** Writes a line to a phone's stream and reads the echo back. */
async function echoes(stream, line) {
	const answer = once(stream, "data");
	stream.resume(); // open() hands the stream over paused.
	stream.write(line);
	return (await answer)[0].toString("utf8");
}

test("the end of one run, its adb server with it, leaves another run's phone working", { timeout: 60_000 }, async () => {
	const adb = adbWithServer("adb-two-runs");
	// Run 1 is a process group of its own, whose end takes everything it started along, as a host that ends a run by its
	// user does (the stand-in adb server, unlike adb's, stays in the group).
	const runOne = `
import { adbCli } from ${JSON.stringify(new URL("../dist/phone-harness.js", import.meta.url).href)};
const adb = adbCli(${JSON.stringify(adb.script)}, { env: { PATH: process.env.PATH } });
const answered = await adb.server("host:devices-l", { timeoutMs: 30_000 });
console.log(answered.ok ? "up" : JSON.stringify(answered));
setInterval(() => undefined, 1000);
`;
	const one = spawn(process.execPath, ["--input-type=module", "-e", runOne], { detached: true, stdio: ["ignore", "pipe", "inherit"] });
	const oneClosed = once(one, "close");
	let stream;
	const two = adbCli(adb.script, { env });
	try {
		assert.equal((await once(one.stdout, "data"))[0].toString("utf8"), "up\n");
		const opened = await two.open("exec:cat", { ...BOUND, transport: "7" });
		assert.equal(opened.ok, true, JSON.stringify(opened));
		stream = opened.value;
		assert.equal(await echoes(stream, "before"), "before");
		const [first, second] = adb.servers();
		assert.notEqual(first.port, second.port, "each run started a server of its own");

		// "close" waits for the last holder of the group's stdout, and the group is killed whole: run 1's server is gone.
		process.kill(-one.pid, "SIGKILL");
		await oneClosed;
		const gone = await adbCli(adb.script, { env, port: first.port }).run(["devices"], BOUND);
		assert.equal(gone.ok, true, JSON.stringify(gone));

		assert.equal(await echoes(stream, "after"), "after", "the stream run 2 had open still answers");
		const asked = await two.server("host:devices-l", BOUND);
		assert.equal(asked.ok, true, `run 2's next request: ${JSON.stringify(asked)}`);
		const again = await two.open("exec:cat", { ...BOUND, transport: "7" });
		assert.equal(again.ok, true, `run 2's next stream: ${JSON.stringify(again)}`);
		again.value.destroy();
		assert.equal(adb.servers().length, 2, "run 2 kept its server: none was started again");
	} finally {
		stream?.destroy();
		if (one.exitCode === null && one.signalCode === null) process.kill(-one.pid, "SIGKILL");
		await two.stop(BOUND);
	}
});

test("without a port, adbCli starts one server on a port of its own, and stop ends that one alone; the next request starts another", { timeout: 60_000 }, async () => {
	const adb = adbWithServer("adb-own-port");
	const mine = adbCli(adb.script, { env });
	const other = adbCli(adb.script, { env });
	await mine.stop(BOUND);
	assert.deepEqual(adb.calls(), [], "nothing was started, so there is nothing to stop");
	const answers = await Promise.all([mine.server("host:devices-l", BOUND), mine.server("host:devices-l", BOUND)]);
	assert.deepEqual(answers.map((answer) => answer.ok), [true, true], JSON.stringify(answers));
	const [first] = adb.servers();
	const P = ["-P", String(first.port)];
	assert.deepEqual(adb.calls(), [[...P, "start-server"]], "two requests at once share one start");
	assert.equal((await other.server("host:devices-l", BOUND)).ok, true);

	await mine.stop(BOUND);
	assert.deepEqual(adb.calls().at(-1), [...P, "kill-server"], "stop names its own server");
	assert.equal((await other.server("host:devices-l", BOUND)).ok, true, "the other transport's server is up");
	assert.equal(adb.servers().length, 2);

	assert.equal((await mine.server("host:devices-l", BOUND)).ok, true, "a request after the stop starts a server again");
	assert.equal(adb.servers().length, 3);
	await mine.stop(BOUND);
	await other.stop(BOUND);
});

test("a request that finds its adb server ended starts another, once for all that found it so; a phone's own request is not sent to the new one", { timeout: 60_000 }, async () => {
	const adb = adbWithServer("adb-ended");
	const mine = adbCli(adb.script, { env });
	/** Ends the newest server as a stop signal to every process of its host does, once it listens no more. */
	const endServer = async () => {
		const { pid, port } = adb.servers().at(-1);
		process.kill(pid, "SIGTERM");
		const listens = () => new Promise((resolve) => {
			const socket = createConnection({ host: "127.0.0.1", port }, () => (socket.destroy(), resolve(true)));
			socket.once("error", () => resolve(false));
		});
		while (await listens()) await new Promise((resolve) => setImmediate(resolve));
	};
	try {
		assert.equal((await mine.server("host:devices-l", BOUND)).ok, true);
		await endServer();
		const answers = await Promise.all([1, 2, 3].map(() => mine.server("host:devices-l", BOUND)));
		assert.deepEqual(answers.map((answer) => answer.ok), [true, true, true], JSON.stringify(answers));
		assert.equal(adb.servers().length, 2, "the three share one new server");

		await endServer();
		const shell = await mine.server("shell:true", { ...BOUND, transport: "7" });
		assert.equal(shell.ok, false, "a new server's transport 7 may be another phone");
		assert.equal(adb.servers().length, 2, "so none was started for it");
		assert.equal((await mine.server("host:devices-l", BOUND)).ok, true);
		assert.equal(adb.servers().length, 3, "the next request of the host starts one");

		await endServer();
		assert.equal((await mine.open("exec:cat", { ...BOUND, transport: "7" })).ok, false);
		assert.equal((await mine.server("host:devices-l", BOUND)).ok, true);
		assert.equal(adb.servers().length, 4);
	} finally {
		await mine.stop(BOUND);
	}
});

test("a server on a port adbCli was given is never stopped by it", () => {
	assert.equal(adbCli("adb", { port: 5038 }).stop, undefined);
});

test("a phone's host is reached at a public address only: the one that was checked, an IPv4 one first", async () => {
	const at = async (...found) => {
		const heard = [];
		const answer = await adbCli("adb", { lookup: async (host) => (heard.push(host), found) }).resolve("live.phone-harness.test");
		assert.deepEqual(heard, ["live.phone-harness.test"]);
		return answer;
	};
	assert.deepEqual(await at("2606:4700::1111", "1.1.1.1", "8.8.8.8"), { ok: true, value: "1.1.1.1" });
	assert.deepEqual(await at("2606:4700::1111"), { ok: true, value: "[2606:4700::1111]" }, "bracketed, as an endpoint names it");
	for (const inside of ["127.0.0.1", "10.0.0.5", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "34.118.224.1", "::1", "fd00::1", "::ffff:10.0.0.5"]) {
		for (const found of [[inside], ["1.1.1.1", inside]]) {
			const refused = await at(...found);
			assert.deepEqual([refused.ok, refused.error?.message], [false, "the phone's adb endpoint is not at a public address, so it is not connected to"], found.join(" "));
		}
	}
	const none = await adbCli("adb", { lookup: async () => Promise.reject(new Error("ENOTFOUND live.phone-harness.test")) }).resolve("live.phone-harness.test");
	assert.equal(none.error.message, "the address of the phone's adb endpoint could not be found", "the words never hold the host");
	assert.equal((await adbCli("adb").resolve("127.0.0.1")).ok, false, "an address in place of a name is judged as well");
});

test("the provider connects to the address its adb found, one for all connections to a phone, and to none it refused", async () => {
	const addresses = ["1.1.1.1", "8.8.8.8", undefined];
	const fake = fakePhoneHarness();
	const resolve = async () => {
		const value = addresses.shift();
		return value === undefined ? { ok: false, error: { code: "vendor", vendor: "phone-harness", message: "not at a public address" } } : { ok: true, value };
	};
	const provider = await create({ apiKey: KEY, fetch: fake.fetch, adb: { ...fake.adb, resolve }, now: fake.clock.now, sleep: fake.clock.sleep, phoned: PHONED_JAR });
	const ref = (await provider.create({ image: "android", lifetimeMs: 60_000, network: "open" }, { requestId: "adb-resolve" })).value;
	const connects = () => fake.serverCalls().filter((call) => call.startsWith("host:connect:"));
	const [one, two] = await Promise.all([provider.connect(ref), provider.connect(ref)]);
	assert.deepEqual([one.ok, two.ok], [true, true], JSON.stringify([one, two]));
	assert.deepEqual([...new Set(connects())], ["host:connect:1.1.1.1:22221"]);
	await one.value.close();
	await two.value.close();
	const again = await provider.connect(ref);
	assert.equal(again.ok, true, JSON.stringify(again));
	assert.equal(connects().at(-1), "host:connect:8.8.8.8:22221", "once none is held, the host is looked up again");
	await again.value.close();
	const before = connects().length;
	const refused = await provider.connect(ref);
	assert.deepEqual([refused.ok, refused.error?.message], [false, "not at a public address"]);
	assert.equal(connects().length, before, "adb was asked for no connection");
});

test("the provider stops its adb's server once no connection to any phone is left, and a connect meanwhile waits for the stop", async () => {
	const order = [];
	let finishStop;
	let stopping;
	const stopAsked = new Promise((resolve) => (stopping = resolve));
	const fake = fakePhoneHarness({ onServer: (service, stage) => void (stage === "before" && /^host:(dis)?connect:/.test(service) && order.push(service.split(":")[1])) });
	const stop = () => {
		order.push("stop");
		stopping();
		return new Promise((resolve) => {
			finishStop = () => {
				order.push("stopped");
				resolve();
			};
		});
	};
	const provider = await create({ apiKey: KEY, adb: { ...fake.adb, stop }, fetch: fake.fetch, now: fake.clock.now, sleep: fake.clock.sleep, phoned: PHONED_JAR });
	const phones = [];
	for (const requestId of ["adb-stop-1", "adb-stop-2"]) {
		const created = await provider.create({ image: "android", lifetimeMs: 60_000, network: "open" }, { requestId });
		assert.equal(created.ok, true, JSON.stringify(created));
		phones.push(created.value);
	}
	const [one, two] = [await provider.connect(phones[0]), await provider.connect(phones[1])];
	assert.deepEqual([one.ok, two.ok], [true, true]);
	await one.value.close();
	assert.deepEqual(order, ["connect", "connect", "disconnect"], "the other phone is still connected: no stop");

	const closing = two.value.close();
	await stopAsked;
	const reconnecting = provider.connect(phones[0]);
	// Every turn the connect could take without waiting: a macrotask runs after all of them.
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(order.slice(3), ["disconnect", "stop"], "the connect waits for the stop");
	finishStop();
	await closing;
	const again = await reconnecting;
	assert.equal(again.ok, true, JSON.stringify(again));
	assert.deepEqual(order.slice(5), ["stopped", "connect"]);

	const last = again.value.close();
	while (order.at(-1) !== "stop") await new Promise((resolve) => setImmediate(resolve));
	finishStop();
	await last;
	for (const ref of phones) await provider.release(ref, "delete");
});

/** A poisoned environment: each of these could send a spawned adb to another server or device than the provider's. */
const POISON = {
	ADB_SERVER_SOCKET: "tcp:203.0.113.7:5037",
	ANDROID_ADB_SERVER_SOCKET: "tcp:203.0.113.7:5037",
	ANDROID_ADB_SERVER_ADDRESS: "203.0.113.7",
	ANDROID_ADB_SERVER_PORT: "1",
	ANDROID_SERIAL: "another-device",
	ADB_VENDOR_KEYS: "/elsewhere",
};
/**
 * A stand-in adb that records the name of every variable it was given, then exits code. Each test hands the spawn an
 * environment of its own, so the record is exactly the cleaned input: nothing of the test runner's environment (CI sets
 * its own AGENTRUN_* names) reaches it, and the assertion reads none of it.
 */
function envRecorder(name, code = 0) {
	const log = join(dir, `${name}.log`);
	const script = join(dir, name);
	writeFileSync(script, `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(log)}, JSON.stringify(Object.keys(process.env).sort()));\nprocess.exit(${code});\n`);
	chmodSync(script, 0o755);
	return { script, names: () => JSON.parse(readFileSync(log, "utf8")) };
}
/** The names a spawned adb keeps of an input: those adb reads (ADB_ENV_NAMES), and nothing else. */
const kept = (input) => Object.keys(input).filter((name) => ADB_ENV_NAMES.includes(name)).sort();
/** Names no adb is given: a key-shaped one, and a setting adb never reads. */
const UNLISTED = { FOO_API_KEY: `not-a-secret-${"canary"}`, AGENTRUN_UNRELATED: "dropped" };

test("adbCli spawns adb with what adb reads of the environment it is given alone: no key, no other name, and no ADB_*, ANDROID_ADB_* or ANDROID_SERIAL variable", async () => {
	const adb = envRecorder("adb-env");
	const env = { ...POISON, ...UNLISTED, LANG: "C", ANDROID_HOME: "/opt/android-sdk" };
	const ran = await adbCli(adb.script, { env }).run(["-t", "1", "shell", "echo ok"], { timeoutMs: 10_000 });
	assert.equal(ran.ok, true, JSON.stringify(ran));
	assert.deepEqual(adb.names(), kept(env), "exactly what adb reads of the input");
	assert.deepEqual(kept(env), ["ANDROID_HOME", "LANG"]);
});

test("given no env, adbCli spawns adb with none of this process's environment", async () => {
	const adb = envRecorder("adb-no-env");
	const ran = await adbCli(adb.script).run(["-t", "1", "shell", "echo ok"], { timeoutMs: 10_000 });
	assert.equal(ran.ok, true, JSON.stringify(ran));
	assert.deepEqual(adb.names(), [], "no env: adb was started with this process's environment");
});

test("the provider, its adb given as a path, spawns that adb with what adb reads of the provider's env alone: never a key", async () => {
	// The adb exits 1 at start-server, so connect stops there, before any socket: no adb server is asked.
	const adb = envRecorder("adb-provider", 1);
	const fake = fakePhoneHarness();
	const env = { ...POISON, ...UNLISTED, LANG: "C", ANDROID_SDK_ROOT: "/opt/android-sdk" };
	const provider = await create({ apiKey: KEY, adb: adb.script, env, fetch: fake.fetch, now: fake.clock.now, sleep: fake.clock.sleep });
	const created = await provider.create({ image: "android", lifetimeMs: 60_000, network: "open" }, { requestId: "adb-provider" });
	assert.equal(created.ok, true, JSON.stringify(created));
	const connected = await provider.connect(created.value);
	assert.match(connected.error?.message ?? "", /adb start-server failed/);
	assert.deepEqual(adb.names(), ["ANDROID_SDK_ROOT", "LANG"], "the provider's adb gets exactly what adb reads of its env");
	await provider.release(created.value, "delete");
});

test("the conformance module's provider spawns adb with what adb reads of its environment alone: the API key, every adb variable and the module's own settings never reach adb", async () => {
	// The adb exits 1 at start-server, so connect stops there, before any socket: no adb server is asked.
	const adb = envRecorder("adb-conformance", 1);
	const fake = fakePhoneHarness();
	const env = {
		...POISON,
		...UNLISTED,
		LANG: "C",
		COMPUTER_PHONE_HARNESS_API_KEY: KEY,
		COMPUTER_PHONE_HARNESS_ADB: adb.script,
		COMPUTER_PHONE_HARNESS_LEDGER: join(dir, "conformance-ledger.json"),
		AGENTRUN_COMPUTER_LIVE_PHONE_HARNESS: "1",
	};
	const provider = await conformance.createProvider({ env, fetch: fake.fetch, now: fake.clock.now, sleep: fake.clock.sleep });
	const created = await provider.create({ image: "android", lifetimeMs: 60_000, network: "open" }, { requestId: "adb-conformance" });
	assert.equal(created.ok, true, JSON.stringify(created));
	const connected = await provider.connect(created.value);
	assert.equal(connected.ok, false);
	assert.match(connected.error.message, /adb start-server failed/);
	assert.deepEqual(adb.names(), ["LANG"], "what adb reads of the input alone: no adb variable, none of the module's own (the key among them), no other name");
	await provider.release(created.value, "delete");
});

test("the conformance module's adb option, given as a path, spawns that adb with the same names alone", async () => {
	// The module's environment holds every adb variable and its own settings, the key among them; adb comes as a path.
	const adb = envRecorder("adb-option", 1);
	const fake = fakePhoneHarness();
	const env = {
		...POISON,
		...UNLISTED,
		LANG: "C",
		COMPUTER_PHONE_HARNESS_API_KEY: KEY,
		COMPUTER_PHONE_HARNESS_LEDGER: join(dir, "option-ledger.json"),
		AGENTRUN_COMPUTER_LIVE_PHONE_HARNESS: "1",
	};
	const provider = await conformance.createProvider({ env, adb: adb.script, fetch: fake.fetch, now: fake.clock.now, sleep: fake.clock.sleep });
	const created = await provider.create({ image: "android", lifetimeMs: 60_000, network: "open" }, { requestId: "adb-option" });
	assert.equal(created.ok, true, JSON.stringify(created));
	const connected = await provider.connect(created.value);
	assert.match(connected.error?.message ?? "", /adb start-server failed/);
	assert.deepEqual(adb.names(), ["LANG"], "the path given as the adb option gets what adb reads of the input alone: no adb variable, not the key");
	await provider.release(created.value, "delete");
});

test("the conformance module's adb option, given as a transport, is used as it is", async () => {
	const fake = fakePhoneHarness();
	const env = { COMPUTER_PHONE_HARNESS_API_KEY: KEY, COMPUTER_PHONE_HARNESS_LEDGER: join(dir, "transport-ledger.json"), AGENTRUN_COMPUTER_LIVE_PHONE_HARNESS: "1" };
	const provider = await conformance.createProvider({ env, adb: fake.adb, fetch: fake.fetch, now: fake.clock.now, sleep: fake.clock.sleep, phoned: PHONED_JAR });
	const created = await provider.create({ image: "android", lifetimeMs: 60_000, network: "open" }, { requestId: "adb-transport" });
	assert.equal(created.ok, true, JSON.stringify(created));
	const connected = await provider.connect(created.value);
	assert.equal(connected.ok, true, JSON.stringify(connected));
	assert.equal(fake.running().length, 1, "the given transport started phoned too");
	assert.ok(fake.serverCalls().some((call) => call.startsWith("host:connect:")), "the given transport carried the connect");
	await connected.value.close();
	await provider.release(created.value, "delete");
});
