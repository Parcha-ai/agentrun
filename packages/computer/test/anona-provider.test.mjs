// The Anona Compute provider without a vendor fake: what it changes of E2B's host (a Linux sandbox from `base`, /opt root's
// alone, no seed snapshot, no spec build, its own domain and descriptor), the key and the domain on every SDK call, and the
// conformance module's names. Everything else is E2B's host, whose own tests are e2b-provider.test.mjs. The Sandbox class
// here only records what it is given and throws: no sandbox exists, nothing reaches the network, and no key is read.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { kindRefusals } from "../dist/index.js";
import * as registry from "../dist/providers.js";

const anona = await import("../dist/anona.js");
const { AnonaProvider, create } = anona;
const { E2BProvider } = await import("../dist/e2b.js");
const { ANONA } = await import("../dist/descriptors/index.js");
const { ANONA_ENV: ENV, settingsFromEnv, conformanceImage, conformanceNotes, createProvider, createHost, sweepScope } = await import("../dist/conformance/anona.js");

const KEY = "anona_fake_computer_key_0123456789";
const BARE = "anona_bare_key_must_never_be_used";
const dir = mkdtempSync(join(tmpdir(), "computer-anona-"));
const DAEMON_PATH = join(dir, "computerd");
writeFileSync(DAEMON_PATH, Buffer.from("a stand-in for computerd, linux/amd64\n"));
test.after(() => rmSync(dir, { recursive: true, force: true }));

class AuthenticationError extends Error {
	name = "AuthenticationError";
}

/** The SDK's Sandbox slice as a recorder: every static records its name and arguments, then throws the SDK's AuthenticationError. */
function recorder(extra = {}) {
	const calls = [];
	const refuse = (name) =>
		async (...args) => {
			calls.push([name, ...args]);
			throw new AuthenticationError("401: Invalid API key");
		};
	const Sandbox = {
		create: refuse("Sandbox.create"),
		connect: refuse("Sandbox.connect"),
		getInfo: refuse("Sandbox.getInfo"),
		setTimeout: refuse("Sandbox.setTimeout"),
		kill: refuse("Sandbox.kill"),
		list(opts) {
			calls.push(["Sandbox.list", opts]);
			return { hasNext: true, nextItems: refuse("paginator.nextItems") };
		},
		...extra,
	};
	return { calls, Sandbox };
}

function setup(options = {}, extra = {}) {
	const rec = recorder(extra);
	const provider = new AnonaProvider({ apiKey: KEY, Sandbox: rec.Sandbox, daemonPath: DAEMON_PATH, ...options });
	return { rec, provider };
}

test("an Anona computer is a Linux sandbox: kind linux, daemon child, exec files and processes, network none, open and a list, envd's port, microVM", () => {
	const { provider } = setup();
	const caps = provider.capabilities();
	assert.deepEqual(
		{ kind: caps.kind, os: caps.os, daemon: caps.daemon, lifetime: caps.lifetime, isolation: caps.isolation, network: caps.network, release: caps.release, vendorAgentPorts: caps.vendorAgentPorts, groups: caps.groups },
		{ kind: "linux", os: "linux", daemon: "child", lifetime: "vendor", isolation: "microvm", network: ["none", "open", "allow"], release: ["delete"], vendorAgentPorts: [49983], groups: ["exec", "files", "processes"] },
	);
	assert.deepEqual(kindRefusals(caps), []);
	assert.equal(provider.id, "anona");
	assert.ok(provider instanceof E2BProvider, "E2B's provider, configured");
	assert.deepEqual(caps.mount.filter((kind) => kind !== "sync"), [], "no Archil mount: Anona's templates are not the box image");
});

test("no desktop: the descriptor declares only a Linux sandbox, and a desktop is refused in words before any call", () => {
	assert.deepEqual(ANONA.capabilities.map((one) => one.kind), ["linux"]);
	assert.throws(() => setup({ kind: "desktop" }), (error) => error.message === "Anona Compute offers no desktop computer" && !error.message.includes(KEY));
});

test("/opt is root's alone beside E2B's paths: Anona's templates let the sandbox user own it", () => {
	const { provider } = setup();
	assert.deepEqual(provider.host.facts.rootOnly, ["/usr/local", "/usr/bin/envd", "/etc/inittab", "/opt"]);
	// E2B's own list is unchanged.
	assert.deepEqual(new E2BProvider({ apiKey: KEY, Sandbox: recorder().Sandbox, daemonPath: DAEMON_PATH }).host.facts.rootOnly, ["/usr/local", "/usr/bin/envd", "/etc/inittab"]);
});

