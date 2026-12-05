// The daemon's upload is its gzip (src/hosted/provider.ts daemonAt and #upload; src/hosted/scripts.ts install): made once
// per daemon file as it is read (fix 7's key and settle rule), beside the create and never in its way, and awaited by the
// upload alone; the install unpacks it as root, and the sha256 and held() checks read what it unpacked. Against the one
// fake host (test/fake-host.mjs) and the fake Orgo: no vendor.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import zlib, { gunzipSync } from "node:zlib";
import { DAEMON, fakeHost } from "./fake-host.mjs";
import { API, fakeOrgoApi, fakeOrgoChannel, KEY, WORKSPACE } from "./fake-orgo.mjs";

const { HostedProvider } = await import("../dist/hosted/provider.js");
const { computerNameFor } = await import("../dist/index.js");
const NAME = "agentrun.computer.name";
const { create: orgoProvider } = await import("../dist/orgo.js");

const SPEC = { image: "img", lifetimeMs: 600_000, network: "none" };
const TIMEOUTS = { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 1_000, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5, listedMs: 500, listedStableMs: 0, mountMs: 2_000 };
const ORGO_TIMEOUTS = { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 500, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5 };
const dir = mkdtempSync(join(tmpdir(), "computer-daemon-gzip-"));
test.after(() => rmSync(dir, { recursive: true, force: true }));

const pause = (ms) => new Promise((done) => setTimeout(done, ms));
let files = 0;
let requests = 0;

/** A daemon file of its own (the read cache is the process's, keyed by path): bytes that compress, as a binary does. */
function daemonFile(text = "a stand-in for computerd, linux/amd64\n") {
	const path = join(dir, `computerd-${++files}`);
	const bytes = Buffer.from(text.repeat(2_000));
	writeFileSync(path, bytes);
	return { path, bytes };
}

/**
 * zlib.gzip replaced while run runs, as the provider calls it: each call counted, and held until release() when hold is
 * set, or failed when fail is set; the real gzip otherwise.
 */
async function withGzip({ hold = false, fail = false } = {}, run) {
	const real = zlib.gzip;
	const calls = [];
	const held = [];
	zlib.gzip = (bytes, options, done) => {
		calls.push(bytes.length);
		if (fail) return void setImmediate(() => done(new Error("gzip ran out of memory")));
		const go = () => real(bytes, options, done);
		if (hold) held.push(go);
		else go();
	};
	syncBuiltinESMExports();
	try {
		return await run({ calls, release: () => held.splice(0).forEach((go) => go()), held });
	} finally {
		zlib.gzip = real;
		syncBuiltinESMExports();
	}
}

async function until(holds, ms = 2_000) {
	const end = Date.now() + ms;
	while (!holds() && Date.now() < end) await pause(5);
	return holds();
}

