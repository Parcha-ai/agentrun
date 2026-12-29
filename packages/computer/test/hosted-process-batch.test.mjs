import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { eachAtMost, openBridge } from "../dist/hosted/process.js";

test("host label reads stay bounded and retain list order when a later read completes first", async () => {
	const first = Promise.withResolvers();
	const started = [];
	const result = eachAtMost(["slow", "fast", "last"], 2, async (name) => {
		started.push(name);
		if (name === "slow") await first.promise;
		if (name === "fast") assert.deepEqual(started, ["slow", "fast"]);
		if (name === "last") first.resolve();
		return name.toUpperCase();
	});
	assert.deepEqual(started, ["slow", "fast"]);
	assert.deepEqual(await result, ["SLOW", "FAST", "LAST"]);
});

/** A bridge whose stdout answers hello, or not, then sends `lines` and stays open; `kills` counts its kills. */
function floodingHost(answersHello, lines) {
	const seen = { kills: 0, pieces: 0, returned: false };
	let stop;
	const open = new Promise((done) => (stop = done));
	const asked = Promise.withResolvers();
	const stdout = async function* () {
		try {
			const { id } = JSON.parse(await asked.promise);
			if (answersHello) yield Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id, result: { version: "0" } })}\n`);
			await new Promise((done) => setTimeout(done, 20));
			for (let n = 0; n < 50; n++) {
				await tick();
				seen.pieces += 1;
				yield Buffer.from(lines);
			}
			await open;
		} finally {
			seen.returned = true;
		}
	};
	const stderr = async function* () {
		await open;
	};
	const proc = { stdout: stdout(), stderr: stderr(), write: async (bytes) => asked.resolve(Buffer.from(bytes).toString("utf8")), end: async () => {}, wait: async () => 0, kill: async () => void ((seen.kills += 1), stop()) };
	return { seen, host: { descriptor: { id: "fake", label: "Fake" }, exec: async () => proc } };
}
const bridge = (host) => openBridge(host, "m-1", { argv: ["computerd", "stdio"], name: "computer-1", version: "0", requestMs: 5_000, helloMs: 5_000 });

test("a bridge that sends lines nobody asked for before hello is killed and said so, never as a daemon not listening yet", async () => {
	const { host, seen } = floodingHost(false, "\n".repeat(2_000));
	const opened = await bridge(host);
	assert.deepEqual([opened.ok, opened.error?.code, opened.error?.unasked, opened.notListening], [false, "gone", true, undefined], JSON.stringify(opened));
	assert.equal(seen.kills, 1);
});

test("a bridge that sends them after hello ends its connection at once, though its process runs on, and is read no further", async () => {
	const { host, seen } = floodingHost(true, "{}\n".repeat(300));
	const opened = await bridge(host);
	assert.equal(opened.ok, true, JSON.stringify(opened));
	await opened.ended;
	assert.equal((await opened.value.client.call("ping", {})).error.unasked, true);
	await new Promise((done) => setTimeout(done, 20));
	assert.ok(seen.pieces < 10 && seen.returned, `${seen.pieces} pieces read`);
	await opened.value.close();
	assert.equal(seen.kills, 1);
});