test("a seed snapshot is made, and create's network block states egress (an empty denyOut), so Anona applies the computer's internet setting on a create from the seed", async () => {
	const snapshots = { createSnapshot: async () => ({ snapshotId: "x" }), deleteSnapshot: async () => true, listSnapshots: () => ({ hasNext: false, nextItems: async () => [] }) };
	assert.equal(typeof setup({}, snapshots).provider.host.bake?.snapshot, "function");
	for (const egress of [true, false]) {
		const { rec, provider } = setup();
		await assert.rejects(provider.host.create({ image: "base", lifetimeMs: 60_000, labels: {}, egress }, { timeoutMs: 1000 }));
		const [, , options] = rec.calls.find(([name]) => name === "Sandbox.create");
		assert.equal(options.allowInternetAccess, egress);
		assert.deepEqual(options.network, { allowPublicTraffic: false, denyOut: [] });
	}
	// E2B's own host sends the block as before.
	const e2b = recorder();
	await assert.rejects(new E2BProvider({ apiKey: KEY, Sandbox: e2b.Sandbox, daemonPath: DAEMON_PATH }).host.create({ image: "base", lifetimeMs: 60_000, labels: {}, egress: true }, { timeoutMs: 1000 }));
	assert.deepEqual(e2b.calls.find(([name]) => name === "Sandbox.create")[2].network, { allowPublicTraffic: false });
});

test("no image is built from a spec: the SDK's Template is not used, even when the SDK has one", () => {
	const Template = Object.assign(() => ({}), { build: async () => {}, exists: async () => false });
	const made = new AnonaProvider({ apiKey: KEY, Sandbox: recorder().Sandbox, Template, daemonPath: DAEMON_PATH });
	assert.equal(made.host.buildImage, undefined);
	assert.equal(made.host.hasImage, undefined);
	assert.equal(typeof new E2BProvider({ apiKey: KEY, Sandbox: recorder().Sandbox, Template, daemonPath: DAEMON_PATH }).host.buildImage, "function");
	assert.deepEqual(ANONA.images, { names: "an Anona Compute template's name", builds: false });
});

test("every SDK call goes to Anona's domain and API with the key given, and the descriptor and the provider declare the same things", async () => {
	const { rec, provider } = setup();
	assert.deepEqual(await provider.list({}), { ok: false, error: (await provider.list({})).error });
	const [name, opts] = rec.calls[0];
	assert.equal(name, "Sandbox.list");
	assert.deepEqual({ apiKey: opts.apiKey, domain: opts.domain, apiUrl: opts.apiUrl, httpVersion: opts.httpVersion }, { apiKey: KEY, domain: "compute.anonalabs.com", apiUrl: "https://api.compute.anonalabs.com", httpVersion: "1.1" });
	const other = recorder();
	await new AnonaProvider({ apiKey: KEY, Sandbox: other.Sandbox, daemonPath: DAEMON_PATH, domain: "staging.example.test" }).list({});
	assert.deepEqual([other.calls[0][1].domain, other.calls[0][1].apiUrl], ["staging.example.test", "https://api.staging.example.test"]);
	assert.deepEqual(ANONA.keys, [{ name: "ANONA_API_KEY", option: "apiKey", required: true }]);
});

test("prepareImage answers `base`, or the template options.template names; a name that is no template is refused in Anona's words", async () => {
	assert.deepEqual(await setup().provider.prepareImage(), { ok: true, value: "base" });
	assert.deepEqual(await setup({ template: " python " }).provider.prepareImage(), { ok: true, value: "python" });
	assert.throws(() => setup({ template: "not a template" }), (error) => /^the Anona Compute template \(template\) is the name or id of an Anona Compute template, such as "base", not "not a template"$/.test(error.message));
	assert.deepEqual(setup().provider.host.check({ image: "bad template!" }).map((one) => one.field), ["image"]);
	assert.deepEqual(setup().provider.host.check({ image: "base" }), []);
	assert.equal(ANONA.prepareImage, true);
});

test("the key is the caller's alone: a missing one is refused in words naming Anona, E2B_API_KEY is never a fallback, and nothing is called", async () => {
	const { calls, Sandbox } = recorder();
	assert.throws(() => new AnonaProvider({ Sandbox, daemonPath: DAEMON_PATH }), (error) => error.message.startsWith("options.apiKey, the Anona Compute API key, is required"));
	const previous = [process.env.E2B_API_KEY, process.env.ANONA_API_KEY];
	process.env.E2B_API_KEY = BARE;
	process.env.ANONA_API_KEY = BARE;
	try {
		await assert.rejects(create({ Sandbox, daemonPath: DAEMON_PATH }), /options\.apiKey/);
	} finally {
		for (const [name, value] of [["E2B_API_KEY", previous[0]], ["ANONA_API_KEY", previous[1]]]) value === undefined ? delete process.env[name] : (process.env[name] = value);
	}
	assert.deepEqual(calls, []);
});

