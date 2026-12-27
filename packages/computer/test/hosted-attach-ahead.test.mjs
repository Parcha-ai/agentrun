// attach's read of a computer begun by its own create (CreateContext.attachAhead, CreatedComputer.attached): the vendor's
// record read again and a connection of its own opened once the daemon answered hello, which is after init set the
// computer's network, user and mount, and beside create's own checks. It answers what attach answers of the computer. What
// it runs inside waits until create's checks passed: a computer that fails them is read no further. Not asked for, no
// create begins one; and one that answers another computer of its request hands none on. Against the one fake host.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { computerNameFor as nameOf } from "../dist/index.js";
import { fakeHost } from "./fake-host.mjs";

const { HostedProvider } = await import("../dist/hosted/provider.js");

const NAME = "agentrun.computer.name";
const SPEC = { image: "img", lifetimeMs: 600_000, network: "none" };
const SYNCED = { ...SPEC, labels: { "agentrun.run": "r1", "agentrun.epoch": "3" }, mount: { kind: "sync" } };
const TIMEOUTS = { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 1_000, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5, listedMs: 500, listedStableMs: 0, mountMs: 2_000 };
const dir = mkdtempSync(join(tmpdir(), "computer-attach-ahead-"));
const DAEMON_PATH = join(dir, "computerd");
writeFileSync(DAEMON_PATH, Buffer.from("a stand-in for computerd, linux/amd64\n"));
test.after(() => rmSync(dir, { recursive: true, force: true }));

const pause = (ms) => new Promise((done) => setTimeout(done, ms));
/** A promise that settles once ready() holds, or after ms. */
async function whenOr(ready, ms) {
	const end = Date.now() + ms;
	while (!ready() && Date.now() < end) await pause(2);
}
const made = (result) => {
	assert.equal(result.ok, true, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
	return result.value;
};
let requests = 0;
const requestOf = () => `ahead-${++requests}`;

function setup({ onStep = () => {}, facts = {} } = {}) {
	const fake = fakeHost({ facts, onStep: (step, machine) => onStep(step, machine) });
	return { fake, provider: new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS }) };
}
const hellos = (fake) => fake.requests.filter((one) => one.method === "hello").length;

test("a create asked to begins attach's read, and hands its answer on: what attach answers of the same computer, network none's and a synced folder's alike", async () => {
	for (const spec of [SPEC, SYNCED]) {
		const { provider } = setup();
		const { attached, ...ref } = made(await provider.create(spec, { requestId: requestOf(), attachAhead: true }));
		assert.ok(attached instanceof Promise, "the read create began");
		const ahead = made(await attached);
		assert.equal(ahead.id, ref.id);
		assert.deepEqual(ahead, made(await provider.attach({ id: ref.id })), "the same as attach's own");
		if (spec.mount) assert.equal(ahead.spec.mount?.kind, "sync", "the folder it was made for");
		made(await provider.release(ref, "delete"));
	}
});

test("a create not asked begins none: nothing handed on, and one hello", async () => {
	const { fake, provider } = setup();
	const ref = made(await provider.create(SPEC, { requestId: requestOf() }));
	assert.equal("attached" in ref, false);
	assert.equal(hellos(fake), 1);
	made(await provider.release(ref, "delete"));
});

test("the read begins at the daemon's hello, its record and its own connection beside create's checks, and runs nothing inside until those passed", async () => {
	let ctx;
	let during;
	let first = true;
	const inside = [];
	ctx = setup({
		onStep: async (step) => {
			if (step !== "exec.run") return;
			inside.push(step);
			if (!first) return;
			first = false;
			// create's own first check inside, held: the read's connection opens meanwhile, and asks for nothing inside.
			const before = ctx.fake.calls.filter(([name]) => name === "create").length;
			assert.equal(before, 1);
			await whenOr(() => hellos(ctx.fake) >= 2, 1_000);
			await pause(50);
			during = { hellos: hellos(ctx.fake), inside: inside.length };
		},
	});
	const { attached, ...ref } = made(await ctx.provider.create(SPEC, { requestId: requestOf(), attachAhead: true }));
	made(await attached);
	assert.equal(during.hellos, 2, "its connection was open while create's check was held");
	assert.equal(during.inside, 1, "with create's check alone run inside");
	assert.ok(inside.length > 1, "its own reads from inside ran after");
	made(await ctx.provider.release(ref, "delete"));
});

test("a create whose checks do not pass is read no further: it fails as it does today, its machine deleted, with no other command run inside", async () => {
	const runs = async (attachAhead) => {
		const { fake, provider } = setup({ onStep: async (step, machine) => {
			// Routes beyond the loopback in a computer whose network is none: create's gate refuses it.
			if (step === "exec.run" && machine) machine.box.probe = "no-gate";
			if (step === "exec.run" && attachAhead) await whenOr(() => hellos(fake) >= 2, 500);
		} });
		const result = await provider.create(SPEC, { requestId: requestOf(), ...(attachAhead ? { attachAhead } : {}) });
		await pause(100);
		return { result, live: fake.live().length, inside: fake.requests.filter((one) => one.method === "exec.run").length };
	};
	const [today, ahead] = [await runs(undefined), await runs(true)];
	for (const one of [today, ahead]) assert.equal(one.result.ok, false);
	const plain = (error) => ({ code: error.code, message: error.message.replace(/computer-[0-9a-f]+/g, "NAME") });
	assert.deepEqual(plain(ahead.result.error), plain(today.result.error), "in create's own words");
	assert.deepEqual([ahead.live, ahead.inside], [0, today.inside], "deleted, and no command of the read's");
});

test("a computer whose record changed between create's hello and the read answers create's caller a refusal, though its own checks passed", async () => {
	let ctx;
	ctx = setup({
		onStep: (step, machine) => {
			// The vendor's record from hello on: the network label is no form create writes.
			if (step === "hello" && machine?.labels) machine.labels = { ...machine.labels, "agentrun.computer.network": "not a network" };
		},
	});
	const { attached, ...ref } = made(await ctx.provider.create(SPEC, { requestId: requestOf(), attachAhead: true }));
	const read = await attached;
	assert.equal(read.ok, false, "the read refuses it");
	assert.deepEqual(read.error.code, (await ctx.provider.attach({ id: ref.id })).error.code, "as attach does");
	made(await ctx.provider.release(ref, "delete"));
});

test("a create that answers an older computer of its request hands no read on: that one is attached by its caller", async () => {
	const requestId = requestOf();
	const { fake, provider } = setup();
	const first = made(await provider.create(SPEC, { requestId }));
	const again = made(await provider.create(SPEC, { requestId, attachAhead: true }));
	assert.equal(again.id, first.id, "the request's one computer");
	assert.equal("attached" in again, false);
	assert.equal([...fake.machines.values()].filter((m) => m.labels?.[NAME] === nameOf(requestId) && !m.deleted).length, 1);
	made(await provider.release(first, "delete"));
});
