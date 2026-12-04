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

test("the first read's verdict alone cuts a start that never reaches hello: with this machine's upload hung, the older machine the first read lists is answered well inside uploadMs", async () => {
	const requestId = requestOf();
	let ctx;
	let other;
	ctx = await setup({
		timeouts: { uploadMs: 10_000 },
		onStep: async (step, machine) => {
			const ours = machine !== undefined && machine.labels?.[NAME] === nameOf(requestId) && machine !== other;
			// This machine's upload never ends: only the first read's verdict can end the start before uploadMs.
			if (step === "upload" && ours) return new Promise(() => {});
			if (step === "list" && ctx.listed() === 2 && other === undefined) other = racer(ctx.fake, ctx.donor, requestId);
		},
	});
	const began = Date.now();
	const answer = made(await ctx.provider.create(SPEC, { requestId }));
	const took = Date.now() - began;
	assert.equal(answer.id, other.id, "the older machine is the request's computer");
	assert.ok(took < 3_000, `answered in ${took} ms, not at uploadMs`);
	assert.deepEqual(ctx.fake.live().map((m) => m.id), [other.id], "one machine of the request left");
	made(await ctx.provider.release(answer, "delete"));
});

test("a read that keeps the older machine without having read this one (left out of the listing, its read by id failing) still sees this one deleted, by create's own delete", async () => {
	const requestId = requestOf();
	let ctx;
	let other;
	ctx = await setup({
		onStep: (step, machine) => {
			const ours = machine !== undefined && machine.labels?.[NAME] === nameOf(requestId) && machine !== other;
			if (step === "list" && ctx.listed() === 2 && other === undefined) {
				other = racer(ctx.fake, ctx.donor, requestId);
				// This machine is not listed yet.
				for (const m of ofRequest(ctx.fake, requestId)) if (m !== other) m.hidden = 10;
			}
			// And no read of it by id answers once the older is there.
			if (step === "get" && ours && other !== undefined) throw new Error("503: the vendor's read is down");
		},
	});
	const answer = made(await ctx.provider.create(SPEC, { requestId }));
	assert.equal(answer.id, other.id, "the older machine is the request's computer");
	const mine = ofRequest(ctx.fake, requestId).filter((m) => m.id !== other.id);
	assert.equal(mine.length, 1, "this create made one machine");
	assert.equal(mine[0].deleted, true, "and it was deleted");
	made(await ctx.provider.release(answer, "delete"));
});

test("three machines of one request: the first read keeps the middle one, the last read the oldest and deletes the middle; the later read decides: the oldest is answered, the middle and this one each deleted once", async () => {
	const requestId = requestOf();
	const marks = [];
	let ctx;
	let middle;
	let oldest;
	ctx = await setup({
		onStep: async (step) => {
			if (step !== "list") return;
			if (ctx.listed() === 2 && middle === undefined) {
				// The first read lists another instance's machine, older than this create's.
				middle = racer(ctx.fake, ctx.donor, requestId);
				middle.createdAt = new Date(1_000);
			}
			if (ctx.listed() === 3 && oldest === undefined) {
				// The last read, once the first has kept the middle one (and deleted this create's), lists a third, the oldest.
				await whenOr(() => marks.includes("converge"), 1_000);
				oldest = ctx.fake.add({ labels: middle.labels, image: middle.image });
				oldest.daemon = { ...ctx.donor.daemon };
				oldest.init = { ...ctx.donor.init };
				oldest.createdAt = new Date(0);
			}
		},
	});
	const created = await ctx.provider.create(SPEC, { requestId, mark: (step) => marks.push(step) });
	assert.notEqual(created.ok ? "" : created.error.code, "exists", created.ok ? "" : created.error.message);
	const answer = made(created);
	assert.equal(answer.id, oldest.id, "the oldest machine is the request's computer");
	const deletes = (id) => ctx.fake.calls.filter(([name, of]) => name === "delete" && of === id).length;
	const mine = ofRequest(ctx.fake, requestId).find((m) => m !== middle && m !== oldest);
	assert.deepEqual([deletes(mine.id), deletes(middle.id), deletes(oldest.id)], [1, 1, 0], "this one and the middle each deleted once, the oldest never");
	assert.deepEqual(ctx.fake.live().map((m) => m.id), [oldest.id], "one machine of the request left");
	made(await ctx.provider.release(answer, "delete"));
});

/** Another instance's machine of the request, made like `like` and up, created at `at` (ms since the epoch). */
function upLike(ctx, like, at) {
	const m = ctx.fake.add({ labels: like.labels, image: like.image });
	m.daemon = { ...ctx.donor.daemon };
	m.init = { ...ctx.donor.init };
	m.createdAt = new Date(at);
	return m;
}