test("the ambient E2B_SANDBOX_URL is refused, as on E2B, in Anona's name", () => {
	const before = process.env.E2B_SANDBOX_URL;
	process.env.E2B_SANDBOX_URL = "https://sandbox.example.test";
	try {
		assert.throws(() => setup(), (error) => error.message.startsWith("the Anona Compute provider refuses to start while E2B_SANDBOX_URL is set"));
	} finally {
		before === undefined ? delete process.env.E2B_SANDBOX_URL : (process.env.E2B_SANDBOX_URL = before);
	}
});

test("the registry loads it by id, its descriptor is the one the provider reads, and it declares what the provider does", async () => {
	assert.equal(registry.isProviderId("anona"), true);
	assert.equal(registry.descriptorOf("anona"), ANONA);
	const module = await registry.providerModule("anona");
	assert.equal(module.create, create);
	const provider = await registry.providerFor("anona", { apiKey: KEY, Sandbox: recorder().Sandbox, daemonPath: DAEMON_PATH });
	assert.ok(provider instanceof AnonaProvider);
	assert.deepEqual(provider.capabilities().network, [...ANONA.network]);
	assert.equal(typeof provider.prepareImage, "function");
	assert.equal(typeof provider.port, "function", "the descriptor declares ports and the host opens them");
});

test("create loads the e2b SDK in Anona's words: the package name is the SDK's, the vendor's label is Anona Compute's", async () => {
	const source = readFileSync(new URL("../dist/e2b.js", import.meta.url), "utf8");
	assert.match(source, /vendorSdk\(variant\.descriptor\.label, "e2b"\)/);
	assert.equal(typeof create, "function");
});

test("the conformance module's names are COMPUTER_ANONA_*, its live switch is AGENTRUN_COMPUTER_LIVE_ANONA, and it never reads ANONA_API_KEY or E2B_API_KEY", () => {
	const { live, ...names } = ENV;
	assert.equal(live, "AGENTRUN_COMPUTER_LIVE_ANONA");
	for (const name of Object.values(names)) assert.match(name, /^COMPUTER_ANONA_[A-Z0-9_]+$/);
	assert.equal(ENV.key, "COMPUTER_ANONA_API_KEY");
	assert.deepEqual(settingsFromEnv({ [ENV.key]: KEY }), { apiKey: KEY });
	assert.throws(() => settingsFromEnv({ ANONA_API_KEY: BARE, E2B_API_KEY: BARE }), (error) => error.message.includes("COMPUTER_ANONA_API_KEY") && !error.message.includes(BARE));
	assert.deepEqual(settingsFromEnv({ [ENV.key]: KEY, [ENV.domain]: "staging.example.test", [ENV.daemon]: "/x/computerd", [ENV.user]: "2510:2510", [ENV.maxLifetimeMs]: "600000" }), {
		apiKey: KEY,
		domain: "staging.example.test",
		daemonPath: "/x/computerd",
		daemonUser: "2510:2510",
		maxLifetimeMs: 600_000,
	});
	assert.throws(() => settingsFromEnv({ [ENV.key]: KEY, [ENV.maxLifetimeMs]: "soon" }), /whole number of milliseconds/);
	assert.throws(() => settingsFromEnv({ [ENV.key]: KEY, E2B_SANDBOX_URL: "https://x.example.test" }), /refuses to start while E2B_SANDBOX_URL is set/);
	const source = readFileSync(new URL("../dist/anona.js", import.meta.url), "utf8");
	assert.doesNotMatch(source, /process\.env|COMPUTER_ANONA_/, "the provider reads no environment and names no conformance variable");
});

test("the conformance module makes nothing without its live switch, and the run's template is base unless COMPUTER_ANONA_TEMPLATE names another", async () => {
	await assert.rejects(createProvider({ env: { [ENV.key]: KEY } }), /set AGENTRUN_COMPUTER_LIVE_ANONA=1/);
	assert.equal(conformanceImage({ env: {} }), "base");
	assert.equal(conformanceImage({ env: { [ENV.template]: "python" } }), "python");
	const provider = await createProvider({ env: { AGENTRUN_COMPUTER_LIVE_ANONA: "1", [ENV.key]: KEY }, Sandbox: recorder().Sandbox, daemonPath: DAEMON_PATH });
	assert.equal(provider.capabilities().kind, "linux");
	assert.equal(provider.capabilities().maxLifetimeMs, 1_800_000, "the run's 30-minute cap");
	const host = await createHost({ env: { [ENV.key]: KEY }, Sandbox: recorder().Sandbox });
	assert.equal(host.descriptor, ANONA, "the sweep lists through Anona's host, with no live switch");
	assert.equal(sweepScope({ env: { [ENV.key]: KEY } }).includes(KEY), false, "the scope names the key by its hash alone");
	assert.match(sweepScope({ env: { [ENV.key]: KEY } }), /^the Anona Compute account of the key sha256:[0-9a-f]{12} at https:\/\/api\.compute\.anonalabs\.com$/);
	assert.ok(conformanceNotes.every((note) => note.startsWith("anona: ")));
});
