// The daemon binary a hosted create uploads (src/hosted/provider.ts daemonAt): read once per file as it is, and read
// again whenever the file changed, though a writer put its size and mtime back (npm's fixed mtime, rsync -t, cp -p):
// a create never uploads, nor holds the sha256 of, a daemon the file no longer is. Against the one fake host
// (test/fake-host.mjs): no vendor.
import assert from "node:assert/strict";
import fs, { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fakeHost } from "./fake-host.mjs";

const { HostedProvider } = await import("../dist/hosted/provider.js");

const SPEC = { image: "img", lifetimeMs: 600_000, network: "none" };
const TIMEOUTS = { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 1_000, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5, listedMs: 500, listedStableMs: 0, mountMs: 2_000 };
const dir = mkdtempSync(join(tmpdir(), "computer-daemon-read-"));
test.after(() => rmSync(dir, { recursive: true, force: true }));

/** A fixed mtime, as npm gives every file it unpacks: a whole second, so every filesystem holds it exactly. */
const FIXED = 499_162_500;
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
let requests = 0;

/** The daemon bytes this create's machine was given. */
async function uploaded(provider, fake) {
	const created = await provider.create(SPEC, { requestId: `daemon-read-${++requests}` });
	assert.equal(created.ok, true, created.ok ? "" : `${created.error.code}: ${created.error.message}`);
	const bytes = fake.machines.get(created.value.id).daemon.bytes;
	assert.equal((await provider.release(created.value, "delete")).ok, true);
	return Buffer.from(bytes).toString("utf8");
}

/** The file at path written in place (its inode kept), the same size, and its mtime put back to FIXED. */
function rewrite(path, text) {
	writeFileSync(path, text);
	utimesSync(path, FIXED, FIXED);
}

test("a daemon rewritten in place, the same size and its mtime put back, is read again: the next create uploads the new bytes", async () => {
	const path = join(dir, "computerd-rewritten");
	rewrite(path, "computerd, build A\n");
	const fake = fakeHost();
	const provider = new HostedProvider(fake.host, { daemonPath: path, timeouts: TIMEOUTS });
	// The file settles before it is first read, so the read may be kept.
	await pause(3_100);
	assert.equal(await uploaded(provider, fake), "computerd, build A\n");
	rewrite(path, "computerd, build B\n");
	assert.equal(await uploaded(provider, fake), "computerd, build B\n", "the rewritten daemon, never the one read before");
});

test("creates of an unchanged, settled daemon read it once: the first opens the file, the rest are given what it read", async () => {
	const path = join(dir, "computerd-settled");
	writeFileSync(path, "computerd, settled\n");
	await pause(3_100);
	const opens = [];
	const openSync = fs.openSync;
	fs.openSync = (...args) => {
		if (args[0] === path) opens.push(args[0]);
		return openSync(...args);
	};
	syncBuiltinESMExports();
	try {
		const fake = fakeHost();
		const provider = new HostedProvider(fake.host, { daemonPath: path, timeouts: TIMEOUTS });
		for (let i = 0; i < 3; i++) assert.equal(await uploaded(provider, fake), "computerd, settled\n");
	} finally {
		fs.openSync = openSync;
		syncBuiltinESMExports();
	}
	assert.equal(opens.length, 1, "the file was opened once for three creates");
});

test("a create or a bake with no daemon at daemonPath is no_daemon, naming the file and how this checkout builds it, and makes no machine", async () => {
	const path = join(dir, "computerd-never-built");
	const fake = fakeHost();
	const provider = new HostedProvider(fake.host, { daemonPath: path, timeouts: TIMEOUTS });
	const words = `no daemon binary at ${path}: run \`pnpm --filter @parcha/agentrun-computer run build:daemon\``;
	const created = await provider.create(SPEC, { requestId: "daemon-read-never-built" });
	assert.equal(created.ok, false);
	assert.deepEqual([created.error.code, created.error.message], ["no_daemon", words]);
	const baked = await provider.bakeImage("img");
	assert.equal(baked.ok, false);
	assert.deepEqual([baked.error.code, baked.error.message], ["no_daemon", words]);
	// The create looks for a machine its request made before (a listing); it makes none.
	assert.deepEqual(fake.calls.filter(([what]) => what !== "list"), []);
	assert.equal(fake.machines.size, 0);
});

test("a daemon rewritten in place before each create, the same size and its mtime put back each time, is never served stale", async () => {
	const path = join(dir, "computerd-churned");
	const fake = fakeHost();
	const provider = new HostedProvider(fake.host, { daemonPath: path, timeouts: TIMEOUTS });
	for (let i = 0; i < 5; i++) {
		rewrite(path, `computerd, build ${i}\n`);
		assert.equal(await uploaded(provider, fake), `computerd, build ${i}\n`, `build ${i}`);
	}
});
