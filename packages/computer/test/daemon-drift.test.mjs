// daemonDrift: the daemon's reads of itself after hello go to it together, so a create waits one round trip for them,
// not one per read, and what they find is judged as before.
import assert from "node:assert/strict";
import test from "node:test";
import { daemonDrift } from "../dist/hosted/scripts.js";
import { DAEMON_IN_COMPUTER, WORK } from "../dist/drift.js";
import { PROTOCOL_VERSION } from "../dist/index.js";

const NONE = "0000000000000000";
const STATUS = ["Uid:\t2510\t2510\t2510\t2510", "Gid:\t2510\t2510\t2510\t2510", "Groups:\t", "NoNewPrivs:\t1", "Seccomp:\t2", ...["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"].map((set) => `${set}:\t${NONE}`)].join("\n");
const b64 = (text) => Buffer.from(text).toString("base64");
const HELLO = { protocol: PROTOCOL_VERSION, version: "9.9.9", os: "linux", arch: "amd64", kind: "linux", fence: "netns", groups: ["files", "exec"] };
const EXPECTED = { version: "9.9.9", uid: "2510", gid: "2510", arch: "amd64", kind: "linux", groups: ["files", "exec"] };

function answer(method, params, overrides) {
	if (method === "files.read" && params.path === "/proc/self/status") return { ok: true, value: { data: b64(STATUS) } };
	if (method === "exec.run" && params.argv[0] === DAEMON_IN_COMPUTER && params.argv[1] === "probe") return { ok: true, value: { exitCode: 0, stdout: b64(JSON.stringify({ interfaces: ["lo"], quiet: [], raised: [] })), stderr: "" } };
	if (method === "files.stat" && params.path === "/proc/self/cwd") return { ok: true, value: { target: overrides.cwd ?? WORK } };
	if (method === "files.stat" && params.path === "/proc/self/exe") return { ok: true, value: { target: DAEMON_IN_COMPUTER } };
	return { ok: false, error: { code: "invalid", message: `the fake has no answer for ${method}` } };
}

/** A client that answers no read until `reads` of them are asked: reads made one after another never all arrive, and
 *  each is refused once `giveUpMs` passes. */
function gatedClient(reads, overrides = {}, giveUpMs = 2_000) {
	const waiting = [];
	const asked = [];
	const release = () => {
		for (const go of waiting.splice(0)) go(true);
	};
	return {
		asked,
		client: {
			call(method, params) {
				asked.push(method === "exec.run" ? `${method} ${params.argv[1]}` : `${method} ${params.path}`);
				const gate = new Promise((go) => {
					waiting.push(go);
					setTimeout(() => go(false), giveUpMs).unref();
				});
				if (waiting.length >= reads) release();
				return gate.then((together) => (together ? answer(method, params, overrides) : { ok: false, error: { code: "timeout", message: `asked alone (${asked.length} of ${reads} reads in flight)` } }));
			},
		},
	};
}

test("the daemon's four reads of itself are asked together, and a clean daemon reads back no drift", async () => {
	const { client, asked } = gatedClient(4);
	const found = await daemonDrift({ client, hello: HELLO }, EXPECTED, 5_000);
	assert.deepEqual(found, { ok: true, value: [] }, `reads asked: ${asked.join(", ")}`);
	assert.deepEqual(asked.sort(), ["exec.run probe", "files.read /proc/self/status", "files.stat /proc/self/cwd", "files.stat /proc/self/exe"]);
});

test("asked together, a drift is still found and named", async () => {
	const { client } = gatedClient(4, { cwd: "/tmp" });
	const found = await daemonDrift({ client, hello: HELLO }, EXPECTED, 5_000);
	assert.deepEqual(found, { ok: true, value: [`daemon working directory: declared ${WORK}, read back "/tmp"`] });
});
