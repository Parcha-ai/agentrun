// A server and a runner of two releases whose daemon is one version: the built daemon is the bytes src/daemon-version.ts
// records, and a machine that fetches the server's daemon passes the other release's runner, new and dialing again. The
// other release is this build under another package version. COMPUTER_OTHER_RELEASE names an unpacked published package
// (npm pack @parcha/agentrun-computer@<version>, its package/ directory) to run the same cases against it as well. The
// vendor is the fake dial host; no network. Skipped without the built daemon, which CI's build job builds.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DAEMON_SHA256, DAEMON_VERSION } from "../dist/daemon-version.js";
import { AttachHub } from "../dist/index.js";
import { bootDial, fakeDialHost, PUBLIC_URL } from "./fake-dial-host.mjs";

const HERE = fileURLToPath(new URL("..", import.meta.url));
const daemonOf = (dir, arch = "amd64") => join(dir, "dist", `computerd-linux-${arch}`);
const NO_DAEMON = !existsSync(daemonOf(HERE)) && "no computerd-linux-amd64: run pnpm --filter @parcha/agentrun-computer run build:daemon (CI's build job does)";
const RUNS = NO_DAEMON || (process.arch !== "x64" && "the amd64 daemon says its version here, and this machine is not x86-64");

const TIMEOUTS = { requestMs: 2_000, createMs: 1_000, uploadMs: 2_000, execMs: 2_000, helloMs: 1_000, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5, listedMs: 500, listedStableMs: 0, mountMs: 2_000 };
const SPEC = { image: "img", lifetimeMs: 600_000, network: "none" };
const made = (result) => {
	assert.equal(result.ok, true, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
	return result.value;
};

const scratch = mkdtempSync(join(tmpdir(), "daemon-releases-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** A package's directory laid beside this one's dependencies, so its modules load; version: another package version. */
function laid(name, from, version) {
	const dir = join(scratch, name);
	cpSync(join(from, "dist"), join(dir, "dist"), { recursive: true });
	const manifest = JSON.parse(readFileSync(join(from, "package.json"), "utf8"));
	writeFileSync(join(dir, "package.json"), JSON.stringify({ ...manifest, ...(version ? { version } : {}) }));
	symlinkSync(join(HERE, "node_modules"), join(dir, "node_modules"));
	return dir;
}

test("the built daemon is the bytes recorded for its version, on both architectures", { skip: NO_DAEMON }, () => {
	for (const [arch, sha256] of Object.entries(DAEMON_SHA256)) assert.equal(createHash("sha256").update(readFileSync(daemonOf(HERE, arch))).digest("hex"), sha256, arch);
});

test("the built daemon says its own version, which is not the package's", { skip: RUNS }, () => {
	assert.equal(execFileSync(daemonOf(HERE), ["version"], { encoding: "utf8", env: {} }).trim(), DAEMON_VERSION);
	assert.notEqual(JSON.parse(readFileSync(join(HERE, "package.json"), "utf8")).version, DAEMON_VERSION);
});

/** One release as its runner and its server use it: its provider, its daemon's file and bytes, and what that daemon says. */
async function release(dir) {
	const { HostedProvider } = await import(pathToFileURL(join(dir, "dist/hosted/provider.js")).href);
	const path = daemonOf(dir);
	return { HostedProvider, path, bytes: readFileSync(path), says: execFileSync(path, ["version"], { encoding: "utf8", env: {} }).trim() };
}

/** `runner`'s provider over the fake vendor, its machines served by a server whose hub is `hub`. */
const providerOf = (runner, fake, tokens, hub) => new runner.HostedProvider(fake.host, { dial: { url: PUBLIC_URL, tokens, hub }, daemonPath: runner.path, timeouts: TIMEOUTS });
const answers = async (provider, ref) => {
	const connection = made(await provider.connect(ref));
	assert.deepEqual(made(await connection.client.call("ping", {})), {});
	await connection.close();
};

/** A machine of `runner` made while `server` serves the daemon. */
async function newMachine(runner, server) {
	const { fake, tokens, hub } = fakeDialHost({ daemon: server.bytes });
	const provider = providerOf(runner, fake, tokens, hub);
	const ref = made(await provider.create(SPEC, { requestId: "release-new" }));
	await answers(provider, ref);
	return { fake, tokens, ref };
}

const others = [["this build as another release", () => laid("other", HERE, "0.1.0-beta.999999")]];
if (process.env.COMPUTER_OTHER_RELEASE) others.push(["the published package given", () => laid("published", process.env.COMPUTER_OTHER_RELEASE)]);

for (const [what, lay] of others) {
	test(`a new machine and one that dials again pass a runner and a server of two releases, each way: ${what}`, { skip: RUNS }, async () => {
		const [here, other] = [await release(HERE), await release(lay())];
		assert.deepEqual([other.says, other.bytes.equals(here.bytes)], [here.says, true], "both ship one daemon");
		for (const [runner, server, way] of [[other, here, "their runner, this server"], [here, other, "this runner, their server"]]) {
			// A new machine: it fetches the server's daemon, and runs it only at the sha256 its runner expects.
			await newMachine(runner, server);
			// A machine made while both sides were one release; then the server is the other's. The machine fetches that
			// server's daemon, dials its hub, and both releases' runners take it.
			const { fake, tokens, ref } = await newMachine(runner, runner);
			const env = fake.calls.find(([call]) => call === "create")[1].boot.env;
			const hub = new AttachHub({ helloMs: 1_000 });
			assert.equal(bootDial(env, { tokens, hub }, { daemon: server.bytes }).dialed, true, `${way}: the machine runs the daemon it fetched again`);
			for (const one of [runner, server]) await answers(providerOf(one, fake, tokens, hub), ref);
		}
	});
}

test("a daemon of other bytes, or one that says another version, is still refused", { skip: RUNS }, async () => {
	const here = await release(HERE);
	const changed = Buffer.from(here.bytes);
	changed[changed.length - 1] ^= 1;
	const { fake, tokens, hub } = fakeDialHost({ daemon: changed });
	const other = await providerOf(here, fake, tokens, hub).create(SPEC, { requestId: "release-bytes" });
	assert.equal(other.ok, false, "a machine whose fetched daemon has another sha256 never dials");

	const { fake: vendor, tokens: minted, ref } = await newMachine(here, here);
	const again = new AttachHub({ helloMs: 1_000 });
	const env = vendor.calls.find(([call]) => call === "create")[1].boot.env;
	const { machine } = bootDial(env, { tokens: minted, hub: again }, { daemon: here.bytes });
	machine.box.hello = { ...machine.box.hello, version: `${DAEMON_VERSION.slice(0, -1)}9` };
	const refused = await providerOf(here, vendor, minted, again).connect(ref);
	assert.equal(refused.ok, false);
	assert.match(refused.error.message, new RegExp(`hello: the daemon reports version "?${DAEMON_VERSION.slice(0, -1)}9"?, expected ${DAEMON_VERSION}`));
});
