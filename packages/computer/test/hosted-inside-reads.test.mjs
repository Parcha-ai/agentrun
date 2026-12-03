// A hosted computer's inside check at create (src/hosted/provider.ts #checkInside, src/hosted/scripts.ts daemonDrift):
// the daemon's own reads (its /proc/self/status, its working directory, its binary) and the network gate's targetless
// probe are sent together, none waiting on another's answer. Under open or a list, the outside addresses and the relay
// are tried only once all four answered and passed, with the egress proxy's policy read beside them. Each read keeps its
// own refusal, in its own words, and where two fail at once the words are the ones the reads gave one by one. Against
// the one fake host (test/fake-host.mjs).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deferred, fakeHost, NETWORK_DESCRIPTOR } from "./fake-host.mjs";

const { HostedProvider } = await import("../dist/hosted/provider.js");
const { EGRESS_POLICY } = await import("../dist/hosted/network.js");

const TIMEOUTS = { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 1_000, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5, listedMs: 500, listedStableMs: 0, mountMs: 2_000 };
const TARGETS = ["1.1.1.1:443", "8.8.8.8:443"];
const dir = mkdtempSync(join(tmpdir(), "computer-inside-reads-"));
const DAEMON_PATH = join(dir, "computerd");
writeFileSync(DAEMON_PATH, Buffer.from("a stand-in for computerd, linux/amd64\n"));
test.after(() => rmSync(dir, { recursive: true, force: true }));

/** The daemon's own reads and the gate, sent together; the outside addresses and the policy, sent together after. */
const INSIDE = ["status", "gate", "cwd", "exe"];
const OUTSIDE = ["outside", "policy"];
/** How long a read waits for the rest of its group to be sent before it answers: a check that sends them one by one
 *  answers each after this, and is seen to. */
const GROUP_WAIT_MS = 150;

/** Which of the reads a daemon request is, or undefined. */
function whatOf({ method, params }) {
	if (method === "files.read" && params.path === "/proc/self/status") return "status";
	if (method === "files.read" && params.path === EGRESS_POLICY) return "policy";
	if (method === "files.stat" && params.path === "/proc/self/cwd") return "cwd";
	if (method === "files.stat" && params.path === "/proc/self/exe") return "exe";
	if (method === "exec.run" && params.argv[1] === "probe") return params.argv.includes("--connect") ? "outside" : "gate";
	return undefined;
}

/**
 * A provider on one fake host whose daemon logs each read's send and answer on one counter. Each read of a group waits,
 * before it answers, until every read of its group was sent, or GROUP_WAIT_MS. never: the reads that are never
 * answered (the call's own timeout ends them).
 */
function setup({ never = [], ...fakeOptions } = {}) {
	const log = [];
	let seq = 0;
	const sent = new Map([...INSIDE, ...OUTSIDE].map((what) => [what, deferred()]));
	const groupOf = (what) => (INSIDE.includes(what) ? INSIDE : OUTSIDE);
	const fake = fakeHost({
		descriptor: NETWORK_DESCRIPTOR,
		...fakeOptions,
		onStep: async (method) => {
			const request = fake.requests.at(-1);
			if (request === undefined || request.method !== method) return;
			const what = whatOf(request);
			if (what === undefined || log.some((entry) => entry.what === what)) return;
			const entry = { what, sent: ++seq, answered: undefined };
			log.push(entry);
			sent.get(what).resolve();
			if (never.includes(what)) return new Promise(() => {});
			const group = groupOf(what).map((one) => sent.get(one).promise);
			await Promise.race([Promise.all(group), new Promise((done) => setTimeout(done, GROUP_WAIT_MS))]);
			entry.answered = ++seq;
		},
	});
	const provider = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS, probeTargets: TARGETS });
	const of = (what) => log.find((entry) => entry.what === what);
	return { fake, provider, log, of };
}
let requests = 0;
const create = (provider, network) => provider.create({ image: "img", lifetimeMs: 600_000, network }, { requestId: `inside-${++requests}` });
const outsideTried = (fake) => fake.requests.filter((request) => whatOf(request) === "outside").length;
const only = (fake) => {
	assert.equal(fake.machines.size, 1);
	return [...fake.machines.values()][0];
};

test("the daemon's own reads and the network gate are sent together, none waiting on another's answer, under none and under open", async () => {
	for (const network of ["none", "open"]) {
		const { provider, of } = setup();
		const created = await create(provider, network);
		assert.equal(created.ok, true, `${network}: ${JSON.stringify(created.error)}`);
		const reads = INSIDE.map(of);
		assert.ok(
			reads.every((entry) => entry !== undefined && entry.answered !== undefined),
			`${network}: each read once: ${JSON.stringify(reads)}`,
		);
		const lastSent = Math.max(...reads.map((entry) => entry.sent));
		const firstAnswered = Math.min(...reads.map((entry) => entry.answered));
		assert.ok(lastSent < firstAnswered, `${network}: all four sent before any answered: ${JSON.stringify(reads)}`);
	}
});