test("the oldest kept machine no read deleted is answered, whichever read kept it: the first read keeps the oldest, the last read, its listing leaving the oldest out, keeps a newer one", async () => {
	const requestId = requestOf();
	const marks = [];
	let ctx;
	let oldest;
	let newer;
	ctx = await setup({
		onStep: async (step) => {
			if (step !== "list") return;
			if (ctx.listed() === 2 && oldest === undefined) {
				// The first read lists another instance's machine, the oldest: it keeps it and deletes this create's.
				oldest = racer(ctx.fake, ctx.donor, requestId);
				oldest.createdAt = new Date(0);
			}
			if (ctx.listed() === 3 && newer === undefined) {
				// The last read, once the first has ended, lists a third instance's newer machine, and leaves the oldest out.
				await whenOr(() => marks.includes("converge"), 1_000);
				newer = upLike(ctx, oldest, 1_000);
				oldest.hidden = 1;
			}
		},
	});
	const answer = made(await ctx.provider.create(SPEC, { requestId, mark: (step) => marks.push(step) }));
	assert.equal(answer.id, oldest.id, "the oldest machine is the request's computer, never the newer the last read kept");
	const deletes = (id) => ctx.fake.calls.filter(([name, of]) => name === "delete" && of === id).length;
	const mine = ofRequest(ctx.fake, requestId).find((m) => m !== oldest && m !== newer);
	assert.deepEqual([deletes(mine.id), deletes(oldest.id)], [1, 0], "this create's machine deleted once, the oldest never");
	made(await ctx.provider.release(answer, "delete"));
});

test("a kept machine a read deleted is passed over: the last read keeps the middle one, the first read, its listing held until then, keeps the oldest and deletes the middle; the oldest is answered", async () => {
	const requestId = requestOf();
	const marks = [];
	let ctx;
	let middle;
	let oldest;
	ctx = await setup({
		onStep: async (step) => {
			if (step !== "list" || ctx.listed() !== 2 || middle !== undefined) return;
			// The first read's listing: the middle one is there; the listing answers only once the last read has kept it
			// (and deleted this create's), and by then the oldest is there too.
			middle = racer(ctx.fake, ctx.donor, requestId);
			middle.createdAt = new Date(1_000);
			await whenOr(() => marks.includes("converge.last"), 1_000);
			oldest = upLike(ctx, middle, 0);
		},
	});
	const created = await ctx.provider.create(SPEC, { requestId, mark: (step) => marks.push(step) });
	assert.notEqual(created.ok ? "" : created.error.code, "exists", created.ok ? "" : created.error.message);
	const answer = made(created);
	assert.equal(answer.id, oldest.id, "the oldest machine is the request's computer");
	const deletes = (id) => ctx.fake.calls.filter(([name, of]) => name === "delete" && of === id).length;
	const mine = ofRequest(ctx.fake, requestId).find((m) => m !== middle && m !== oldest);
	assert.deepEqual([deletes(mine.id), deletes(middle.id), deletes(oldest.id)], [1, 1, 0], "this one and the middle each deleted once, the oldest never");
	assert.deepEqual(ctx.fake.live().map((m) => m.id), [oldest.id], "one machine of the request left");
	made(await ctx.provider.release(answer, "delete"));
});

test("a kept machine a failed read deleted is passed over: the first read keeps the middle one; the last read deletes it, then fails on a newer one's delete; the read once more answers the oldest", async () => {
	const requestId = requestOf();
	const marks = [];
	let ctx;
	let middle;
	let oldest;
	let newest;
	let refused = false;
	ctx = await setup({
		onStep: async (step, machine) => {
			if (step === "delete" && machine !== undefined && machine === newest && !refused) {
				refused = true;
				throw new Error("503: the vendor's delete is down");
			}
			if (step !== "list") return;
			if (ctx.listed() === 2 && middle === undefined) {
				middle = racer(ctx.fake, ctx.donor, requestId);
				middle.createdAt = new Date(1_000);
			}
			if (ctx.listed() === 3 && oldest === undefined) {
				// The last read, once the first has kept the middle one, lists the oldest and a newest, whose delete fails once:
				// the read deletes the middle, then fails.
				await whenOr(() => marks.includes("converge"), 1_000);
				oldest = upLike(ctx, middle, 0);
				newest = upLike(ctx, middle, 2_000);
			}
		},
	});
	const created = await ctx.provider.create(SPEC, { requestId, mark: (step) => marks.push(step) });
	assert.notEqual(created.ok ? "" : created.error.code, "exists", created.ok ? "" : created.error.message);
	const answer = made(created);
	assert.equal(answer.id, oldest.id, "the oldest machine is the request's computer");
	assert.equal(refused, true, "the last read's delete of the newest failed");
	assert.deepEqual(ctx.fake.live().map((m) => m.id), [oldest.id], "one machine of the request left");
	made(await ctx.provider.release(answer, "delete"));
});