const made = (result) => {
	assert.equal(result.ok, true, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
	return result.value;
};

test("the daemon's upload is its gzip, through a file API and through exec alike: install unpacks it, and the daemon in place is the file's bytes", async () => {
	for (const fileApi of [true, false]) {
		const { path, bytes } = daemonFile();
		const fake = fakeHost({ fileApi });
		const provider = new HostedProvider(fake.host, { daemonPath: path, timeouts: TIMEOUTS });
		const ref = made(await provider.create(SPEC, { requestId: `gzip-${++requests}` }));
		assert.equal(fake.uploads.length, 1);
		const [upload] = fake.uploads;
		assert.equal(upload.through, fileApi ? "upload" : "exec");
		const sent = Buffer.from(upload.bytes);
		assert.ok(sent.length < bytes.length / 4, `the gzip went, ${sent.length} bytes for ${bytes.length}`);
		assert.deepEqual(gunzipSync(sent), bytes, "it unpacks to the daemon");
		assert.deepEqual(Buffer.from(fake.machines.get(ref.id).daemon.bytes), bytes, "the daemon in place is the file's bytes");
		await provider.release(ref, "delete");
	}
});

test("a gzip that arrives cut short or corrupted refuses the create in an install's words, and nothing of it is started", async () => {
	for (const [what, mangle] of [
		["cut short", (bytes) => bytes.subarray(0, bytes.length - 8)],
		["corrupted", (bytes) => Buffer.concat([bytes.subarray(0, 20), Buffer.alloc(bytes.length - 20, 0x41)])],
	]) {
		const { path } = daemonFile();
		const fake = fakeHost();
		const upload = fake.host.upload;
		fake.host.upload = (id, at, bytes, ctx) => upload.call(fake.host, id, at, mangle(Buffer.from(bytes)), ctx);
		const provider = new HostedProvider(fake.host, { daemonPath: path, timeouts: TIMEOUTS });
		const refused = await provider.create(SPEC, { requestId: `gzip-${++requests}` });
		assert.equal(refused.ok, false, what);
		assert.equal(refused.error.code, "refused", `${what}: ${refused.error.message}`);
		assert.match(refused.error.message, new RegExp(`installing the daemon at ${DAEMON} failed`), what);
		assert.ok(![...fake.machines.values()].some((m) => m.daemon !== undefined), `${what}: no daemon in place`);
	}
});

test("the gzip starts when the daemon is read and only the upload waits for it: the vendor's create answers while it is still running, and daemon_read never holds it", async () => {
	const { path, bytes } = daemonFile();
	await withGzip({ hold: true }, async ({ calls, release }) => {
		const fake = fakeHost();
		const provider = new HostedProvider(fake.host, { daemonPath: path, timeouts: TIMEOUTS });
		const marks = [];
		// Each step with the gzips started when it was marked.
		const started = new Map();
		const creating = provider.create(SPEC, { requestId: `gzip-${++requests}`, mark: (step) => (marks.push(step), started.set(step, calls.length)) });
		assert.ok(await until(() => marks.includes("create")), `the vendor's create answered while the gzip was held: ${marks.join(", ")}`);
		assert.equal(started.get("daemon_read"), 0, "the daemon's read is its read alone");
		assert.equal(started.get("create"), 1, "the gzip was started before the vendor's create, not at the upload");
		assert.equal(calls.length, 1);
		assert.ok(marks.indexOf("daemon_read") < marks.indexOf("create"), marks.join(", "));
		await pause(50);
		assert.deepEqual(fake.uploads, [], "no upload before the gzip is done");
		release();
		const ref = made(await creating);
		assert.equal(fake.uploads.length, 1);
		assert.deepEqual(gunzipSync(Buffer.from(fake.uploads[0].bytes)), bytes);
		await provider.release(ref, "delete");
	});
});

test("a start cut short while its gzip is still being made (a read that lists another instance's older machine of the request) sends nothing to the machine it deleted: no upload and no exec, through a file API or through exec", async () => {
	for (const fileApi of [true, false]) {
		const { path } = daemonFile();
		const requestId = `gzip-cut-${++requests}`;
		const name = computerNameFor(requestId);
		const hook = { onStep: async () => {} };
		const fake = fakeHost({ fileApi, onStep: (step, machine) => hook.onStep(step, machine) });
		const provider = new HostedProvider(fake.host, { daemonPath: path, timeouts: TIMEOUTS });
		// A computer made first and let go: its daemon and init give the racing machine an up computer's answers.
		const donorRef = made(await provider.create(SPEC, { requestId: `gzip-donor-${++requests}` }));
		const donor = fake.machines.get(donorRef.id);
		const up = { daemon: { ...donor.daemon }, init: { ...donor.init } };
		made(await provider.release(donorRef, "delete"));
		await withGzip({ hold: true }, async ({ calls, release }) => {
			let other;
			let lists = 0;
			hook.onStep = async (step) => {
				// The read after the vendor's answer (the request's second listing) lists another instance's older machine.
				if (step !== "list" || ++lists !== 2) return;
				const ours = [...fake.machines.values()].find((m) => m.labels?.[NAME] === name && !m.deleted);
				other = fake.add({ labels: ours.request.labels, image: ours.image });
				other.createdAt = new Date(0);
				other.daemon = { ...up.daemon };
				other.init = { ...up.init };
			};
			const creating = provider.create(SPEC, { requestId });
			const mine = () => [...fake.machines.values()].find((m) => m.labels?.[NAME] === name && m !== other);
			assert.ok(await until(() => mine()?.deleted === true), `the read deleted this create's machine while its gzip was held (fileApi ${fileApi})`);
			assert.equal(calls.length, 1, "its gzip was started, and is still held");
			// The gzip ends only after the delete: a start still waiting on it would upload into the deleted machine now.
			release();
			const answer = made(await creating);
			assert.equal(answer.id, other.id, "the older machine is the request's computer");
			await pause(100);
			const id = mine().id;
			const gone = fake.calls.findIndex(([what, of]) => what === "delete" && of === id);
			assert.ok(gone >= 0, "this create's machine was deleted");
			const after = fake.calls.slice(gone).filter(([what, of]) => of === id && (what === "upload" || what.startsWith("exec ") || what.startsWith("once ")));
			assert.deepEqual(after, [], `nothing reaches the deleted machine (fileApi ${fileApi})`);
			assert.ok(!fake.uploads.some(({ machine }) => machine === id), "no upload into it at all");
			made(await provider.release(answer, "delete"));
		});
	}
});

test("a create aborted while its gzip is still being made answers aborted without waiting for the gzip, and sends nothing to its machine: through a file API and through exec", async () => {
	for (const fileApi of [true, false]) {
		const { path } = daemonFile();
		const fake = fakeHost({ fileApi });
		const provider = new HostedProvider(fake.host, { daemonPath: path, timeouts: TIMEOUTS });
		await withGzip({ hold: true }, async ({ calls, release }) => {
			const stop = new AbortController();
			const marks = [];
			const creating = provider.create(SPEC, { requestId: `gzip-abort-${++requests}`, signal: stop.signal, mark: (step) => marks.push(step) });
			assert.ok(await until(() => marks.includes("create")), `the vendor made the machine while the gzip was held (fileApi ${fileApi}): ${marks.join(", ")}`);
			await pause(50);
			assert.equal(calls.length, 1, "its gzip was started, and is still held");
			stop.abort();
			// The answer comes while the gzip is still held: a start that waits on the gzip alone would answer only once it ends.
			const answered = await Promise.race([creating, pause(1_000).then(() => "still waiting on the gzip")]);
			release();
			assert.notEqual(answered, "still waiting on the gzip", `an abort is answered without the gzip (fileApi ${fileApi})`);
			assert.equal(answered.ok, false);
			assert.equal(answered.error.code, "aborted", answered.error.message);
			await pause(100);
			const id = [...fake.machines.keys()][0];
			assert.deepEqual(
				fake.calls.filter(([what, of]) => of === id && (what === "upload" || what.startsWith("exec ") || what.startsWith("once "))),
				[],
				`nothing was sent to the machine (fileApi ${fileApi})`,
			);
			assert.deepEqual(fake.uploads, [], "no upload at all");
		});
	}
});

test("an unchanged, settled daemon is gzipped once for every create; a gzip that fails is never kept, and the next create makes it again", async () => {
	const { path, bytes } = daemonFile();
	// The file settles before it is first read, so its read (and its gzip) may be kept.
	await pause(3_100);
	await withGzip({}, async ({ calls }) => {
		const fake = fakeHost();
		const provider = new HostedProvider(fake.host, { daemonPath: path, timeouts: TIMEOUTS });
		for (let i = 0; i < 3; i++) await provider.release(made(await provider.create(SPEC, { requestId: `gzip-${++requests}` })), "delete");
		assert.equal(calls.length, 1, "one gzip for three creates");
		assert.equal(fake.uploads.length, 3);
		assert.ok(fake.uploads.every(({ bytes: sent }) => sent.buffer === fake.uploads[0].bytes.buffer), "each upload the one gzip kept");
	});
	const failing = daemonFile("another build\n");
	await pause(3_100);
	await withGzip({ fail: true }, async ({ calls }) => {
		const fake = fakeHost();
		const provider = new HostedProvider(fake.host, { daemonPath: failing.path, timeouts: TIMEOUTS });
		const refused = await provider.create(SPEC, { requestId: `gzip-${++requests}` });
		assert.equal(refused.ok, false);
		assert.match(refused.error.message, /gzip ran out of memory/);
		assert.deepEqual(fake.uploads, [], "nothing was uploaded");
		assert.equal(calls.length, 1);
	});
	await withGzip({}, async ({ calls }) => {
		const fake = fakeHost();
		const provider = new HostedProvider(fake.host, { daemonPath: failing.path, timeouts: TIMEOUTS });
		const ref = made(await provider.create(SPEC, { requestId: `gzip-${++requests}` }));
		assert.equal(calls.length, 1, "the failed gzip was not kept: this create made its own");
		assert.deepEqual(gunzipSync(Buffer.from(fake.uploads[0].bytes)), Buffer.from("another build\n".repeat(2_000)));
		await provider.release(ref, "delete");
	});
	assert.ok(bytes.length > 0);
});

test("an Orgo create aborted while its gzip is still being made answers aborted and sends nothing to the computer: no upload, no command", async () => {
	const { path } = daemonFile();
	await withGzip({ hold: true }, async ({ calls, release }) => {
		const api = fakeOrgoApi();
		const channel = fakeOrgoChannel();
		const provider = orgoProvider({ apiKey: KEY, workspaceId: WORKSPACE, apiUrl: API, fetch: api.fetch, channel, daemonPath: path, timeouts: ORGO_TIMEOUTS });
		const stop = new AbortController();
		const creating = provider.create({ image: "linux", lifetimeMs: 30 * 60_000, network: "none", labels: { "agentrun.run": "run-1", "agentrun.epoch": "1" } }, { requestId: `gzip-orgo-cut-${++requests}`, signal: stop.signal });
		assert.ok(await until(() => api.computers.size === 1), "Orgo made the computer while the gzip was held");
		await pause(50);
		assert.equal(calls.length, 1, "its gzip was started, and is still held");
		stop.abort();
		await pause(20);
		release();
		const result = await creating;
		assert.equal(result.ok, false);
		assert.equal(result.error.code, "aborted", result.error.message);
		await pause(100);
		assert.deepEqual(channel.calls.map(({ op }) => op).filter((op) => op === "upload" || op === "run" || op === "start"), [], "nothing was sent to the computer");
	});
});

test("an Orgo create uploads the daemon's gzip too: its install is the same script", async () => {
	const { path, bytes } = daemonFile();
	const api = fakeOrgoApi();
	const channel = fakeOrgoChannel();
	const provider = orgoProvider({ apiKey: KEY, workspaceId: WORKSPACE, apiUrl: API, fetch: api.fetch, channel, daemonPath: path, timeouts: ORGO_TIMEOUTS });
	made(await provider.create({ image: "linux", lifetimeMs: 30 * 60_000, network: "none", labels: { "agentrun.run": "run-1", "agentrun.epoch": "1" } }, { requestId: `gzip-orgo-${++requests}` }));
	const uploads = channel.calls.filter(({ op }) => op === "upload");
	assert.equal(uploads.length, 1);
	assert.ok(uploads[0].size < bytes.length / 4, `the gzip went, ${uploads[0].size} bytes for ${bytes.length}`);
	assert.deepEqual(gunzipSync(uploads[0].bytes), bytes);
});
