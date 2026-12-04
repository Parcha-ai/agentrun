// A hosted create's convergence reads beside its start (src/hosted/provider.ts #createBeside): on a host that is not
// dialed, does not look a name up whole (facts.labels.named) and for a computer with no Archil mount, the first read of
// the request's name runs from the vendor's answer beside the daemon's upload and start, and create answers once both
// have ended. A read that keeps another, older machine of the request cuts the start short: this create's machine is
// deleted and the older one answered. A dial host, a named host and an Archil computer keep the reads before and after
// the start. Against the one fake host (test/fake-host.mjs): no vendor.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { computerNameFor as nameOf } from "../dist/index.js";
import { deferred, fakeHost } from "./fake-host.mjs";

const { HostedProvider } = await import("../dist/hosted/provider.js");

const NAME = "agentrun.computer.name";
const SPEC = { image: "img", lifetimeMs: 600_000, network: "none" };
const TIMEOUTS = { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 1_000, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5, listedMs: 500, listedStableMs: 0, mountMs: 2_000 };
const dir = mkdtempSync(join(tmpdir(), "computer-create-beside-"));
const DAEMON_PATH = join(dir, "computerd");
writeFileSync(DAEMON_PATH, Buffer.from("a stand-in for computerd, linux/amd64\n"));
test.after(() => rmSync(dir, { recursive: true, force: true }));

const pause = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(what, ready, ms = 2_000) {
	const end = Date.now() + ms;
	while (!ready()) {
		if (Date.now() > end) assert.fail(`${what} did not happen within ${ms} ms`);
		await pause(2);
	}
}
/** A promise that settles once ready() holds, or after ms: a hold that never deadlocks the order it does not expect. */
async function whenOr(ready, ms) {
	const end = Date.now() + ms;
	while (!ready() && Date.now() < end) await pause(2);
}
const made = (result) => {
	assert.equal(result.ok, true, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
	return result.value;
};
let requests = 0;
const requestOf = () => `beside-${++requests}`;
const lists = (fake) => fake.calls.filter(([name]) => name === "list").length;
const ofRequest = (fake, requestId) => [...fake.machines.values()].filter((m) => m.labels?.[NAME] === nameOf(requestId));

/**
 * The fake host and a provider over it. onStep sees each host call and daemon request; `fake` is set before any runs.
 * A donor computer is made and released first on the same fake, so a test can give another instance's machine of its
 * request a daemon and an init that answer as an up computer's do.
 */
async function setup({ onStep = () => {}, timeouts = {}, facts = {}, onNote } = {}) {
	const hook = { onStep: () => {} };
	const fake = fakeHost({ facts, onStep: (step, machine) => hook.onStep(step, machine) });
	const provider = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: { ...TIMEOUTS, ...timeouts }, ...(onNote ? { onNote } : {}) });
	const giver = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	const ref = made(await giver.create(SPEC, { requestId: requestOf() }));
	const m = fake.machines.get(ref.id);
	const donor = { daemon: { ...m.daemon }, init: { ...m.init } };
	made(await giver.release(ref, "delete"));
	hook.onStep = onStep;
	// What the donor's create asked is not the test's.
	fake.calls.length = 0;
	fake.requests.length = 0;
	return { fake, provider, donor, listed: () => lists(fake) };
}

/** Another instance's machine of the request, older than any this create makes, up as an answered computer is. */
function racer(fake, donor, requestId, up = true) {
	const ours = ofRequest(fake, requestId).find((m) => !m.deleted);
	const other = fake.add({ labels: ours.request.labels, image: ours.image });
	other.createdAt = new Date(0);
	if (up) {
		other.daemon = { ...donor.daemon };
		other.init = { ...donor.init };
	}
	return other;
}

test("the first convergence read runs beside the start: with its listing held, the daemon is uploaded, its bridge opened and its inside read, and create answers only once the listing ends", async () => {
	const gate = deferred();
	let ctx;
	ctx = await setup({
		onStep: async (step) => {
			// The listing after the vendor's answer: the second of this create (the first is the request's, before it).
			if (step === "list" && ctx.listed() === 2) await gate.promise;
		},
	});
	const { fake, provider } = ctx;
	let answered = false;
	const creating = provider.create(SPEC, { requestId: requestOf() }).then((result) => ((answered = true), result));
	try {
		await until("the daemon's upload", () => fake.calls.some(([name]) => name === "upload"));
		await until("the bridge", () => fake.calls.some(([name]) => name === "exec stdio"));
		await until("the inside reads", () => fake.requests.some(({ method }) => method === "exec.run"));
		await pause(30);
		assert.equal(answered, false, "the answer waits for the convergence read it overlapped");
	} finally {
		gate.resolve();
	}
	const ref = made(await creating);
	made(await provider.release(ref, "delete"));
});