test("the oldest kept machine is answered where the first read's kept machine is still there: the last read, its listing leaving the middle one out, keeps the oldest", async () => {
	const requestId = requestOf();
	const marks = [];
	let ctx;
	let middle;
	let oldest;
	ctx = await setup({
		onStep: async (step) => {
			if (step !== "list") return;
			if (ctx.listed() === 2 && middle === undefined) {
				middle = racer(ctx.fake, ctx.donor, requestId);
				middle.createdAt = new Date(1_000);
			}
			if (ctx.listed() === 3 && oldest === undefined) {
				await whenOr(() => marks.includes("converge"), 1_000);
				oldest = upLike(ctx, middle, 0);
				middle.hidden = 1;
			}
		},
	});
	const answer = made(await ctx.provider.create(SPEC, { requestId, mark: (step) => marks.push(step) }));
	assert.equal(answer.id, oldest.id, "the oldest machine, the last read's, is the request's computer");
	const mine = ofRequest(ctx.fake, requestId).find((m) => m !== middle && m !== oldest);
	assert.equal(mine.deleted, true, "this create's machine deleted");
	made(await ctx.provider.release(answer, "delete"));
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

test("the last convergence read starts at the bridge's hello: its listing is asked while the reads from inside are still held", async () => {
	const requestId = requestOf();
	let ctx;
	let seen;
	ctx = await setup({
		onStep: async (step, machine) => {
			if (step !== "exec.run" || machine?.labels?.[NAME] !== nameOf(requestId) || seen !== undefined) return;
			// The gate's probe inside, held: the request's listing, the first read and the last are asked before it ends.
			await whenOr(() => ctx.listed() >= 3, 1_000);
			seen = ctx.listed();
		},
	});
	const ref = made(await ctx.provider.create(SPEC, { requestId }));
	assert.equal(seen, 3, "the last read's listing was asked while the probe inside was held");
	made(await ctx.provider.release(ref, "delete"));
});

test("a racing instance's older machine first listed at the last read is settled before the answer: the older answered, this create's machine deleted", async () => {
	const requestId = requestOf();
	let ctx;
	let other;
	ctx = await setup({
		onStep: (step) => {
			if (step === "list" && ctx.listed() === 3 && other === undefined) other = racer(ctx.fake, ctx.donor, requestId);
		},
	});
	const answer = made(await ctx.provider.create(SPEC, { requestId }));
	assert.equal(answer.id, other.id, "the older machine is the request's computer");
	assert.deepEqual(ctx.fake.live().map((m) => m.id), [other.id], "one machine of the request left");
	made(await ctx.provider.release(answer, "delete"));
});

test("a racing instance's older machine first listed after the last read began and before the reads from inside end: this create answers its own, and the listing's check from the answer on deletes it, with a note", async () => {
	const requestId = requestOf();
	const marks = [];
	const notes = [];
	let told;
	const said = new Promise((done) => (told = done));
	let ctx;
	let other;
	ctx = await setup({
		onNote: (note) => {
			if (!note.note.startsWith("the listing by the labels")) return;
			notes.push(note);
			told(note);
		},
		onStep: async (step, machine) => {
			if (step !== "exec.run" || machine?.labels?.[NAME] !== nameOf(requestId) || other !== undefined) return;
			await whenOr(() => marks.includes("converge.last"), 300);
			other = racer(ctx.fake, ctx.donor, requestId);
		},
	});
	const answer = made(await ctx.provider.create(SPEC, { requestId, mark: (step) => marks.push(step) }));
	assert.notEqual(answer.id, other.id, "the last read had listed before the other machine was, so this create answered its own");
	const note = await Promise.race([said, pause(3_000).then(() => undefined)]);
	assert.ok(note !== undefined, "the listing's check said what it settled");
	assert.match(note.note, new RegExp(`shows ${other.id}, another machine of this request, which convergence keeps \\(the oldest\\), so ${answer.name} \\(machine ${answer.id}\\) was deleted$`));
	assert.deepEqual(ctx.fake.live().map((m) => m.id), [other.id], "the older alone is left");
	assert.equal(notes.length, 1);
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

test("the listing's check after the answer runs on the provider's own stop, never the caller's signal: a caller that aborts the moment create answers leaves it running, and it deletes this machine once an older one of the request is listed", async () => {
	const requestId = requestOf();
	const notes = [];
	let told;
	const said = new Promise((done) => (told = done));
	const ctx = await setup({
		// A check that polls on: the computer listed, but not yet for the whole window.
		timeouts: { listedMs: 5_000, listedStableMs: 2_000 },
		onNote: (note) => {
			if (!note.note.startsWith("the listing by the labels")) return;
			notes.push(note);
			told(note);
		},
	});
	const ending = new AbortController();
	const answer = made(await ctx.provider.create(SPEC, { requestId, signal: ending.signal }));
	ending.abort();
	const other = racer(ctx.fake, ctx.donor, requestId, false);
	const note = await Promise.race([said, pause(3_000).then(() => undefined)]);
	assert.ok(note !== undefined, "the check went on past the caller's abort and settled the request");
	assert.match(note.note, new RegExp(`shows ${other.id}, another machine of this request, which convergence keeps \\(the oldest\\), so ${answer.name} \\(machine ${answer.id}\\) was deleted$`));
	assert.deepEqual(ctx.fake.live().map((m) => m.id), [other.id], "the older alone is left");
	assert.equal(notes.length, 1);
});
