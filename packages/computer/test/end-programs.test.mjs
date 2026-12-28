// endPrograms against a real computerd on this host: init in user and process namespaces of its own (unshare), so no
// process outside them is seen or signalled. Skipped, in words, as sync-folder.test.mjs is.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DaemonClient, endPrograms } from "../dist/index.js";
import { computerdListening } from "./computerd-listening.mjs";

const ARCH = { x64: "amd64", arm64: "arm64" }[process.arch];
const DAEMON = fileURLToPath(new URL(`../dist/computerd-linux-${ARCH}`, import.meta.url));
const APART = ["-Ur", "--pid", "--fork", "--kill-child", "--mount-proc"];
const apart = spawnSync("unshare", [...APART, "true"]).status === 0;
const skip = !existsSync(DAEMON) ? `needs ${DAEMON}: npm run build:daemon` : !apart ? "needs user and process namespaces (unshare), which this host refuses" : false;

/** `inits` computerds in one process namespace, each with a client. */
async function computers(t, inits = 1) {
	const dir = mkdtempSync(join(tmpdir(), "computer-end-programs-"));
	const deadline = new Date(Date.now() + 5 * 60_000).toISOString();
	const sockets = Array.from({ length: inits }, (_, n) => join(dir, `computerd-${n}.sock`));
	const script = 'daemon=$1; deadline=$2; shift 2; for s in "$@"; do AGENTRUN_COMPUTERD_SOCKET="$s" "$daemon" init --deadline "$deadline" & done; wait';
	const box = spawn("unshare", [...APART, "sh", "-c", script, "sh", DAEMON, deadline, ...sockets], { env: { PATH: process.env.PATH }, stdio: ["ignore", "ignore", "pipe"] });
	let stderr = "";
	box.stderr.on("data", (chunk) => (stderr += chunk));
	const streams = [];
	t.after(async () => {
		for (const stream of streams) stream.destroy();
		if (box.exitCode === null && box.signalCode === null) {
			const ended = new Promise((resolve) => box.once("exit", resolve));
			box.kill("SIGKILL");
			await ended;
		}
		rmSync(dir, { recursive: true, force: true });
	});
	const clients = [];
	for (const socket of sockets) {
		await computerdListening(socket, box, () => stderr);
		const stream = connect(socket);
		await new Promise((resolve, reject) => stream.once("connect", resolve).once("error", reject));
		streams.push(stream);
		clients.push(new DaemonClient({ readable: stream, writable: stream }));
	}
	return { dir, clients };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const read = (path) => (existsSync(path) ? readFileSync(path, "utf8") : "");
/** `path` still grows: a program appending to it is alive. */
async function grows(path) {
	const before = read(path).length;
	await wait(700);
	return read(path).length > before;
}
async function until(what, says) {
	const end = Date.now() + 20_000;
	while (!(await what())) assert.ok(Date.now() < end, says);
}
const start = async (client, script) => {
	const started = await client.call("process.start", { argv: ["sh", "-c", script], waitGroup: true, orphans: "keep" });
	assert.ok(started.ok, JSON.stringify(started));
};
const ticking = (path) => `while :; do echo x >>${path}; sleep 0.1; done`;

test("endPrograms: a program that keeps writing, one in a session of its own and one that ignores TERM are gone, one that takes TERM writes its last word, and the computer still answers", { skip, timeout: 90_000 }, async (t) => {
	const { dir, clients: [client] } = await computers(t);
	const [writes, detached, deaf, polite] = ["writes", "detached", "deaf", "polite"].map((name) => join(dir, name));
	await start(client, ticking(writes));
	await start(client, `setsid sh -c '${ticking(detached)}' </dev/null >/dev/null 2>&1 &`);
	await start(client, `trap '' TERM; ${ticking(deaf)}`);
	await start(client, `trap 'echo closed >>${polite}; exit 0' TERM; ${ticking(polite)}`);
	for (const path of [writes, detached, deaf, polite]) await until(() => read(path).length > 0, `${path} never began`);
	const ended = await endPrograms(client);
	assert.deepEqual(ended, { ok: true, value: undefined });
	for (const path of [writes, detached, deaf, polite]) assert.equal(await grows(path), false, `${path} is still written`);
	assert.match(read(polite), /closed\n$/, "it could close its file");
	assert.equal((await client.call("ping", {})).ok, true);
	const next = await client.call("exec.run", { argv: ["sh", "-c", "echo on"], timeoutMs: 10_000 });
	assert.equal(next.ok && next.value.exitCode, 0, `a command after it runs: ${JSON.stringify(next)}`);
	assert.deepEqual(await endPrograms(client), { ok: true, value: undefined }, "with nothing left, it is done at once");
});

test("endPrograms: another computer's programs, seen from this one, go on", { skip, timeout: 90_000 }, async (t) => {
	const { dir, clients: [mine, other] } = await computers(t, 2);
	const [here, there] = [join(dir, "here"), join(dir, "there")];
	await start(mine, ticking(here));
	await start(other, ticking(there));
	for (const path of [here, there]) await until(() => read(path).length > 0, `${path} never began`);
	assert.equal((await endPrograms(mine)).ok, true);
	assert.equal(await grows(here), false);
	assert.equal(await grows(there), true);
});
