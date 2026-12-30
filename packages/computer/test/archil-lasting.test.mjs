// The Archil machines that outlive a run (src/archil-lasting.ts), against the SDK's stand-in (fake-archil-sandbox.mjs):
// what each call sends and how often, what it answers when Archil's answer is lost, and what it refuses. The last three run
// the real SDK against a stand-in API on 127.0.0.1. Nothing reaches Archil.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fakeArchil, KEY, REGION } from "./fake-archil-sandbox.mjs";

const { ArchilHost } = await import("../dist/archil.js");
const { ArchilLasting, deniesAll } = await import("../dist/archil-lasting.js");
const { isMine, UnclearAnswer } = await import("../dist/lasting.js");

const DENY = { egress: { default: "deny" } };
const HOUR = 3_600_000;
const MINE = { namePrefix: "kept-", labels: { "example.kept": "yes" } };
const REQUEST = { name: "kept-1-1", labels: { "example.kept": "yes", "example.id": "1" }, limitMs: 6 * HOUR };
/** Bounds in ms, so a wait that ends by its bound ends soon. */
const CTX = { timeoutMs: 80 };

function setup() {
	const vendor = fakeArchil();
	test.after(() => vendor.cleanup());
	const client = new vendor.Archil({ apiKey: KEY, region: REGION });
	const renewed = [];
	const lasting = new ArchilLasting(client, { renewed: (id) => renewed.push(id), pollMs: 2 });
	return { vendor, lasting, client, renewed };
}
/** How many times a call of this name reached Archil's stand-in as itself. */
const sent = (vendor, name) => vendor.named(name).length;
const template = (vendor, fields = {}) => vendor.seed({ name: "template-1", labels: { "example.template": "yes" }, status: "stopped", ...fields });
const unclear = (error) => error instanceof UnclearAnswer;
const coded = (code, words) => (error) => !(error instanceof UnclearAnswer) && error.code === code && words.test(error.message);

test("a fork comes from the disk of a stopped template, under its own name and labels, held to its own time limit", async () => {
	const { vendor, lasting } = setup();
	const source = template(vendor, { maxTtlSeconds: 129_600 });
	const made = await lasting.fork(source.id, REQUEST, CTX);
	assert.deepEqual({ name: made.name, labels: made.labels, state: made.state }, { name: "kept-1-1", labels: REQUEST.labels, state: "running" });
	const record = vendor.records.get(made.id);
	assert.equal(record.forkedFrom, "disk");
	assert.deepEqual([record.maxTtlSeconds, record.idleTtlSeconds, record.onTimeout], [21_600, 0, "pause"]);
	assert.deepEqual(record.network, DENY);
	assert.equal(source.status, "stopped");
});

test("a template a fork could not be safe from is refused before anything is made", async () => {
	for (const [fields, words] of [
		[{ status: "running" }, /it is running/],
		[{ status: "paused" }, /it is paused/],
		[{ status: "failed" }, /it is failed/],
		[{ onTimeout: "delete" }, /would delete/],
		[{ mounts: [{ diskId: "dsk-0123456789abcdef", path: "/mnt/archil" }] }, /mounts a disk/],
		[{ endpoints: [{ port: 8080, hostname: "8080-x.example.com" }] }, /holds a service/],
		[{ ports: [{ port: 8080, hostname: "8080-x.example.com" }] }, /is public/],
		[{ network: { egress: { default: "allow" } } }, /does not read "deny everything"/],
		[{ network: { egress: { default: "deny", allow: ["example.com"] } } }, /does not read "deny everything"/],
		[{ network: {} }, /does not read "deny everything"/],
	]) {
		const { vendor, lasting } = setup();
		const source = template(vendor, fields);
		await assert.rejects(lasting.fork(source.id, REQUEST, CTX), coded("invalid", words), JSON.stringify(fields));
		assert.equal(sent(vendor, "fork"), 0, JSON.stringify(fields));
		assert.equal(source.status, fields.status ?? "stopped", "the template is left as it was");
	}
	const { lasting } = setup();
	await assert.rejects(lasting.fork("6f1c2a3b-0000-4000-8000-0000000000ff", REQUEST, CTX), coded("invalid", /no sandbox of that id/));
});

test("a rule reads as deny only when nothing is allowed over it and every field of it is known", () => {
	for (const rule of [DENY, { egress: { default: "deny", allow: [] } }, { egress: { default: "deny", deny: ["example.com"], drain_on_pause: ["*"] } }]) assert.equal(deniesAll(rule), true, JSON.stringify(rule));
	for (const rule of [undefined, {}, { egress: null }, { egress: {} }, { egress: { default: "allow" } }, { egress: { default: "DENY" } }, { egress: { default: "deny", allow: ["10.0.0.0/8"] } }, { egress: { default: "deny", allow: "all" } }, { egress: { default: "deny", except: ["example.com"] } }, { ...DENY, ingress: { default: "allow" } }]) {
		assert.equal(deniesAll(rule), false, JSON.stringify(rule));
	}
});

