// The script that ends what programs left running, against a real computerd on this host: its init in a user and a pid
// namespace of its own, so the script finds no program but the test's. Skipped, in words, where the host has no
// dist/computerd-linux-<arch> (npm run build:daemon) or refuses those; docker/end-left.docker.test.mjs runs the same cases in
// a Docker computer.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { after, before, describe, it, test } from "node:test";
import { fileURLToPath } from "node:url";
import { DaemonClient, END_LEFT } from "../dist/index.js";
import { computerdListening } from "./computerd-listening.mjs";
import { CASES } from "./end-left-cases.mjs";

const ARCH = { x64: "amd64", arm64: "arm64" }[process.arch];
const DAEMON = fileURLToPath(new URL(`../dist/computerd-linux-${ARCH}`, import.meta.url));
const APART = ["-Urpf", "--mount-proc"];
const apart = spawnSync("unshare", [...APART, "unshare", "-n", "true"]).status === 0;
const skip = !existsSync(DAEMON) ? `needs ${DAEMON}: npm run build:daemon` : !apart ? "needs a user and a pid namespace (unshare -Urpf), which this host refuses" : false;

test("run by no program of a computer's, the script says so and ends nothing", () => {
	assert.equal(spawnSync("/bin/sh", ["-c", END_LEFT]).status, 2);
});

describe("what programs left running is ended, against computerd in namespaces of its own", { skip }, () => {
	const dir = mkdtempSync(join(tmpdir(), "computer-end-left-"));
	const socket = join(dir, "computerd.sock");
	let init;
	let stream;
	let client;
	let stderr = "";

	before(async () => {
		init = spawn("unshare", [...APART, "--kill-child", DAEMON, "init", "--deadline", new Date(Date.now() + 10 * 60_000).toISOString()], { env: { PATH: process.env.PATH, AGENTRUN_COMPUTERD_SOCKET: socket }, stdio: ["ignore", "ignore", "pipe"] });
		init.stderr.on("data", (chunk) => (stderr += chunk));
		await computerdListening(socket, init, () => stderr);
		stream = connect(socket);
		await new Promise((resolve, reject) => stream.once("connect", resolve).once("error", reject));
		client = new DaemonClient({ readable: stream, writable: stream });
	});

	after(async () => {
		stream?.destroy();
		if (init && init.exitCode === null) {
			const ended = new Promise((resolve) => init.once("exit", resolve));
			init.kill("SIGKILL");
			await ended;
		}
		rmSync(dir, { recursive: true, force: true });
	});

	for (const { name, run } of CASES) it(name, () => run(client));
});
