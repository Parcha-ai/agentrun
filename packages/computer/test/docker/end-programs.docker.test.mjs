// END_PROGRAMS on real processes: a root container standing in for a sandbox, computerd's init started in it as a
// provider starts it (childCommands, as 2510:2510 in a network of its own), and the script run as root through docker
// exec, the stand-in's own exec. Every program is ended, one that left its session, its group and its parent too, and one
// that starts another and ends, again and again, and root's own go on. The process list is read late there, so no look
// shows that one and only the kill reaches it; with BusyBox's setpriv, which cannot become a user, the script says so and is never "none left". AGENTRUN_COMPUTER_LIVE_DOCKER=1 only;
// needs `npm run build` and `npm run build:daemon`, and debian:bookworm-slim (dash, mawk) and alpine:3.20 (BusyBox)
// pulled. Each container is named computer-ends-<hex> and removed by that name.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { after, describe, it } from "node:test";
import "./teardown.mjs";
import { DaemonClient } from "../../dist/index.js";
import { childCommands } from "../../dist/hosted/scripts.js";
import { endPrograms } from "../../dist/mount-archil.js";
import { daemonUpload } from "./upload.mjs";

const LIVE = process.env.AGENTRUN_COMPUTER_LIVE_DOCKER === "1";
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8" });
const STAGING = "/tmp/agentrun-computerd-0123456789abcdef";
const DAEMON = "/opt/agentrun/computerd";