test("a racing instance's older machine the first read lists cuts the start short: this create's machine is deleted and the older answered, well inside helloMs though this machine's hello never answers", async () => {
	const requestId = requestOf();
	const hello = deferred();
	let ctx;
	let other;
	ctx = await setup({
		timeouts: { helloMs: 10_000 },
		onStep: async (step, machine) => {
			const ours = machine !== undefined && machine.labels?.[NAME] === nameOf(requestId) && machine !== other;
			if (step === "hello" && ours) {
				hello.resolve();
				// This machine's daemon never answers hello: only a cut start ends the wait before helloMs.
				return new Promise(() => {});
			}
			if (step === "list" && ctx.listed() === 2 && other === undefined) {
				// The first read after the vendor's answer, once this create's start has reached hello (or at once, where the
				// read comes before any start), lists another instance's machine of the request, older.
				await Promise.race([hello.promise, pause(300)]);
				other = racer(ctx.fake, ctx.donor, requestId);
			}
		},
	});
	const { fake, provider } = ctx;
	const began = Date.now();
	const answer = made(await provider.create(SPEC, { requestId }));
	const took = Date.now() - began;
	assert.equal(answer.id, other.id, "the older machine is the request's computer");
	assert.ok(took < 3_000, `answered in ${took} ms, not at helloMs`);
	const mine = ofRequest(fake, requestId).filter((m) => m.id !== other.id);
	assert.equal(mine.length, 1, "this create made one machine");
	assert.equal(mine[0].deleted, true, "and it was deleted");
	assert.deepEqual(fake.live().map((m) => m.id), [other.id], "one machine of the request left");
	made(await provider.release(answer, "delete"));
});

test("a start that fails after hello because an older instance deleted this machine, with the reads beside it listing neither, reads the name once more and answers the older", async () => {
	const requestId = requestOf();
	const marks = [];
	let ctx;
	let other;
	ctx = await setup({
		onStep: async (step, machine) => {
			const ours = machine !== undefined && machine.labels?.[NAME] === nameOf(requestId) && machine !== other;
			if (step !== "exec.run" || !ours || other !== undefined) return;
			// The gate's probe inside: once the last read has ended (or at once, where it comes after the start), another
			// instance lists its older machine and deletes this one, whose bridge ends.
			await whenOr(() => marks.includes("converge.last"), 300);
			other = racer(ctx.fake, ctx.donor, requestId);
			ctx.fake.vanish(machine.id, "end");
		},
	});
	const { fake, provider } = ctx;
	const answer = made(await provider.create(SPEC, { requestId, mark: (step) => marks.push(step) }));
	assert.equal(answer.id, other.id, "the older machine is the request's computer");
	assert.deepEqual(fake.live().map((m) => m.id), [other.id], "one machine of the request left");
	made(await provider.release(answer, "delete"));
});

test("a host that looks a name up whole (facts.labels.named) and an Archil computer keep the reads before and after the start: the first read ends before the machine is read, the last after the inside reads", async () => {
	const TOKEN = "tok-hosted-archil-0123456789abcdef";
	const ARCHIL = { image: "agentrun-archil", lifetimeMs: 600_000, network: "none", labels: { "agentrun.run": "r1", "agentrun.epoch": "3" }, mount: { kind: "archil", disk: "dsk-00000000000baf76", region: "aws-us-east-1", folder: "agents/a1/runs/r1/work", token: TOKEN } };
	const NAMED = { ...SPEC, labels: { "agentrun.run": "r1", "agentrun.epoch": "3" } };
	for (const [what, facts, spec] of [
		["named", { labels: { named: true } }, NAMED],
		["archil", {}, ARCHIL],
	]) {
		const { provider } = await setup({ facts });
		const marks = [];
		const ref = made(await provider.create(spec, { requestId: requestOf(), mark: (step) => marks.push(step) }));
		const at = (step) => marks.indexOf(step);
		assert.ok(at("converge") > at("create") && at("converge") < at("running"), `${what}: the first read before the machine is read: ${marks.join(", ")}`);
		assert.equal(marks.at(-1), "converge.last", `${what}: the last read after the inside reads: ${marks.join(", ")}`);
		assert.ok(at("inside") < at("converge.last"), `${what}: ${marks.join(", ")}`);
		made(await provider.release(ref, "delete"));
	}
});
