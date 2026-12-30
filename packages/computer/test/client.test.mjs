// DaemonClient's framing against an in-memory pair of streams: no daemon, no Docker.
import assert from "node:assert/strict";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { PassThrough } from "node:stream";
import test from "node:test";
import { CANCEL_METHOD, DaemonClient, MAX_LINE_BYTES, UNASKED_BYTES, UNASKED_LINES, UnaskedRecord } from "../dist/index.js";

/** A fake daemon's end: the lines the client wrote, one at a time, and a way to answer. */
function pair() {
	const toDaemon = new PassThrough();
	const fromDaemon = new PassThrough();
	const client = new DaemonClient({ readable: fromDaemon, writable: toDaemon });
	let buffered = "";
	const lines = [];
	const waiters = [];
	toDaemon.on("data", (chunk) => {
		buffered += chunk.toString("utf8");
		let at;
		while ((at = buffered.indexOf("\n")) >= 0) {
			const line = JSON.parse(buffered.slice(0, at));
			buffered = buffered.slice(at + 1);
			const waiter = waiters.shift();
			if (waiter) waiter(line);
			else lines.push(line);
		}
	});
	const next = () =>
		lines.length > 0
			? Promise.resolve(lines.shift())
			: new Promise((resolve, reject) => {
					const timer = setTimeout(() => reject(new Error("the client wrote no line within 2 s")), 2000);
					waiters.push((line) => {
						clearTimeout(timer);
						resolve(line);
					});
				});
	const send = (message) => fromDaemon.write(`${JSON.stringify(message)}\n`);
	return { client, next, send, fromDaemon, toDaemon, written: () => lines.length };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("a request is one JSON-RPC 2.0 line with a numeric id", async () => {
	const { client, next, send } = pair();
	const pending = client.call("hello", { client: "test" });
	const request = await next();
	assert.equal(request.jsonrpc, "2.0");
	assert.equal(typeof request.id, "number");
	assert.equal(request.method, "hello");
	assert.deepEqual(request.params, { client: "test" });
	send({ jsonrpc: "2.0", id: request.id, result: { version: "1", os: "linux", kind: "linux", arch: "amd64", groups: ["exec"] } });
	assert.deepEqual(await pending, { ok: true, value: { version: "1", os: "linux", kind: "linux", arch: "amd64", groups: ["exec"] } });
	client.close();
});

test("takeHolder sends holder.take, and tells a later holder (refused) from a daemon older than holders (unsupported)", async () => {
	const { client, next, send } = pair();
	const take = async (reply) => {
		const pending = client.takeHolder(7);
		const request = await next();
		assert.deepEqual([request.method, request.params], ["holder.take", { holder: 7 }]);
		send({ jsonrpc: "2.0", id: request.id, ...reply });
		return pending;
	};
	assert.deepEqual(await take({ result: { holder: 7 } }), { ok: true, value: { holder: 7 } });
	const later = await take({ error: { code: -32000, message: "a later holder has this computer", data: { kind: "refused" } } });
	assert.deepEqual(later, { ok: false, error: { code: "refused", message: "a later holder has this computer" } });
	// What every daemon made before holders answers a method it does not have.
	const older = await take({ error: { code: -32601, message: 'this daemon has no method "holder.take"', data: { kind: "unsupported" } } });
	assert.equal(older.error.code, "unsupported");
	client.close();
});

test("a reply split across chunks resolves its call", async () => {
	const { client, next, fromDaemon } = pair();
	const pending = client.call("ping", {});
	const { id } = await next();
	const line = `${JSON.stringify({ jsonrpc: "2.0", id, result: {} })}\n`;
	fromDaemon.write(line.slice(0, 5));
	await tick();
	fromDaemon.write(line.slice(5, 17));
	await tick();
	fromDaemon.write(line.slice(17));
	assert.deepEqual(await pending, { ok: true, value: {} });
	client.close();
});

test("two replies in one chunk, out of order, each reach their own call", async () => {
	const { client, next, fromDaemon } = pair();
	const first = client.call("exec.run", { argv: ["sleep", "1"], timeoutMs: 5000 });
	const second = client.call("ping", {});
	const a = await next();
	const b = await next();
	assert.notEqual(a.id, b.id);
	const result = { exitCode: 0, stdout: "", stderr: "", timedOut: false, truncated: false };
	fromDaemon.write(`${JSON.stringify({ jsonrpc: "2.0", id: b.id, result: {} })}\n${JSON.stringify({ jsonrpc: "2.0", id: a.id, result })}\n`);
	assert.deepEqual(await second, { ok: true, value: {} });
	assert.deepEqual(await first, { ok: true, value: result });
	client.close();
});

test("an abort sends $/cancelRequest for that id and returns aborted", async () => {
	const { client, next } = pair();
	const controller = new AbortController();
	const pending = client.call("exec.run", { argv: ["sleep", "60"], timeoutMs: 60_000 }, { signal: controller.signal });
	const request = await next();
	controller.abort();
	const result = await pending;
	assert.equal(result.ok, false);
	assert.equal(result.error.code, "aborted");
	const cancel = await next();
	assert.equal(CANCEL_METHOD, "$/cancelRequest");
	assert.deepEqual(cancel, { jsonrpc: "2.0", method: CANCEL_METHOD, params: { id: request.id } });
	assert.equal("id" in cancel, false, "a cancel is a notification");
	client.close();
});

test("the daemon's answer to a call given up is told once, as `late`; an answer in time is not, and nothing is where the stream ends first", async () => {
	const { client, next, send } = pair();
	const told = [];
	const late = (answer) => told.push(answer);
	const controller = new AbortController();
	const pending = client.call("exec.run", { argv: ["sleep", "60"], timeoutMs: 60_000 }, { signal: controller.signal, late });
	const request = await next();
	controller.abort();
	assert.equal((await pending).error.code, "aborted");
	await next();
	assert.deepEqual(told, [], "cancelled, and not ended yet");
	const ended = { jsonrpc: "2.0", id: request.id, error: { code: -32800, message: "exec.run was cancelled; the program and everything it started were ended", data: { kind: "aborted" } } };
	send(ended);
	send(ended);
	const quick = client.call("exec.run", { argv: ["true"], timeoutMs: 60_000 }, { late });
	send({ jsonrpc: "2.0", id: (await next()).id, result: { exitCode: 0, stdout: "", stderr: "", timedOut: false, truncated: false } });
	assert.equal((await quick).ok, true);
	assert.deepEqual(told, [{ ok: false, error: { code: "aborted", message: ended.error.message } }]);
	const last = new AbortController();
	const cut = client.call("exec.run", { argv: ["sleep", "60"], timeoutMs: 60_000 }, { signal: last.signal, late });
	last.abort();
	await cut;
	client.close();
	await tick();
	assert.equal(told.length, 1);
});

test("a call whose params carry timeoutMs ends at that bound and the answer's slack when no answer comes: timeout, a cancel sent; a call with none waits", async (t) => {
	const { client, next, send } = pair();
	const ANSWER_SLACK_MS = 5_000;
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let answered;
	client.call("exec.run", { argv: ["sleep", "60"], timeoutMs: 2_000 }).then((result) => (answered = result));
	let pinged;
	client.call("ping", {}).then((result) => (pinged = result));
	const request = await next();
	const ping = await next();
	t.mock.timers.tick(2_000 + ANSWER_SLACK_MS - 1);
	await tick();
	assert.equal(answered, undefined, "not yet: the daemon may still answer its own timeout");
	t.mock.timers.tick(1);
	await tick();
	assert.deepEqual(answered, { ok: false, error: { code: "timeout", message: "exec.run had no answer within 7 s (its own timeout of 2 s, and 5 s for the answer to come)" } });
	assert.deepEqual(await next(), { jsonrpc: "2.0", method: CANCEL_METHOD, params: { id: request.id } });
	// A late answer to it is dropped; the call with no timeoutMs still waits, and its answer still reaches it.
	send({ jsonrpc: "2.0", id: request.id, result: { exitCode: 0, stdout: "", stderr: "", timedOut: true, truncated: false } });
	t.mock.timers.tick(600_000);
	await tick();
	assert.equal(pinged, undefined);
	send({ jsonrpc: "2.0", id: ping.id, result: {} });
	await tick();
	assert.deepEqual(pinged, { ok: true, value: {} });
	client.close();
	assert.equal((await import("../dist/client.js")).ANSWER_SLACK_MS, ANSWER_SLACK_MS, "the slack a daemon has to answer a call's own timeout");
});

test("a signal aborted before the call sends nothing", async () => {
	const { client, written } = pair();
	const result = await client.call("ping", {}, { signal: AbortSignal.abort() });
	assert.equal(result.ok, false);
	assert.equal(result.error.code, "aborted");
	await tick();
	assert.equal(written(), 0);
	client.close();
});

test("a daemon error keeps its kind as the code", async () => {
	const { client, next, send } = pair();
	const denied = client.call("exec.run", { argv: ["id"], user: "nobody", timeoutMs: 1000 });
	send({ jsonrpc: "2.0", id: (await next()).id, error: { code: -32000, message: "cannot switch users", data: { kind: "denied" } } });
	assert.deepEqual(await denied, { ok: false, error: { code: "denied", message: "cannot switch users" } });
	const unknown = client.call("ping", {});
	send({ jsonrpc: "2.0", id: (await next()).id, error: { code: -32601, message: "no such method" } });
	assert.deepEqual(await unknown, { ok: false, error: { code: "unsupported", message: "no such method" } });
	client.close();
});

test("a request over 1 MiB is refused and nothing is written", async () => {
	const { client, written } = pair();
	const result = await client.call("exec.run", { argv: ["echo", "x".repeat(MAX_LINE_BYTES)], timeoutMs: 1000 });
	assert.equal(result.ok, false);
	assert.equal(result.error.code, "limit");
	await tick();
	assert.equal(written(), 0);
	client.close();
});

test("a line over 1 MiB from the daemon ends the client and fails what is pending", async () => {
	const { client, next, fromDaemon } = pair();
	const pending = client.call("ping", {});
	await next();
	fromDaemon.write(Buffer.alloc(MAX_LINE_BYTES + 10, 0x61));
	const result = await pending;
	assert.equal(result.ok, false);
	assert.equal(result.error.code, "gone");
	assert.match(result.error.message, /1 MiB/);
	const later = await client.call("ping", {});
	assert.equal(later.ok, false);
	assert.equal(later.error.code, "gone");
});

test("the end of the stream fails pending calls, and later ones, with gone", async () => {
	const { client, next, fromDaemon } = pair();
	const pending = client.call("exec.run", { argv: ["sleep", "60"], timeoutMs: 60_000 });
	await next();
	fromDaemon.end();
	const result = await pending;
	assert.equal(result.ok, false);
	assert.equal(result.error.code, "gone");
	const later = await client.call("ping", {});
	assert.equal(later.ok, false);
	assert.equal(later.error.code, "gone");
});

test("close() fails pending calls with gone", async () => {
	const { client, next } = pair();
	const pending = client.call("ping", {});
	await next();
	client.close();
	const result = await pending;
	assert.equal(result.ok, false);
	assert.equal(result.error.code, "gone");
});

test("an unanswered Wasm request times out once without changing the wire parameters", async (t) => {
	const { client, next } = pair();
	t.after(() => client.close());
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let reply;
	const params = { module: "AGFzbQEAAAA=" };
	client.call("wasm.run", params).then(result => { reply = result; });
	const request = await next();
	assert.deepEqual(request.params, params);
	t.mock.timers.tick(30_000);
	await tick();
	assert.equal(reply?.error?.code, "timeout");
	assert.deepEqual(await next(), { jsonrpc: "2.0", method: CANCEL_METHOD, params: { id: request.id } });
});

const UNASKED = "the computer sent lines nobody asked for, so its connection was ended";
/** What each kind of line that answers no call is, `n` of them in one piece. */
const FLOODS = {
	"empty lines": (n) => "\n".repeat(n),
	"objects with no id": (n) => "{}\n".repeat(n),
	"lines that are not JSON": (n) => "no\n".repeat(n),
	"answers with id null": (n) => `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "no" } })}\n`.repeat(n),
	"answers to an id never asked for": (n) => `${JSON.stringify({ jsonrpc: "2.0", id: 9_999_999, result: {} })}\n`.repeat(n),
};

test("a connection takes UNASKED_LINES lines nobody asked for, of any kind, and still answers; one more ends it, in words of its own", async () => {
	for (const [kind, lines] of Object.entries(FLOODS)) {
		const { client, next, send, fromDaemon } = pair();
		fromDaemon.write(lines(UNASKED_LINES));
		const fine = client.call("ping", {});
		send({ jsonrpc: "2.0", id: (await next()).id, result: {} });
		assert.deepEqual(await fine, { ok: true, value: {} }, kind);
		assert.equal(client.unasked, false, kind);
		const pending = client.call("ping", {});
		await next();
		fromDaemon.write(lines(1));
		const why = { code: "gone", message: UNASKED, unasked: true, unaskedSent: { lines: UNASKED_LINES + 1, bytes: Buffer.byteLength(lines(UNASKED_LINES + 1)) - UNASKED_LINES - 1 } };
		assert.deepEqual(await pending, { ok: false, error: why }, kind);
		assert.deepEqual(await client.call("ping", {}), { ok: false, error: { ...why, goneReason: "not_connected" } }, kind);
		assert.equal(client.unasked, true, kind);
		assert.equal(fromDaemon.destroyed, true, `${kind}: nothing more is read`);
	}
});

test("a burst of empty lines, or of objects with no id, holds the process no longer than its first thousand take", async () => {
	for (const line of ["\n", "{}\n"]) {
		const { client, fromDaemon } = pair();
		const burst = Buffer.from(line.repeat(Math.ceil((2 * 1024 * 1024) / line.length)));
		const began = performance.now();
		fromDaemon.write(burst);
		await tick();
		const took = performance.now() - began;
		assert.equal(client.unasked, true, JSON.stringify(line));
		assert.ok(took < 1_000, `${JSON.stringify(line)}: ${took} ms`);
	}
});

test("lines nobody asked for end the connection by their bytes too, long before a thousand", async () => {
	const { client, fromDaemon } = pair();
	const line = `${"x".repeat(MAX_LINE_BYTES)}\n`;
	for (let sent = 0; sent < UNASKED_BYTES; sent += MAX_LINE_BYTES) {
		assert.equal(client.unasked, false, `${sent} bytes`);
		fromDaemon.write(line);
		await tick();
	}
	assert.equal(client.unasked, false, "exactly the limit");
	fromDaemon.write("x\n");
	await tick();
	assert.equal(client.unasked, true);
});

test("the late answers to calls given up are never counted, however many and large, and each is taken once", async () => {
	const { client, next, fromDaemon } = pair();
	const ids = [];
	for (let n = 0; n < UNASKED_LINES + 200; n++) {
		const stop = new AbortController();
		const given = client.call("ping", {}, { signal: stop.signal });
		ids.push((await next()).id);
		stop.abort();
		assert.equal((await given).error.code, "aborted");
		await next();
	}
	const answer = (id, png) => `${JSON.stringify({ jsonrpc: "2.0", id, result: { png } })}\n`;
	// Eight screenshots of nearly 1 MiB, and an answer to each of the others.
	for (const [n, id] of ids.entries()) fromDaemon.write(answer(id, n < 8 ? "p".repeat(1_000_000) : ""));
	await tick();
	assert.equal(client.unasked, false);
	const fine = client.call("ping", {});
	fromDaemon.write(answer((await next()).id, ""));
	assert.equal((await fine).ok, true);
	// The same ids a second time answer nothing.
	fromDaemon.write(ids.slice(0, UNASKED_LINES + 1).map((id) => answer(id, "")).join(""));
	await tick();
	assert.equal(client.unasked, true);
});

test("a connection that ends by itself says how many lines nobody asked for it had brought, and nothing when it brought none", async () => {
	for (const lines of [0, 900]) {
		const { client, fromDaemon } = pair();
		fromDaemon.write("{}\n".repeat(lines));
		fromDaemon.end();
		await tick();
		const { error } = await client.call("ping", {});
		assert.deepEqual([error.unasked, error.unaskedSent], [undefined, lines === 0 ? undefined : { lines, bytes: 2 * lines }]);
	}
});

test("a computer's connections are over after two that were ended for it, or once the lines of all come to twice either limit; one counts once", () => {
	const said = (lines, bytes = 0, unasked) => ({ code: "gone", message: "", ...(unasked ? { unasked } : {}), unaskedSent: { lines, bytes } });
	const over = (...errors) => {
		const record = new UnaskedRecord();
		const connections = {};
		for (const [on, error] of errors) record.note((connections[on] ??= {}), error);
		return record.over;
	};
	const none = { code: "gone", message: "" };
	assert.equal(over(["a", none], ["b", none], ["c", none], ["d", none]), false);
	assert.equal(over(["a", said(900)], ["b", said(900)]), false);
	assert.equal(over(["a", said(900)], ["b", said(900)], ["c", said(900)]), true);
	assert.equal(over(["a", said(900)], ["a", said(900)], ["a", said(900)]), false, "one connection, three calls");
	assert.equal(over(["a", said(1, UNASKED_BYTES)], ["b", said(1, UNASKED_BYTES)]), false);
	assert.equal(over(["a", said(1, UNASKED_BYTES)], ["b", said(1, UNASKED_BYTES)], ["c", said(1, 1)]), true);
	assert.equal(over(["a", said(1_001, 0, true)]), false);
	assert.equal(over(["a", said(1_001, 0, true)], ["b", { ...none, unasked: true }]), true);
});

test("fifty connections that each hang up on one line nobody asked for and an unfinished 1 MiB leave nothing held, and count by those bytes", async () => {
	setFlagsFromString("--expose_gc");
	const gc = runInNewContext("gc");
	const held = async () => {
		for (let n = 0; n < 3; n++) (await tick(), gc());
		const { arrayBuffers, heapUsed } = process.memoryUsage();
		return arrayBuffers + heapUsed;
	};
	const record = new UnaskedRecord();
	const clients = [];
	const piece = Buffer.alloc(MAX_LINE_BYTES - 1, "x");
	const before = await held();
	let last = 0;
	for (let n = 1; n <= 50; n++) {
		const { client, fromDaemon } = pair();
		fromDaemon.write("{}\n");
		fromDaemon.write(piece);
		fromDaemon.end();
		await tick();
		const { error } = await client.call("ping", {});
		assert.deepEqual(error.unaskedSent, { lines: 1, bytes: 2 + piece.length });
		assert.equal(error.unasked, undefined);
		record.note(client, error);
		if (!record.over) last = n;
		clients.push(client);
	}
	const took = (await held()) - before;
	assert.ok(took < 4 * 1024 * 1024, `${took} bytes held with the clients`);
	assert.equal(last, 7, "over at the eighth: 8 MiB");
	const gone = clients.splice(0).map((client) => new WeakRef(client));
	await held();
	assert.ok(gone.filter((one) => one.deref() !== undefined).length <= 1, "the record keeps no connection");
	assert.equal(record.over, true);
});

test("a line that comes byte by byte is read whole, up to the limit, and takes no more memory than twice its size", async () => {
	const { client, next, fromDaemon } = pair();
	const pending = client.call("ping", {});
	const text = JSON.stringify({ jsonrpc: "2.0", id: (await next()).id, result: { said: "é✓".repeat(5_000) } });
	for (const byte of Buffer.from(`${text}\n`)) fromDaemon.write(Buffer.from([byte]));
	assert.equal((await pending).value.said, "é✓".repeat(5_000));
	const flood = pair();
	const before = process.memoryUsage().arrayBuffers + process.memoryUsage().heapUsed;
	const one = Buffer.from("x");
	for (let n = 0; n < MAX_LINE_BYTES; n++) flood.fromDaemon.emit("data", one);
	const took = process.memoryUsage().arrayBuffers + process.memoryUsage().heapUsed - before;
	assert.equal(flood.client.unasked, false);
	assert.ok(took < 32 * 1024 * 1024, `${took} bytes`);
	flood.fromDaemon.emit("data", one);
	assert.equal(flood.client.unasked, true, "one byte over the limit");
});
