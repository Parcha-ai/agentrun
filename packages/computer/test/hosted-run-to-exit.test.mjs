// runToExit's exec answered after its bound: the process the vendor started late is killed, never left running.
import assert from "node:assert/strict";
import test from "node:test";
import { CALL_SLACK_MS, runToExit } from "../dist/hosted/process.js";

const empty = { async *[Symbol.asyncIterator]() {} };

/** A host whose exec answers `lateMs` after it is called, with a process that runs until it is killed. */
function lateHost(lateMs) {
	const seen = { calls: 0, kills: 0 };
	const host = {
		descriptor: { id: "fake", label: "Fake" },
		exec() {
			seen.calls++;
			return new Promise((resolve) =>
				setTimeout(() => {
					let end;
					const ended = new Promise((r) => (end = r));
					resolve({
						stdout: empty,
						stderr: empty,
						write: async () => {},
						end: async () => {},
						wait: () => ended,
						kill: async () => {
							seen.kills++;
							end(-1);
						},
					});
				}, lateMs),
			);
		},
	};
	return { host, seen };
}

test("runToExit kills a process whose exec answered after the bound: the late command is never left running", async () => {
	const ms = 20;
	const { host, seen } = lateHost(ms + CALL_SLACK_MS + 300);
	const ran = await runToExit(host, "m1", ["sleep", "600"], { ms, what: "a late command" });
	assert.equal(ran.ok, false);
	assert.equal(ran.error.code, "timeout");
	assert.equal(seen.kills, 0, "nothing to kill yet: the exec has not answered");
	await new Promise((r) => setTimeout(r, 800));
	assert.equal(seen.calls, 1);
	assert.equal(seen.kills, 1, "the process the late exec started is killed once it is known");
});

test("runToExit kills a process whose exec answered after the caller's abort", async () => {
	const { host, seen } = lateHost(300);
	const abort = new AbortController();
	const running = runToExit(host, "m1", ["sleep", "600"], { ms: 60_000, signal: abort.signal, what: "an aborted command" });
	setTimeout(() => abort.abort(), 50);
	const ran = await running;
	assert.equal(ran.ok, false);
	assert.equal(ran.error.code, "aborted");
	await new Promise((r) => setTimeout(r, 600));
	assert.equal(seen.kills, 1, "the process the exec started after the abort is killed");
});