test("a fork whose answer is lost is found by its name, and a second call of the same request answers the same one", async () => {
	for (const status of [undefined, 500, 502]) {
		const { vendor, lasting } = setup();
		const source = template(vendor);
		vendor.fail("fork", { taken: true, status });
		const made = await lasting.fork(source.id, REQUEST, CTX);
		assert.equal((await lasting.fork(source.id, REQUEST, CTX)).id, made.id);
		assert.equal(sent(vendor, "fork"), 1, `sent once, answer lost with ${status}`);
	}
});

test("a fork whose answer is lost and that is not there is unclear, never sent again by the call", async () => {
	const { vendor, lasting } = setup();
	const source = template(vendor);
	vendor.fail("fork");
	await assert.rejects(lasting.fork(source.id, REQUEST, CTX), (error) => unclear(error) && /no machine of that name/.test(error.message));
	assert.equal(sent(vendor, "fork"), 0, "the one that was sent never reached Archil, and no other went out");
});

test("a fork Archil makes after the call gave up is found by the next call, once the SDK is done with the first", async () => {
	const { vendor, lasting } = setup();
	const source = template(vendor);
	const answer = vendor.fail("fork", { hang: true });
	const error = await lasting.fork(source.id, REQUEST, CTX).then(() => assert.fail("it had no answer"), (thrown) => thrown);
	assert.ok(unclear(error));
	let over = false;
	void error.ended.then(() => (over = true));
	await delay(5);
	assert.equal(over, false, "the SDK is still at it");
	answer();
	await error.ended;
	const made = await lasting.fork(source.id, REQUEST, CTX);
	assert.equal(made.name, REQUEST.name);
	assert.equal(sent(vendor, "fork"), 1);
});

test("a fork whose limit never answers is unclear until the SDK is done with it, so it can't undo a later limit", async () => {
	const { vendor, lasting } = setup();
	const source = template(vendor);
	const answer = vendor.fail("setTimeout", { hang: true });
	const error = await lasting.fork(source.id, REQUEST, CTX).then(() => assert.fail("its limit had no answer"), (thrown) => thrown);
	assert.ok(unclear(error));
	let over = false;
	void error.ended.then(() => (over = true));
	await delay(5);
	assert.equal(over, false, "the SDK is still at it");
	answer();
	await error.ended;
	const made = await lasting.fork(source.id, REQUEST, CTX);
	await lasting.limit(made.id, HOUR, CTX);
	assert.equal(vendor.records.get(made.id).maxTtlSeconds, 3_600);
	assert.equal(sent(vendor, "fork"), 1);
});

test("a fork whose limit Archil refuses or loses is answered: its caller sets the limit again once it runs", async () => {
	for (const status of [409, 500, undefined]) {
		const { vendor, lasting } = setup();
		vendor.fail("setTimeout", { status });
		const made = await lasting.fork(template(vendor).id, REQUEST, CTX);
		await lasting.limit(made.id, HOUR, CTX);
		assert.equal(vendor.records.get(made.id).maxTtlSeconds, 3_600, String(status));
	}
});

test("a change Archil took is unclear when the read that settles it fails, never a plain no", async () => {
	for (const [call, args, read, fields] of [
		["limit", [HOUR], "get", {}],
		["deny", [], "getNetwork", { network: { egress: { default: "allow" } } }],
		["closePorts", [], "listPortTokens", {}],
	]) {
		for (const fault of [{ status: 500 }, { status: 403 }, { hang: true }]) {
			const { vendor, lasting } = setup();
			const { id } = vendor.seed(fields);
			if (call === "closePorts") await lasting.openPort(id, 3000, 90_000, CTX);
			// The first read of a limit and of a token's delete comes before the change.
			vendor.fail(read, { ...fault, after: call === "deny" ? 0 : 1 });
			await assert.rejects(lasting[call](id, ...args, CTX), unclear, `${call} with ${JSON.stringify(fault)}`);
			await lasting[call](id, ...args, CTX);
		}
	}
});

test("a fork refused because its name is taken is unclear while nobody can say whose the name is", async () => {
	const { vendor, lasting } = setup();
	const source = template(vendor);
	vendor.fail("fork", { taken: true, status: 409 });
	vendor.fail("list", { status: 500, after: 1 });
	await assert.rejects(lasting.fork(source.id, REQUEST, CTX), unclear);
	assert.equal((await lasting.fork(source.id, REQUEST, CTX)).name, REQUEST.name);
	assert.equal(sent(vendor, "fork"), 1);
});

