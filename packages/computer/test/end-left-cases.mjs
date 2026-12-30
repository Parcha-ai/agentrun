// The script that ends what programs left running (END_LEFT), over a computer's own computerd: end-left.test.mjs runs these
// against one on this host, docker/end-left.docker.test.mjs in a Docker computer. Each ends every program of its computer.
import assert from "node:assert/strict";
import { END_LEFT } from "../dist/index.js";

const value = (answer) => (assert.equal(answer.ok, true, JSON.stringify(answer)), answer.value);
/** A program's output, read to its end. */
const said = (ran) => Buffer.from(ran.stdout, "base64").toString().trim();
const sh = async (client, script) => value(await client.call("exec.run", { argv: ["/bin/sh", "-c", script], timeoutMs: 20_000 }));
const alive = async (client, pid) => said(await sh(client, `s=$(cut -d' ' -f3 /proc/${pid}/stat 2>/dev/null); [ -n "$s" ] && [ "$s" != Z ] && echo yes || echo no`)) === "yes";
const until = async (is, what) => {
	for (let n = 0; n < 200; n++) {
		const got = await is();
		if (got) return got;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	assert.fail(`never: ${what}`);
};

/** A shell named as the daemon names its guards, with a program under it, and one that starts itself again and ends, over and
 *  over. Both live on past the program that started them. */
const FALSE_GUARD = `
mkdir -p /tmp/false-guard && cd /tmp/false-guard
printf 'sleep 316 & wait' >guard
printf 'setsid sh /tmp/again &' >/tmp/again
setsid bash -c 'exec -a computerd sh guard' >/dev/null 2>&1 </dev/null &
setsid sh /tmp/again >/dev/null 2>&1 </dev/null &
sleep 0.2`;

export const CASES = [
	{
		name: "it ends what a program that has ended left running, in sessions of their own too, and exits 0",
		async run(client) {
			const started = value(await client.call("process.start", { argv: ["sh", "-c", "setsid sleep 311 >/dev/null 2>&1 </dev/null & echo $!; setsid sh -c 'sleep 312 & sleep 313' >/dev/null 2>&1 </dev/null & echo $!"], orphans: "keep" }));
			const read = await until(async () => {
				const got = value(await client.call("process.read", { id: started.id, stream: "stdout", offset: 0 }));
				return got.exited && got;
			}, "the program ended");
			const pids = Buffer.from(read.data, "base64").toString().trim().split("\n");
			assert.equal(pids.length, 2);
			for (const pid of pids) assert.equal(await alive(client, pid), true, `${pid} runs on past the program that started it`);
			assert.equal((await sh(client, END_LEFT)).exitCode, 0);
			for (const pid of pids) assert.equal(await alive(client, pid), false, `${pid} has ended`);
		},
	},
	{
		name: "it ends a program still running and another call's, and the computer goes on answering",
		async run(client) {
			const started = value(await client.call("process.start", { argv: ["sleep", "314"], waitGroup: true, orphans: "keep" }));
			const other = client.call("exec.run", { argv: ["sleep", "315"], timeoutMs: 20_000 });
			await until(() => alive(client, started.pid), "the program runs");
			assert.equal((await sh(client, END_LEFT)).exitCode, 0);
			assert.equal(value(await client.call("process.wait", { id: started.id, timeoutMs: 5_000 })).running, false);
			await other;
			assert.equal(said(await sh(client, "echo here")), "here");
		},
	},
	{
		name: "a program that calls itself a guard is ended with what it started, and so is one that goes on by starting itself again",
		async run(client) {
			const started = value(await client.call("process.start", { argv: ["sh", "-c", FALSE_GUARD], orphans: "keep" }));
			const line = await until(async () => {
				const got = said(await sh(client, `for d in /proc/[0-9]*; do [ "$(tr '\\0' ' ' 2>/dev/null <$d/cmdline)" = "sleep 316 " ] && echo "\${d#/proc/} $(cut -d' ' -f4 $d/stat)"; done`));
				return got && got.split(" ");
			}, "the false guard's own program runs");
			const [child, guard] = line;
			assert.equal(said(await sh(client, `tr '\\0' ' ' </proc/${guard}/cmdline`)), "computerd guard", "it reads as one");
			assert.equal((await sh(client, END_LEFT)).exitCode, 0);
			for (const pid of [child, guard]) assert.equal(await alive(client, pid), false, `${pid} has ended`);
			assert.equal(value(await client.call("process.wait", { id: started.id, timeoutMs: 5_000 })).running, false);
			// One that starts itself again is seen by its new process each time: the last process number given out goes on rising.
			const last = async () => Number(said(await sh(client, "sleep 0.3; cut -d' ' -f5 /proc/loadavg")));
			const [before, after] = [await last(), await last()];
			assert.ok(after - before < 20, `nor does one that starts itself again go on: ${after - before} processes in 0.3 s`);
		},
	},
	{
		name: "with nothing left running it exits 0",
		run: async (client) => assert.equal((await sh(client, END_LEFT)).exitCode, 0),
	},
];