describe("the tool user's programs ended as root", { skip: LIVE ? false : "set AGENTRUN_COMPUTER_LIVE_DOCKER=1 to run on real Docker" }, () => {
	const names = [];
	const children = [];
	after(() => {
		for (const child of children) child.kill("SIGKILL");
		for (const name of names) spawnSync("docker", ["rm", "--force", name], { stdio: "ignore" });
	});

	async function connected(name, bridge) {
		const until = Date.now() + 30_000;
		for (;;) {
			const child = spawn("docker", ["exec", "-i", name, ...bridge], { stdio: ["pipe", "pipe", "pipe"] });
			children.push(child);
			const client = new DaemonClient({ readable: child.stdout, writable: child.stdin });
			const hello = await client.call("hello", { client: "end-programs test" }, { signal: AbortSignal.timeout(10_000) });
			if (hello.ok) return client;
			client.close();
			child.kill("SIGKILL");
			if (Date.now() > until) assert.fail(`init in ${name} did not answer hello within 30 s: ${JSON.stringify(hello)}`);
			await sleep(300);
		}
	}

	/** The root channel a provider has: argv as root, its exit code and both streams. */
	const rootOf = (name) => ({
		run: async (argv, { timeoutMs }) => {
			const ran = spawnSync("docker", ["exec", name, ...argv], { encoding: "utf8", timeout: timeoutMs });
			return { ok: true, value: { exitCode: ran.status ?? -1, output: `${ran.stdout}${ran.stderr}` } };
		},
	});

	/** The pids of 2510's live processes, by the program each runs. */
	const theirs = (name) =>
		docker("exec", name, "sh", "-c", `for d in /proc/[0-9]*; do awk '$1 == "State:" { s = $2 } $1 == "Uid:" { exit !($2 == 2510 && s != "Z") }' "$d/status" 2>/dev/null && echo "\${d#/proc/} $(tr '\\0' ' ' < "$d/cmdline" 2>/dev/null)"; done; :`).trim().split("\n").filter(Boolean);

	for (const image of ["debian:bookworm-slim", "alpine:3.20"]) {
		const becomes = image.startsWith("debian");
		it(`${image}: ${becomes ? "a program that writes a line every 0.1 s writes none after it, nor does one that left its session or starts others" : "where no kill can be sent as the user, it says so"}`, async (t) => {
			const name = `computer-ends-${randomBytes(6).toString("hex")}`;
			names.push(name);
			const { file } = await daemonUpload();
			docker("run", "--detach", "--name", name, "--pids-limit", "400", "--cap-add", "SYS_ADMIN", "--cap-add", "NET_ADMIN", image, "sleep", "600");
			docker("cp", file, `${name}:${STAGING}`);
			const commands = childCommands({ staging: STAGING, deadline: new Date(Date.now() + 300_000).toISOString(), user: "2510:2510" });
			execFileSync("docker", ["exec", "-i", name, "sh"], { input: commands.install, encoding: "utf8" });
			docker("exec", "--detach", name, "sh", "-c", commands.init);
			docker("exec", name, "sh", "-c", "mkdir -m 0777 /lines");
			const client = await connected(name, ["sh", "-c", commands.stdio]);
			const writes = (line, wait = "sleep 0.1") => `while :; do echo ${line} >> /lines/${line}; ${wait}; done`;
			const start = async (argv) => assert.equal((await client.call("process.start", { argv }, { signal: AbortSignal.timeout(10_000) })).ok, true);
			await start(["sh", "-c", writes("plain")]);
			// Its own session, its parent gone, and every ordinary signal ignored.
			await start(["sh", "-c", `(trap "" TERM HUP INT; setsid sh -c '${writes("hidden")}' &); sleep 300`]);
			// Another one for each that ends, under other pids each time.
			await start(["sh", "-c", 'again() { echo again >> /lines/again; sleep 0.05; again & }; again & again & again & sleep 300']);
			await sleep(1_500);
			const lines = () => docker("exec", name, "sh", "-c", "cat /lines/plain | wc -l; cat /lines/hidden | wc -l; cat /lines/again | wc -l").trim().split(/\s+/).map(Number);
			const before = lines();
			assert.ok(before.every((count) => count > 3), `each writes: ${before}`);

			assert.ok(theirs(name).length > 4, "seen by the same look");
			// A look that finds nothing because it cannot look is never "none left".
			const awk = docker("exec", name, "sh", "-c", "command -v awk").trim();
			docker("exec", name, "mv", awk, "/tmp/awk-aside");
			const blind = await endPrograms(rootOf(name), { timeoutMs: 20_000 });
			docker("exec", name, "mv", "/tmp/awk-aside", awk);
			assert.equal(blind.ok, false);
			assert.match(blind.error.message, /exit 3.*cannot read the process list/s);

			if (!becomes) {
				const unsent = await endPrograms(rootOf(name), { timeoutMs: 20_000 });
				assert.equal(unsent.ok, false);
				assert.match(unsent.error.message, /exit 5.*cannot end the programs of uid 2510 as that user/s);
				client.close();
				return;
			}
			// The look's cat reads each entry 0.2 s after they were listed: the one that starts others is gone by then.
			const cat = docker("exec", name, "sh", "-c", "command -v cat").trim();
			docker("exec", name, "sh", "-c", `mv ${cat} /tmp/cat-aside && printf '#!/bin/sh\nsleep 0.2\nexec /tmp/cat-aside "$@"\n' > ${cat} && chmod 0755 ${cat}`);
			// Root's and another user's, which the kill never reaches.
			for (const [user, seconds] of [["0:0", "7001"], ["2511:2511", "7002"]]) docker("exec", "--detach", "--user", user, name, "sleep", seconds);
			const others = () => docker("exec", name, "sh", "-c", "for c in /proc/[0-9]*/cmdline; do tr '\\0' ' ' < $c 2>/dev/null; echo; done | grep -E '^sleep (600|7001|7002) $' | sort").trim().split("\n");
			assert.deepEqual(others(), ["sleep 600 ", "sleep 7001 ", "sleep 7002"]);
			const at = Date.now();
			const ended = await endPrograms(rootOf(name), { timeoutMs: 20_000 });
			assert.deepEqual(ended, { ok: true, value: undefined });
			const took = Date.now() - at;
			docker("exec", name, "mv", "/tmp/cat-aside", cat);
			const once = lines();
			await sleep(1_000);
			assert.deepEqual(lines(), once, "not one line more");
			assert.deepEqual(theirs(name), [], "no process of the user is left");
			assert.deepEqual(others(), ["sleep 600 ", "sleep 7001 ", "sleep 7002"], "root's own and another user's go on");
			t.diagnostic(`ended in ${took} ms`);
			client.close();
		});
	}
});