test("a name another machine has is refused, and that machine is not touched", async () => {
	const { vendor, lasting } = setup();
	const other = vendor.seed({ name: REQUEST.name, labels: { "example.kept": "yes", "example.id": "2" } });
	await assert.rejects(lasting.fork(template(vendor).id, REQUEST, CTX), coded("exists", /another machine's/));
	assert.equal(other.maxTtlSeconds, 86_400);
	assert.equal(sent(vendor, "fork"), 0);
});

test("a fork's request is held to what Archil takes: a name, labels and a limit within its bounds", async () => {
	const { vendor, lasting } = setup();
	const source = template(vendor);
	for (const [change, words] of [
		[{ name: "" }, /name/],
		[{ name: "Kept 1" }, /name/],
		[{ labels: {} }, /needs a label/],
		[{ labels: { "example.kept": "a b" } }, /takes a label/],
		[{ limitMs: 1_000 }, /60 s at least and 36 hours/],
		[{ limitMs: 37 * HOUR }, /60 s at least and 36 hours/],
		[{ limitMs: Number.NaN }, /60 s at least and 36 hours/],
	]) {
		await assert.rejects(lasting.fork(source.id, { ...REQUEST, ...change }, CTX), coded("invalid", words), JSON.stringify(change));
	}
	assert.equal(sent(vendor, "fork"), 0);
});

const MOVES = [
	{ call: "start", sdk: "start", from: "stopped", by: "pending", to: "running" },
	{ call: "start", sdk: "start", from: "failed", by: "pending", to: "running" },
	{ call: "stop", sdk: "stop", from: "running", by: "stopping", to: "stopped" },
	{ call: "pause", sdk: "pause", from: "running", by: "pausing", to: "paused" },
	{ call: "resume", sdk: "resume", from: "paused", by: "pending", to: "running" },
];

for (const { call, sdk, from, by, to } of MOVES) {
	test(`${call} of a ${from} one is sent once and answers when the state reads ${to}; one that is there or on its way is not sent`, async () => {
		const { vendor, lasting, renewed } = setup();
		const { id } = vendor.seed({ status: from });
		vendor.moves = true;
		const done = lasting[call](id, { timeoutMs: 2_000 });
		await delay(10);
		assert.equal(vendor.records.get(id).status, by);
		vendor.settle(id, to);
		await done;
		assert.ok(renewed.includes(id), "the handles from before are let go");
		await lasting[call](id, CTX);
		assert.equal(sent(vendor, sdk), 1, "there already");
		vendor.settle(id, by);
		const second = lasting[call](id, { timeoutMs: 2_000 });
		await delay(10);
		vendor.settle(id, to);
		await second;
		assert.equal(sent(vendor, sdk), 1, "on its way already");
	});

	test(`${call} of a ${from} one whose answer is lost is settled by the state: done where Archil took it, unclear where it did not, sent once either way`, async () => {
		const { vendor, lasting } = setup();
		const taken = vendor.seed({ status: from });
		vendor.fail(sdk, { taken: true });
		await lasting[call](taken.id, CTX);
		assert.equal(sent(vendor, sdk), 1);
		const not = vendor.seed({ status: from });
		vendor.fail(sdk, { status: 503 });
		await assert.rejects(lasting[call](not.id, CTX), unclear);
		assert.equal(not.status, from);
		assert.equal(sent(vendor, sdk), 1, "never sent again by the call");
	});

	test(`${call} of a ${from} one that never answers is unclear at its bound, and says when the SDK is done with it`, async () => {
		const { vendor, lasting } = setup();
		const { id } = vendor.seed({ status: from });
		const answer = vendor.fail(sdk, { hang: true });
		const error = await lasting[call](id, CTX).then(() => assert.fail("it had no answer"), (thrown) => thrown);
		assert.ok(unclear(error));
		assert.equal(vendor.records.get(id).status, from, "nothing has happened yet, and it still may");
		answer();
		await error.ended;
		assert.equal(vendor.records.get(id).status, to);
	});
}

test("a wake during a pause waits the pause out, then sends one wake", async () => {
	const { vendor, lasting } = setup();
	const { id } = vendor.seed({ status: "pausing" });
	const waking = lasting.resume(id, { timeoutMs: 2_000 });
	await delay(10);
	assert.equal(sent(vendor, "resume"), 0, "Archil refuses one until the pause has ended");
	vendor.settle(id, "paused");
	await waking;
	assert.equal(vendor.records.get(id).status, "running");
	assert.equal(sent(vendor, "resume"), 1);
});

test("a change from a state it does not fit is refused, and nothing is sent", async () => {
	const { vendor, lasting } = setup();
	for (const [call, status] of [["start", "paused"], ["resume", "stopped"], ["pause", "stopped"], ["pause", "paused-ish"], ["resume", "failed"]]) {
		const { id } = vendor.seed({ status });
		await assert.rejects(lasting[call](id, CTX), coded("refused", /was not sent/), `${call} of a ${status} one`);
	}
	for (const name of ["start", "resume", "pause"]) assert.equal(sent(vendor, name), 0);
	for (const call of ["start", "stop", "pause", "resume"]) await assert.rejects(lasting[call]("6f1c2a3b-0000-4000-8000-0000000000ff", CTX), coded("not_found", /no sandbox/), call);
});

test("a stop is taken in any state that may still run something, and a failed one has nothing left to stop", async () => {
	const { vendor, lasting } = setup();
	for (const status of ["pending", "running", "paused", "a-state-of-tomorrow"]) {
		const { id } = vendor.seed({ status });
		await lasting.stop(id, CTX);
		assert.equal(vendor.records.get(id).status, "stopped", status);
	}
	const before = sent(vendor, "stop");
	await lasting.stop(vendor.seed({ status: "failed" }).id, CTX);
	assert.equal(sent(vendor, "stop"), before);
});

test("a machine that fails on its way up is told as failed, in Archil's words, not waited for", async () => {
	const { vendor, lasting } = setup();
	vendor.moves = true;
	const { id } = vendor.seed({ status: "stopped" });
	const starting = lasting.start(id, { timeoutMs: 5_000 });
	setTimeout(() => vendor.settle(id, "failed"), 10);
	await assert.rejects(starting, coded("vendor", /it is failed/));
	vendor.records.get(id).exitReason = "the host was lost";
	assert.deepEqual(await lasting.read(id, CTX).then(({ state, why }) => ({ state, why })), { state: "failed", why: "the host was lost" });
	// A stopped one had no failure before, so the first read of one is this start's.
	vendor.onStart = (record) => Object.assign(record, { status: "failed" });
	await assert.rejects(lasting.start(vendor.seed({ status: "stopped" }).id, { timeoutMs: 1_000 }), coded("vendor", /it is failed/));
});

/** When the failed machine of a test ended, and when one that was started again and failed again did. */
const ENDED = new Date("2026-01-02T03:04:05Z");
const ENDED_AGAIN = new Date("2026-01-02T03:09:05Z");

test("a start of a failed machine boots it from its disk, in either of Archil's words for one, and only once", async () => {
	const { vendor, lasting, renewed } = setup();
	for (const status of ["failed", "exited"]) {
		const { id } = vendor.seed({ status, finishedAt: ENDED });
		const before = sent(vendor, "start");
		await lasting.start(id, CTX);
		await lasting.start(id, CTX);
		assert.equal((await lasting.read(id, CTX)).state, "running", status);
		assert.equal(sent(vendor, "start"), before + 1, status);
		assert.ok(renewed.includes(id), "the handles from before are let go");
	}
});

test("a read that still says failed after the start is the failure from before, and is read again", async () => {
	for (const finishedAt of [ENDED, undefined]) {
		const { vendor, lasting } = setup();
		vendor.lag = 2;
		const { id } = vendor.seed({ status: "failed", finishedAt });
		await lasting.start(id, { timeoutMs: 5_000 });
		assert.equal((await lasting.read(id, CTX)).state, "running");
		assert.equal(sent(vendor, "start"), 1);
	}
});

test("a failed machine that fails again on its way up is told at once where that can't be the failure from before", async () => {
	// It was read on its way up in between, and nothing else about it changed.
	const seen = setup();
	seen.vendor.moves = true;
	seen.vendor.lag = 1;
	const one = seen.vendor.seed({ status: "failed", finishedAt: ENDED });
	const starting = seen.lasting.start(one.id, { timeoutMs: 5_000 });
	setTimeout(() => seen.vendor.settle(one.id, "failed"), 40);
	await assert.rejects(starting, coded("vendor", /did not end running: it is failed/));
	// It failed before any read saw it on its way up, and Archil says it ended later than before.
	const quick = setup();
	quick.vendor.lag = 1;
	quick.vendor.onStart = (record) => Object.assign(record, { status: "failed", finishedAt: ENDED_AGAIN });
	const two = quick.vendor.seed({ status: "failed", finishedAt: ENDED });
	await assert.rejects(quick.lasting.start(two.id, { timeoutMs: 5_000 }), coded("vendor", /did not end running: it is failed/));
	assert.equal(sent(quick.vendor, "start"), 1);
});

test("a failure nothing tells from the one before ends the start at its bound, unclear, and is never taken for a start", async () => {
	for (const [before, after] of [[ENDED, ENDED], [ENDED, undefined], [undefined, undefined], [undefined, ENDED]]) {
		const { vendor, lasting } = setup();
		vendor.onStart = (record) => Object.assign(record, { status: "failed", finishedAt: after });
		const { id } = vendor.seed({ status: "failed", finishedAt: before });
		await assert.rejects(lasting.start(id, CTX), (error) => unclear(error) && /"failed"/.test(error.message));
		assert.equal(sent(vendor, "start"), 1, "never sent again by the call");
	}
});

test("deny sets the rule and answers only when a read of its own says deny", async () => {
	const { vendor, lasting } = setup();
	const open = vendor.seed({ network: { egress: { default: "allow" } } });
	assert.equal(await lasting.denied(open.id, CTX), false);
	await lasting.deny(open.id, CTX);
	assert.deepEqual(open.network, DENY);
	assert.equal(await lasting.denied(open.id, CTX), true);
	// Archil says yes and holds another rule all the same.
	const stubborn = vendor.seed({ network: { egress: { default: "deny", allow: ["example.com"] } }, keepsRule: true });
	await assert.rejects(lasting.deny(stubborn.id, CTX), coded("refused", /does not read "deny everything"/));
	// The rule of one that does not run can be read, and not set.
	const paused = vendor.seed({ status: "paused", network: { egress: { default: "allow" } } });
	await assert.rejects(lasting.deny(paused.id, CTX), coded("exists", /was refused/));
	assert.equal(await lasting.denied(paused.id, CTX), false);
});

test("a deny whose answer is lost is settled by the rule Archil holds; a rule that can't be read is never deny", async () => {
	const { vendor, lasting } = setup();
	const one = vendor.seed({ network: { egress: { default: "allow" } } });
	vendor.fail("updateNetwork", { taken: true });
	await lasting.deny(one.id, CTX);
	const two = vendor.seed({ network: { egress: { default: "allow" } } });
	vendor.fail("updateNetwork");
	await assert.rejects(lasting.deny(two.id, CTX), unclear);
	assert.equal(sent(vendor, "updateNetwork"), 1);
	vendor.fail("getNetwork");
	await assert.rejects(lasting.denied(one.id, CTX), coded("vendor", /failed/));
});

test("limit holds a running machine to at most the time given, reads it back, and settles a lost answer by that", async () => {
	const { vendor, lasting } = setup();
	const { id } = vendor.seed({});
	await lasting.limit(id, 6 * HOUR, CTX);
	assert.equal(vendor.records.get(id).maxTtlSeconds, 21_600);
	vendor.fail("setTimeout", { taken: true });
	await lasting.limit(id, 2 * HOUR, CTX);
	assert.equal(vendor.records.get(id).maxTtlSeconds, 7_200);
	vendor.fail("setTimeout");
	await assert.rejects(lasting.limit(id, HOUR, CTX), unclear, "two hours are still held, more than the one asked");
	// Archil reads back what it was given, never the time left: the same figure as before says nothing of a lost renewal.
	for (const taken of [true, false]) {
		vendor.fail("setTimeout", { taken });
		await assert.rejects(lasting.limit(id, 2 * HOUR, CTX), unclear, `renewed with an answer that was lost, ${taken ? "" : "not "}taken`);
	}
	await lasting.limit(id, 2 * HOUR, CTX);
	const deletes = vendor.seed({ onTimeout: "delete" });
	await assert.rejects(lasting.limit(deletes.id, HOUR, CTX), coded("vendor", /then delete/));
	await assert.rejects(lasting.limit(vendor.seed({ status: "paused" }).id, HOUR, CTX), coded("refused", /while it runs/));
	await assert.rejects(lasting.limit(id, 37 * HOUR, CTX), coded("invalid", /36 hours/));
	assert.equal(lasting.maxLimitMs, 36 * HOUR);
});

test("a port opens with a token of its own on a running machine alone, and closePorts takes back every one", async () => {
	const { vendor, lasting } = setup();
	const { id } = vendor.seed({});
	const open = await lasting.openPort(id, 3000, 90_000, CTX);
	assert.equal(open.url, `https://3000-${id}.aws-us-east-1.archil.app`);
	assert.deepEqual([open.auth.type, open.auth.header], ["provider_token", "X-Archil-Token"]);
	assert.match(open.auth.value, /^port-secret-/);
	assert.deepEqual(vendor.named("createPortToken")[0].slice(2), [3000, { ttl: "90s" }]);
	await lasting.openPort(id, 3001, 90_999, CTX);
	assert.deepEqual(vendor.named("createPortToken")[1].slice(2), [3001, { ttl: "90s" }], "never longer than asked");
	await lasting.closePorts(id, CTX);
	assert.equal(vendor.records.get(id).tokens.size, 0);
	await lasting.closePorts(id, CTX);
	for (const status of ["paused", "stopped", "pending"]) await assert.rejects(lasting.openPort(vendor.seed({ status }).id, 3000, 90_000, CTX), coded("refused", /while it runs/), status);
	for (const [port, ttl] of [[0, 90_000], [65_536, 90_000], [80.5, 90_000], [3000, 0], [3000, 999], [3000, 366 * 24 * HOUR]]) await assert.rejects(lasting.openPort(id, port, ttl, CTX), coded("invalid", /port/), `${port} for ${ttl}`);
	assert.equal(sent(vendor, "createPortToken"), 2);
	await lasting.closePorts("6f1c2a3b-0000-4000-8000-0000000000ff", CTX);
});

test("a token whose answer is lost is one nobody holds: the call is unclear, and closePorts takes it back", async () => {
	const { vendor, lasting } = setup();
	const { id } = vendor.seed({});
	vendor.fail("createPortToken", { taken: true });
	const error = await lasting.openPort(id, 3000, 90_000, CTX).then(() => assert.fail("its answer was lost"), (thrown) => thrown);
	assert.ok(unclear(error));
	assert.equal(vendor.records.get(id).tokens.size, 1);
	await lasting.closePorts(id, CTX);
	assert.equal(vendor.records.get(id).tokens.size, 0);
});

test("a token's delete whose answer is lost is settled by the tokens left", async () => {
	const { vendor, lasting } = setup();
	const { id } = vendor.seed({});
	await lasting.openPort(id, 3000, 90_000, CTX);
	vendor.fail("deletePortToken", { taken: true });
	await lasting.closePorts(id, CTX);
	await lasting.openPort(id, 3000, 90_000, CTX);
	vendor.fail("deletePortToken");
	await assert.rejects(lasting.closePorts(id, CTX), unclear);
	assert.equal(vendor.records.get(id).tokens.size, 1, "still good, so the caller must not go on as if it were not");
});

test("list and delete take only a machine with both the name and every label", async () => {
	const { vendor, lasting } = setup();
	const ours = vendor.seed({ name: "kept-1-1", labels: { "example.kept": "yes", "example.id": "1" } });
	const others = [
		vendor.seed({ name: "kept-2-1", labels: { "example.id": "1" } }),
		vendor.seed({ name: "computer-0123456789ab", labels: { "example.kept": "yes" } }),
		vendor.seed({ name: "kept-3-1", labels: { "example.kept": "no" } }),
	];
	assert.deepEqual((await lasting.list(MINE, CTX)).map(({ id }) => id), [ours.id]);
	for (const { id, name } of others) await assert.rejects(lasting.delete(id, MINE, CTX), coded("denied", /is not deleted/), name);
	for (const mine of [{ namePrefix: "", labels: MINE.labels }, { namePrefix: "kept-", labels: {} }]) {
		assert.deepEqual(await lasting.list(mine, CTX), []);
		await assert.rejects(lasting.delete(ours.id, mine, CTX), coded("denied", /is not deleted/));
		assert.equal(isMine(ours, mine), false);
	}
	assert.equal(sent(vendor, "stop") + sent(vendor, "delete"), 0);
	await lasting.delete(ours.id, MINE, CTX);
	assert.deepEqual([ours.status, sent(vendor, "stop"), sent(vendor, "delete")], ["deleted", 1, 1]);
	await lasting.delete(ours.id, MINE, CTX);
	assert.equal(sent(vendor, "delete"), 1, "one Archil no longer has is done");
	const failed = vendor.seed({ name: "kept-4-1", labels: MINE.labels, status: "failed" });
	await lasting.delete(failed.id, MINE, CTX);
	assert.deepEqual([failed.status, sent(vendor, "stop"), sent(vendor, "start")], ["deleted", 1, 0], "a failed one is deleted as it is");
});

test("a delete whose answer is lost is settled by the read, a pause under way is waited out, and one with forks is refused", async () => {
	const { vendor, lasting } = setup();
	const mine = (fields = {}) => vendor.seed({ name: "kept-1-1", labels: MINE.labels, ...fields });
	const taken = mine();
	vendor.fail("delete", { taken: true });
	await lasting.delete(taken.id, MINE, CTX);
	assert.equal(taken.status, "deleted");
	const not = mine();
	vendor.fail("delete");
	await assert.rejects(lasting.delete(not.id, MINE, CTX), unclear);
	assert.equal(not.status, "stopped", "stopped, so it costs no running time while it waits for the next try");
	const pausing = mine({ status: "pausing" });
	const deleting = lasting.delete(pausing.id, MINE, { timeoutMs: 2_000 });
	await delay(10);
	vendor.settle(pausing.id, "paused");
	await deleting;
	assert.equal(pausing.status, "deleted");
	const forked = mine();
	vendor.fail("delete", { status: 409 });
	await assert.rejects(lasting.delete(forked.id, MINE, CTX), coded("exists", /was refused/));
});

test("a caller that stopped sends nothing, and a read past its bound is a timeout, not an answer", async () => {
	const { vendor, lasting } = setup();
	const { id } = vendor.seed({});
	const stopped = AbortSignal.abort();
	await assert.rejects(lasting.pause(id, { timeoutMs: 80, signal: stopped }), (error) => error.code === "aborted");
	assert.equal(sent(vendor, "pause"), 0);
	vendor.fail("get", { hang: true });
	await assert.rejects(lasting.read(id, { timeoutMs: 10 }), coded("timeout", /no answer/));
});

test("the runs' host never lists or takes a lasting machine, and its own handle is a new one after a wake", async () => {
	const { vendor, client } = setup();
	const host = new ArchilHost(client);
	const { id } = vendor.seed({ name: "kept-1-1", labels: MINE.labels });
	assert.deepEqual(await host.list({}, CTX), []);
	await host.get(id, CTX);
	await host.lasting.pause(id, CTX);
	await host.lasting.resume(id, CTX);
	const reads = sent(vendor, "get");
	await host.backstop(id, new Date(Date.now() + HOUR).toISOString(), CTX);
	assert.equal(sent(vendor, "get"), reads + 1, "the host read the sandbox again rather than call through the old handle");
});

/**
 * The real SDK over a stand-in of Archil's API: one stopped template, and the forks made of it. `requests` holds each
 * request as "METHOD path"; `drop(line)` closes the connection of a request with no answer while it says so; `says(box)`
 * is what a read of a sandbox answers, by default the sandbox.
 */
async function wire(t) {
	const { Archil } = await import("disk");
	const requests = [];
	const bodies = [];
	const box = (id, fields = {}) => ({ sandbox_id: id, name: "template-1", labels: {}, status: "stopped", vcpu_count: 1, mem_size_mib: 2048, base_image: "x", max_ttl_seconds: 86_400, idle_ttl_seconds: 600, on_timeout: "pause", max_concurrent_execs: 32, mounts: [], endpoints: [], created_at: new Date().toISOString(), last_active_at: new Date().toISOString(), network: DENY, tokens: [], ...fields });
	const boxes = new Map([["t1", box("t1", { checkpoint: "cp-1" })]]);
	const held = { drop: () => false, says: (at) => at };
	const server = createServer((req, res) => {
		let text = "";
		req.on("data", (chunk) => (text += chunk));
		req.on("end", () => {
			const url = new URL(req.url, "http://127.0.0.1");
			const [, , , id, part, token] = url.pathname.split("/");
			const line = `${req.method} ${url.pathname}`;
			const body = text === "" ? undefined : JSON.parse(text);
			requests.push(line);
			bodies.push({ line, query: Object.fromEntries(url.searchParams), body });
			if (held.drop(line)) return void req.socket.destroy();
			const answer = (data, status = 200) => {
				res.writeHead(status, { "content-type": "application/json" });
				res.end(JSON.stringify(status < 400 ? { success: true, data } : { success: false, error: data, code: "conflict" }));
			};
			const at = boxes.get(id);
			if (id === undefined) return answer({ sandboxes: [...boxes.values()].filter(({ name }) => name.startsWith(url.searchParams.get("name_prefix") ?? "")) });
			if (at === undefined) return answer("not found", 404);
			if (part === undefined && req.method === "DELETE") return boxes.delete(id), answer({});
			if (part === undefined) return answer(held.says(at));
			if (part === "fork") return boxes.set("f1", box("f1", { ...at, sandbox_id: "f1", name: body.name, labels: body.labels, status: "running", tokens: [] })), answer(boxes.get("f1"));
			if (part === "pause" && at.status === "running") at.status = "paused";
			if (part === "resume" || part === "start") at.status = "running";
			if (part === "start") delete at.finished_at;
			if (part === "stop") at.status = "stopped";
			if (part === "timeout") Object.assign(at, { max_ttl_seconds: body.timeout, idle_ttl_seconds: body.idle_ttl_seconds });
			if (part === "network" && req.method === "PUT") at.network = body;
			if (part === "network") return answer(at.network);
			if (part === "ports") return answer({ ports: [] });
			if (part === "port-tokens" && req.method === "POST") return at.tokens.push({ id: "tok-1", port: body.port, created_at: new Date().toISOString() }), answer({ ...at.tokens[0], hostname: "3000-f1.sandboxes.example.com", token: "port-secret" });
			if (part === "port-tokens" && req.method === "DELETE") return (at.tokens = at.tokens.filter((one) => one.id !== token)), answer({});
			if (part === "port-tokens") return answer({ tokens: at.tokens });
			return answer(at);
		});
	});
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	t.after(() => (server.closeAllConnections(), server.close()));
	const client = new Archil({ apiKey: KEY, region: REGION, baseUrl: `http://127.0.0.1:${server.address().port}` });
	return { lasting: new ArchilLasting(client, { pollMs: 5 }), requests, bodies, boxes, set drop(says) { held.drop = says; }, set says(answer) { held.says = answer; } };
}

test("the wire: a kept machine's life through the real SDK, from the template to the delete", async (t) => {
	const { lasting, requests, bodies, boxes } = await wire(t);
	const ctx = { timeoutMs: 5_000 };
	const { id } = await lasting.fork("t1", REQUEST, ctx);
	const forked = bodies.find(({ line }) => line === "POST /api/sandboxes/t1/fork");
	assert.deepEqual(forked.body, { name: "kept-1-1", checkpoint: "cp-1", labels: REQUEST.labels });
	assert.equal(forked.query.wait, "false");
	assert.deepEqual(bodies.find(({ line }) => line === "POST /api/sandboxes/f1/timeout").body, { timeout: 21_600, idle_ttl_seconds: 0 });
	await lasting.limit(id, 6 * HOUR, ctx);
	await lasting.deny(id, ctx);
	assert.deepEqual(bodies.find(({ line }) => line === "PUT /api/sandboxes/f1/network").body, DENY);
	const open = await lasting.openPort(id, 3000, 90_000, ctx);
	assert.deepEqual(open, { url: "https://3000-f1.sandboxes.example.com", auth: { type: "provider_token", header: "X-Archil-Token", value: "port-secret" } });
	assert.deepEqual(bodies.find(({ line }) => line === "POST /api/sandboxes/f1/port-tokens").body, { port: 3000, ttl: "90s" });
	await lasting.closePorts(id, ctx);
	assert.ok(requests.includes("DELETE /api/sandboxes/f1/port-tokens/tok-1"));
	for (const [call, state] of [["pause", "paused"], ["resume", "running"], ["stop", "stopped"], ["start", "running"]]) {
		await lasting[call](id, ctx);
		assert.equal((await lasting.read(id, ctx)).state, state);
	}
	assert.deepEqual((await lasting.list(MINE, ctx)).map(({ name }) => name), ["kept-1-1"]);
	await lasting.delete(id, MINE, ctx);
	assert.deepEqual([...boxes.keys()], ["t1"], "the template is left");
	assert.equal(boxes.get("t1").status, "stopped");
});

test("the wire: the SDK repeats a wake by itself after a lost answer, so the call is not over until the SDK is", async (t) => {
	const api = await wire(t);
	Object.assign(api.boxes.get("t1"), { status: "paused" });
	let lose = true;
	api.drop = (line) => lose && line.endsWith("/resume");
	const error = await api.lasting.resume("t1", { timeoutMs: 40 }).then(() => assert.fail("it had no answer"), (thrown) => thrown);
	assert.ok(unclear(error));
	assert.equal(api.boxes.get("t1").status, "paused");
	lose = false;
	await error.ended;
	assert.equal(api.boxes.get("t1").status, "running", "woken by the SDK's own repeat, after the call had given up");
	assert.ok(api.requests.filter((line) => line.endsWith("/resume")).length > 1);
});

test("the wire: the SDK writes a start's answer over its handle, and a read that still says failed is not taken for its end", async (t) => {
	const api = await wire(t);
	const failed = { status: "failed", finished_at: ENDED.toISOString() };
	const machine = api.boxes.get("t1");
	Object.assign(machine, failed);
	const old = { ...machine };
	const started = () => api.requests.filter((line) => line.endsWith("/start")).length;
	let stale = 2;
	api.says = (at) => (started() > 0 && stale-- > 0 ? old : at);
	await api.lasting.start("t1", { timeoutMs: 5_000 });
	assert.equal((await api.lasting.read("t1", CTX)).state, "running");
	// Started again after another failure, and it fails at once: the answer had said it runs.
	Object.assign(machine, failed);
	api.says = (at) => (started() > 1 ? { ...at, status: "failed", finished_at: ENDED_AGAIN.toISOString() } : at);
	await assert.rejects(api.lasting.start("t1", { timeoutMs: 1_000 }), coded("vendor", /did not end running: it is failed/));
	assert.equal(started(), 2);
});
