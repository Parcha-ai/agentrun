// How far a mounted computer is from its files (mount-archil.ts MOUNT_DISTANCE and mountDistance): the script run by this
// machine's bash over made-up connection tables, against a stand-in listener on loopback, and what the caller of it
// answers. Nothing reaches the network.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const { MOUNT_DISTANCE, mountDistance } = await import("../dist/mount-archil.js");

const dir = mkdtempSync(join(tmpdir(), "computer-distance-"));
test.after(() => rmSync(dir, { recursive: true, force: true }));

// The stand-in's address, as a little-endian machine's /proc/net/tcp and tcp6 hold it.
const HOST = "127.0.0.1";
const V4 = "0100007F";
const MAPPED = `0000000000000000FFFF0000${V4}`;
const hex = (port) => port.toString(16).toUpperCase().padStart(4, "0");
const row = (address, port, { state = "01", uid = 0 } = {}) => `   0: ${address}:C001 ${address}:${hex(port)} ${state} 00000000:00000000 00:00000000 00000000  ${String(uid).padStart(4)}        0 4242 1 0000000000000000`;
const HEAD = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
let tables = 0;
const table = (...rows) => {
	const path = join(dir, `tcp${++tables}`);
	writeFileSync(path, `${[HEAD, ...rows].join("\n")}\n`);
	return path;
};
const run = (...paths) =>
	new Promise((resolve) => {
		const child = spawn("bash", ["-c", MOUNT_DISTANCE, "bash", ...paths]);
		let output = "";
		child.stdout.on("data", (data) => (output += data));
		child.stderr.on("data", (data) => (output += data));
		child.on("close", (status) => resolve({ status, output }));
	});
// The script runs in a Linux computer alone: it needs bash 5 (EPOCHREALTIME) and /dev/tcp.
const LINUX = { skip: process.platform !== "linux" };
/** A stand-in on loopback at `port`, counting what connects. */
async function standIn(t, port) {
	const seen = { connects: 0 };
	const server = createServer((socket) => {
		seen.connects += 1;
		socket.on("error", () => {});
		socket.destroy();
	});
	await new Promise((resolve, reject) => server.once("error", reject).listen(port, HOST, resolve));
	t.after(() => new Promise((resolve) => server.close(resolve)));
	return seen;
}

test("three connects to the file server the client is connected to, the answer whole ms and nothing of the address", LINUX, async (t) => {
	const seen = await standIn(t, 32050);
	// The mount endpoint's row first, with nothing listening there: the file server's is the one measured.
	for (const paths of [[table(row(V4, 8100), row(V4, 32050))], [table(), table(row(MAPPED, 32050))]]) {
		const ran = await run(...paths);
		assert.equal(ran.status, 0, ran.output);
		assert.match(ran.output, /^ms=\d+\n$/);
	}
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(seen.connects, 6);
});

test("no connection of root's to Archil's ports is no_connection, and a refused connect is refused, with no address said", LINUX, async () => {
	for (const rows of [[], [row(V4, 32050, { uid: 2510 })], [row(V4, 32050, { state: "06" })], [row(V4, 443)]]) {
		assert.deepEqual(await run(table(...rows), join(dir, "absent")), { status: 0, output: "why=no_connection\n" });
	}
	// Nothing listens at the mount endpoint's port here.
	assert.deepEqual(await run(table(row(V4, 8100))), { status: 0, output: "why=refused\n" });
});

test("mountDistance reads the script's one word, bounds it, and measures nothing through an egress gateway", async () => {
	const asked = [];
	const root = (answer) => ({ run: async (argv, options) => (asked.push({ argv, options }), answer()) });
	const said = (exitCode, output) => root(() => ({ ok: true, value: { exitCode, output } }));
	assert.deepEqual(await mountDistance(said(0, "ms=12\n")), { ms: 12 });
	assert.deepEqual(asked[0].argv.slice(0, 4), ["timeout", "-s", "KILL", "3"]);
	assert.equal(asked[0].options.timeoutMs, 3_000);
	assert.deepEqual(await mountDistance(said(0, "why=refused\n")), { why: "refused" });
	assert.deepEqual(await mountDistance(said(137, "")), { why: "timeout" });
	assert.deepEqual(await mountDistance(said(127, "timeout: not found")), { why: "no_connection" });
	assert.deepEqual(await mountDistance(root(() => ({ ok: false, error: { code: "timeout", message: `connect ${HOST}` } }))), { why: "timeout" });
	assert.deepEqual(await mountDistance(root(() => Promise.reject(new Error(`connect ${HOST}`)))), { why: "no_connection" });
	// A computer let go while it is measured: its own word, however its root channel answers from then on.
	for (const code of ["gone", "not_found"]) assert.deepEqual(await mountDistance(root(() => ({ ok: false, error: { code, message: "no machine" } }))), { why: "ended" });
	const letGo = new AbortController();
	assert.deepEqual(await mountDistance(root(() => (letGo.abort(), { ok: true, value: { exitCode: 0, output: "why=no_connection\n" } })), { ended: letGo.signal }), { why: "ended" });
	asked.length = 0;
	assert.deepEqual(await mountDistance(said(0, "ms=1\n"), { egress: { gateway: "192.0.2.40", mountLane: 18100, dataLane: 42050 } }), { why: "no_connection" });
	assert.equal(asked.length, 0);
});