test("under open, the outside addresses are tried only once the gate and every other inside read answered, the egress policy read beside them", async () => {
	const { provider, of } = setup();
	const created = await create(provider, "open");
	assert.equal(created.ok, true, JSON.stringify(created.error));
	const inside = INSIDE.map(of);
	const [outside, policy] = OUTSIDE.map(of);
	assert.ok(outside !== undefined && policy !== undefined, "the outside addresses tried and the policy read");
	assert.ok(
		inside.every((entry) => entry.answered < outside.sent),
		`no outside address before every inside read answered: ${JSON.stringify({ inside, outside })}`,
	);
	assert.ok(policy.sent < outside.answered && outside.sent < policy.answered, `the policy read beside the outside addresses: ${JSON.stringify({ outside, policy })}`);
});

test("each inside read keeps its own refusal, in its words: create fails, the computer is deleted, and no outside address is tried", async () => {
	const cases = [
		["the status read back with no_new_privs off", { box: { status: { NoNewPrivs: "0" } } }, "refused", /daemon no_new_privs: declared 1, read back "0"/],
		["the status never answered", { never: ["status"] }, "timeout", /reading the daemon's \/proc\/self\/status/],
		["the gate reading an interface brought up", { box: { raised: ["eth0"] } }, "refused", /brought up eth0/],
		["the gate never answered", { never: ["gate"] }, "timeout", /reading the computer's own network back \(computerd probe\)/],
		["the working directory another", { box: { cwd: "/tmp" } }, "refused", /daemon working directory: declared \/work, read back "\/tmp"/],
		["the working directory never answered", { never: ["cwd"] }, "timeout", /reading the daemon's \/proc\/self\/cwd/],
		["the binary another", { box: { exe: "/tmp/computerd" } }, "refused", /daemon binary: declared \/opt\/agentrun\/computerd, read back "\/tmp\/computerd"/],
		["the binary never answered", { never: ["exe"] }, "timeout", /reading the daemon's \/proc\/self\/exe/],
	];
	for (const [what, options, code, words] of cases) {
		const { provider, fake } = setup(options);
		const refused = await create(provider, "open");
		assert.equal(refused.ok, false, what);
		assert.equal(refused.error.code, code, `${what}: ${refused.error.message}`);
		assert.match(refused.error.message, words, what);
		assert.equal(only(fake).deleted, true, `${what}: the computer deleted`);
		assert.equal(outsideTried(fake), 0, `${what}: no outside address tried`);
	}
});

test("two inside reads that fail at once answer in the words the reads gave one by one: the status's before the gate's, the gate's before the working directory's, the working directory's before the binary's", async () => {
	const cases = [
		// Two that fail: the first in the order read answers.
		["the status and the gate never answered", { never: ["status", "gate"] }, "timeout", /reading the daemon's \/proc\/self\/status/, /computerd probe/],
		["the gate and the working directory never answered", { never: ["gate", "cwd"] }, "timeout", /computerd probe/, /\/proc\/self\/cwd/],
		["the working directory and the binary never answered", { never: ["cwd", "exe"] }, "timeout", /reading the daemon's \/proc\/self\/cwd/, /\/proc\/self\/exe/],
		// One that fails beside one that drifted: the failure answers, wherever it was read.
		["the status never answered, the gate reading an interface brought up", { never: ["status"], box: { raised: ["eth0"] } }, "timeout", /reading the daemon's \/proc\/self\/status/, /eth0/],
		["the gate never answered, the binary another", { never: ["gate"], box: { exe: "/tmp/computerd" } }, "timeout", /computerd probe/, /daemon binary/],
		["the working directory never answered, the status read back with no_new_privs off", { never: ["cwd"], box: { status: { NoNewPrivs: "0" } } }, "timeout", /reading the daemon's \/proc\/self\/cwd/, /no_new_privs/],
	];
	for (const [what, options, code, words, not] of cases) {
		const { provider, fake } = setup(options);
		const refused = await create(provider, "open");
		assert.equal(refused.ok, false, what);
		assert.equal(refused.error.code, code, `${what}: ${refused.error.message}`);
		assert.match(refused.error.message, words, what);
		assert.doesNotMatch(refused.error.message, not, what);
		assert.equal(outsideTried(fake), 0, `${what}: no outside address tried`);
	}
});
