// CubeProvider without a cluster: what Cube's host decides on top of E2B's (its capabilities, its options, the timer it
// switches off at create and connect, the states it reads, what it leaves out), each read from options or from what the
// SDK slice is handed. The adapter's lifecycle is tested once, against its one fake host (hosted-provider.test.mjs), and
// E2B's exec and files against a stand-in envd (e2b-provider.test.mjs): Cube's guests run the same envd. One test hands
// the real SDK's calls to a local HTTPS server, to read the bodies Cube's API server would get.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { kindRefusals } from "../dist/index.js";
import * as registry from "../dist/providers.js";

const { CubeProvider, create } = await import("../dist/cube.js");
const { CUBE_ENV: ENV, settingsFromEnv, conformanceImage } = await import("../dist/conformance/cube.js");

const KEY = "cube_fake_cluster_key_0123456789";
const API_URL = "https://cube-api.example.test:3000";
const DOMAIN = "sandboxes.example.test";
const TEMPLATE = "tpl-0123abcd";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const COMPUTER = "agentrun.computer";
const dir = mkdtempSync(join(tmpdir(), "computer-cube-"));
const DAEMON_PATH = join(dir, "computerd");
writeFileSync(DAEMON_PATH, Buffer.from("a stand-in for computerd, linux/amd64\n"));
test.after(() => rmSync(dir, { recursive: true, force: true }));

const TIMEOUTS = { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 1_000, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5, listedMs: 500 };

/**
 * The SDK's Sandbox slice as a recorder: each static records its name and arguments, then answers what `answers` gives
 * for it, or throws. Nothing is made: it shows what the provider gives the SDK, never how Cube behaves.
 */
function recorder(answers = {}) {
	const calls = [];
	const record = (name) =>
		async (...args) => {
			calls.push([name, ...args]);
			if (answers[name]) return answers[name](...args);
			throw Object.assign(new Error("401: Unauthorized"), { name: "AuthenticationError" });
		};
	const Sandbox = {
		create: record("Sandbox.create"),
		connect: record("Sandbox.connect"),
		getInfo: record("Sandbox.getInfo"),
		setTimeout: record("Sandbox.setTimeout"),
		kill: record("Sandbox.kill"),
		list(opts) {
			calls.push(["Sandbox.list", opts]);
			let done = false;
			return { get hasNext() { return !done; }, nextItems: async () => ((done = true), answers.list?.() ?? []) };
		},
	};
	return { calls, Sandbox };
}

const OPTIONS = { apiKey: KEY, apiUrl: API_URL, domain: DOMAIN, template: TEMPLATE, daemonPath: DAEMON_PATH, timeouts: TIMEOUTS };

function setup(options = {}, answers = {}) {
	const rec = recorder(answers);
	const provider = new CubeProvider({ ...OPTIONS, Sandbox: rec.Sandbox, ...options });
	return { rec, provider };
}

async function withProcessEnv(values, fn) {
	const before = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
	for (const [name, value] of Object.entries(values)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	try {
		return await fn();
	} finally {
		for (const [name, value] of Object.entries(before)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
}

test("a Cube computer is kind linux by default, a microVM whose janitor ends it, envd's port the vendor's, a day's cap by default and 30 days at most", () => {
	const { provider } = setup();
	const caps = provider.capabilities();
	assert.deepEqual(
		{ kind: caps.kind, os: caps.os, daemon: caps.daemon, lifetime: caps.lifetime, isolation: caps.isolation, network: caps.network, release: caps.release, vendorAgentPorts: caps.vendorAgentPorts, maxLifetimeMs: caps.maxLifetimeMs },
		{ kind: "linux", os: "linux", daemon: "child", lifetime: "janitor", isolation: "microvm", network: ["none", "open", "allow"], release: ["delete"], vendorAgentPorts: [49983], maxLifetimeMs: DAY },
	);
	assert.equal(caps.listing, undefined, "no bulk listing: that is a vendor-lifetime provider's");
	assert.deepEqual(kindRefusals(caps), []);
	assert.equal(provider.id, "cube");
	assert.equal(provider.host.descriptor.id, "cube");
	assert.equal(provider.capabilities().kind, "linux");
	assert.equal(setup({ kind: "desktop" }).provider.capabilities().kind, "desktop");
	assert.equal(setup({ maxLifetimeMs: 30 * DAY }).provider.capabilities().maxLifetimeMs, 30 * DAY);
	assert.throws(() => setup({ maxLifetimeMs: 30 * DAY + 1 }), /at most 2592000000 ms, the longest Cube Sandbox keeps a computer/);
});

test("Cube's host leaves out what Cube's API can't do: no extend (no label change), no bake and no image build (its snapshots and templates differ)", () => {
	const { provider } = setup();
	assert.equal(provider.host.extend, undefined, "the host moves no deadline");
	assert.equal(provider.extend, undefined, "so the provider has no extend");
	assert.equal(provider.host.bake, undefined);
	assert.equal(provider.host.buildImage, undefined);
	assert.equal(provider.host.hasImage, undefined);
	assert.equal(typeof provider.host.exec, "function");
	assert.equal(typeof provider.host.upload, "function");
	assert.equal(provider.host.facts.connect, undefined, "exec: the server reaches the machine through envd");
	assert.deepEqual(provider.host.facts.rootOnly, ["/usr/local", "/usr/bin/envd", "/etc/inittab"], "the injected envd is /usr/local/bin/envd, under /usr/local");
});

test("arch is the cluster's machines', for the daemon uploaded: amd64 by default, arm64 when said, nothing else", () => {
	assert.equal(setup().provider.host.facts.arch, "amd64");
	assert.equal(setup({ arch: "arm64" }).provider.host.facts.arch, "arm64");
	assert.throws(() => setup({ arch: "x86_64" }), /amd64 or arm64/);
});

test("prepareImage answers the operator's template, trimmed, with no call", async () => {
	const { provider, rec } = setup({ template: `  ${TEMPLATE} ` });
	assert.deepEqual(await provider.prepareImage(), { ok: true, value: TEMPLATE });
	assert.deepEqual(rec.calls, []);
});

test("every option a cluster needs is required, and refused in words that never echo the key", () => {
	const cases = [
		[{ apiKey: "" }, /options\.apiKey/],
		[{ apiKey: undefined }, /options\.apiKey/],
		[{ apiUrl: undefined }, /CUBE_API_URL/],
		[{ apiUrl: "http://cube-api.example.test:3000" }, /https/],
		[{ apiUrl: "https://user:pw@cube-api.example.test" }, /CUBE_API_URL/],
		[{ domain: undefined }, /CUBE_SANDBOX_DOMAIN/],
		[{ domain: "https://sandboxes.example.test" }, /CUBE_SANDBOX_DOMAIN/],
		[{ template: undefined }, /CUBE_TEMPLATE_ID/],
		[{ template: "tpl x; rm" }, /CUBE_TEMPLATE_ID/],
	];
	for (const [options, words] of cases) {
		assert.throws(() => setup(options), (error) => words.test(error.message) && !error.message.includes(KEY), JSON.stringify(options));
	}
	assert.throws(() => new CubeProvider({ ...OPTIONS, Sandbox: { create() {} } }), /the e2b SDK's Sandbox class; it lacks connect, getInfo, kill, list/);
});

test("create() refuses to start while E2B_SANDBOX_URL is set, as E2B's does: the SDK would send every envd call there", async () => {
	const { Sandbox } = recorder();
	await withProcessEnv({ E2B_SANDBOX_URL: "https://elsewhere.example.invalid" }, async () => {
		await assert.rejects(create({ ...OPTIONS, Sandbox }), /the Cube Sandbox provider refuses to start while E2B_SANDBOX_URL is set/);
	});
	await withProcessEnv({ E2B_SANDBOX_URL: undefined }, async () => {
		assert.ok((await create({ ...OPTIONS, Sandbox })) instanceof CubeProvider);
	});
});

test("create gives the SDK the cluster's key, API and domain, and Cube's timer off: timeoutMs -1000, which the SDK sends as -1 seconds, and no timeout label", async () => {
	const { provider, rec } = setup({}, { "Sandbox.create": () => ({ sandboxId: "sbx-made" }) });
	const labels = { [COMPUTER]: "1", "agentrun.computer.name": "computer-0123456789ab" };
	const made = await provider.host.create({ name: "computer-0123456789ab", image: TEMPLATE, lifetimeMs: 600_000, labels, egress: false, backstopAt: new Date(Date.now() + DAY).toISOString() }, { timeoutMs: 2_000 });
	assert.deepEqual(made, { id: "sbx-made" });
	assert.equal(rec.calls.length, 1);
	const [name, template, options] = rec.calls[0];
	assert.equal(name, "Sandbox.create");
	assert.equal(template, TEMPLATE);
	assert.deepEqual(
		{ apiKey: options.apiKey, apiUrl: options.apiUrl, domain: options.domain, httpVersion: options.httpVersion, debug: options.debug },
		{ apiKey: KEY, apiUrl: API_URL, domain: DOMAIN, httpVersion: "1.1", debug: false },
	);
	assert.equal(options.timeoutMs, -1_000, "Cube's never: its timer is an idle window, which a silent bridge would run out");
	assert.deepEqual(options.metadata, labels, "the labels as given: no timeout label, since the janitor reads the deadline label");
	assert.deepEqual(options.network, { allowPublicTraffic: false }, "the sandbox takes only requests with its traffic token");
	assert.equal(options.allowInternetAccess, false);
});

test("a reconnect takes Cube's timer off again and reads no end: connect with timeoutMs -1000, no getInfo; a port opens through CubeProxy with the sandbox's traffic token", async () => {
	const sandbox = { sandboxId: "sbx-1", trafficAccessToken: "traffic-token-1", getHost: (port) => `${port}-sbx-1.${DOMAIN}` };
	const { provider, rec } = setup({}, { "Sandbox.connect": () => sandbox });
	const opened = await provider.host.port("sbx-1", 8080, { timeoutMs: 2_000 });
	assert.deepEqual(opened, { url: `https://8080-sbx-1.${DOMAIN}`, auth: { type: "provider_token", header: "e2b-traffic-access-token", value: "traffic-token-1" } });
	assert.deepEqual(rec.calls.map(([name]) => name), ["Sandbox.connect"], "no getInfo: there is no end to keep");
	assert.equal(rec.calls[0][1], "sbx-1");
	assert.equal(rec.calls[0][2].timeoutMs, -1_000);
	const bare = setup({}, { "Sandbox.connect": () => ({ ...sandbox, trafficAccessToken: undefined }) }).provider;
	await assert.rejects(bare.host.port("sbx-1", 8080, { timeoutMs: 2_000 }), /Cube Sandbox gave sbx-1 no traffic token, so its ports would be public/);
});

test("get and list read Cube's states: running, paused as stopped, unknown (creating, or a node unread for now) as starting while its deadline is ahead and stopped once the sweep would end it, never gone; never an end of Cube's", async () => {
	const startedAt = new Date("2026-12-20T10:00:00Z");
	const ahead = new Date(Date.now() + 60 * 60_000).toISOString();
	const deadlines = { "sbx-booting": ahead, "sbx-unknown": "2026-12-20T11:00:00.000Z", "sbx-unread": "soon", "sbx-far": new Date(Date.now() + 40 * 86_400_000).toISOString() };
	const info = (sandboxId, state) => ({ sandboxId, templateId: TEMPLATE, metadata: { [COMPUTER]: "1", ...(deadlines[sandboxId] ? { "agentrun.computer.deadline": deadlines[sandboxId] } : {}) }, startedAt, endAt: new Date("2026-12-20T10:05:00Z"), state, cpuCount: 2, memoryMB: 2048 });
	const states = { "sbx-run": "running", "sbx-paused": "paused", "sbx-booting": "unknown", "sbx-unknown": "unknown", "sbx-unread": "unknown", "sbx-far": "unknown", "sbx-none": "unknown", "sbx-odd": "terminated" };
	const want = { "sbx-run": "running", "sbx-paused": "stopped", "sbx-booting": "starting", "sbx-unknown": "stopped", "sbx-unread": "stopped", "sbx-far": "stopped", "sbx-none": "stopped", "sbx-odd": "gone" };
	const { provider } = setup({}, {
		"Sandbox.getInfo": (id) => info(id, states[id]),
		list: () => Object.entries(states).map(([id, state]) => info(id, state)),
	});
	const read = Object.fromEntries(await Promise.all(Object.keys(states).map(async (id) => [id, await provider.host.get(id, { timeoutMs: 1_000 })])));
	assert.deepEqual(Object.fromEntries(Object.entries(read).map(([id, machine]) => [id, machine.state])), want);
	for (const machine of Object.values(read)) {
		assert.equal(machine.endsAt, undefined, "the timer is off: Cube's endAt is no end");
		assert.deepEqual(machine.createdAt, startedAt);
		assert.deepEqual(machine.resources, { cpus: 2, memoryMb: 2048 });
	}
	const listed = await provider.host.list({ [COMPUTER]: "1" }, { timeoutMs: 1_000 });
	assert.deepEqual(Object.fromEntries(listed.map(({ id, state }) => [id, state])), want);
});

test("a sandbox Cube reads unknown past its deadline stays in provider.list(), as stopped and never ready, and sweep() deletes it", async () => {
	const { sweep } = await import("../dist/janitor.js");
	const deadline = new Date("2026-12-20T11:00:00Z");
	const labels = { [COMPUTER]: "1", "agentrun.computer.name": "computer-0123456789ab", "agentrun.computer.deadline": deadline.toISOString() };
	const info = { sandboxId: "sbx-unknown", templateId: TEMPLATE, metadata: labels, startedAt: new Date("2026-12-20T10:00:00Z"), state: "unknown" };
	let killed = false;
	const gone = () => { throw Object.assign(new Error("sandbox not found"), { name: "SandboxNotFoundError" }); };
	const { provider, rec } = setup({}, {
		list: () => (killed ? [] : [info]),
		"Sandbox.getInfo": () => (killed ? gone() : info),
		"Sandbox.kill": () => (killed = true),
	});
	const listed = await provider.list({});
	assert.equal(listed.ok, true, JSON.stringify(listed));
	assert.deepEqual(listed.value.map(({ ref, state }) => [ref.id, ref.name, state]), [["sbx-unknown", "computer-0123456789ab", "stopped"]], "listed, and not running: nothing treats it as ready");
	const kept = await sweep(provider, { now: new Date(deadline.getTime() - 1) });
	assert.equal(kept.ok, true, JSON.stringify(kept));
	assert.deepEqual(kept.value.deleted, [], "before its deadline it is kept");
	const swept = await sweep(provider, { now: deadline });
	assert.equal(swept.ok, true, JSON.stringify(swept));
	assert.deepEqual(swept.value.deleted, ["computer-0123456789ab"]);
	assert.ok(rec.calls.some(([name, id]) => name === "Sandbox.kill" && id === "sbx-unknown"), "the sandbox itself was killed");
});

test("an unknown sandbox whose deadline is past the provider's configured cap (the janitor's reading) is stopped and swept, not waited on", async () => {
	const { sweep } = await import("../dist/janitor.js");
	const deadline = new Date(Date.now() + 2 * 86_400_000).toISOString();
	const labels = { [COMPUTER]: "1", "agentrun.computer.name": "computer-0123456789ab", "agentrun.computer.deadline": deadline };
	const info = { sandboxId: "sbx-over", templateId: TEMPLATE, metadata: labels, startedAt: new Date(), state: "unknown" };
	let killed = false;
	const gone = () => { throw Object.assign(new Error("sandbox not found"), { name: "SandboxNotFoundError" }); };
	const { provider } = setup({ maxLifetimeMs: 86_400_000 }, {
		list: () => (killed ? [] : [info]),
		"Sandbox.getInfo": () => (killed ? gone() : info),
		"Sandbox.kill": () => (killed = true),
	});
	assert.equal((await provider.host.get("sbx-over", { timeoutMs: 1_000 })).state, "stopped", "two days out is past a one-day cap: unreadable to the janitor");
	const swept = await sweep(provider);
	assert.equal(swept.ok, true, JSON.stringify(swept));
	assert.deepEqual(swept.value.deleted, ["computer-0123456789ab"]);
});

test("check() refuses an image that is not a template's id or name, in Cube's words, with no call", () => {
	const { provider, rec } = setup();
	const spec = { image: TEMPLATE, lifetimeMs: 600_000, network: "none" };
	for (const image of [TEMPLATE, "my-agent-box", "team/box:v2"]) assert.deepEqual(provider.check({ ...spec, image }), [], image);
	for (const image of ["-rf", "a b", "x;y", "../up"]) {
		const refused = provider.check({ ...spec, image });
		assert.deepEqual(refused.map((r) => r.field), ["image"], image);
		assert.match(refused[0].message, /a Cube Sandbox template/);
	}
	assert.deepEqual(rec.calls, []);
});

test("the real SDK sends what Cube's API server reads: create's timeout -1 (never), connect's -1 (no expiry), the key, and public traffic off", async (t) => {
	const sdk = await import("e2b").catch(() => undefined);
	if (sdk === undefined) return t.skip("the e2b package is not installed here; it is the host's, as Modal's SDK is");
	const tls = mkdtempSync(join(tmpdir(), "computer-cube-tls-"));
	t.after(() => rmSync(tls, { recursive: true, force: true }));
	const [key, cert] = [join(tls, "key.pem"), join(tls, "cert.pem")];
	const openssl = ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-keyout", key, "-out", cert];
	if (spawnSync("openssl", openssl, { stdio: "ignore" }).status !== 0) return t.skip("openssl made no self-signed certificate here");
	// A stand-in API server that records each call's body and refuses it, as a cluster refuses a wrong key.
	const seen = [];
	const server = https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
		let body = "";
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			if (/^(?:\/v\d+)?\/sandboxes/.test(req.url)) seen.push({ method: req.method, url: req.url, key: req.headers["x-api-key"] ?? req.headers.authorization, body: body ? JSON.parse(body) : undefined });
			res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ code: 401, message: "Unauthorized" }));
		});
	});
	await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
	t.after(() => server.close());
	// The real SDK's own encoding of what the provider hands it, but straight to this server: a proxy the machine running
	// the test has installed (its HTTPS_PROXY) would otherwise carry every call, since the sandbox domain is no loopback name.
	const direct = (call) => (first, { proxy: _, ...options }) => call(first, options);
	const Sandbox = { create: direct((...args) => sdk.Sandbox.create(...args)), connect: direct((...args) => sdk.Sandbox.connect(...args)), getInfo: sdk.Sandbox.getInfo, kill: sdk.Sandbox.kill, list: sdk.Sandbox.list };
	const provider = new CubeProvider({ ...OPTIONS, apiUrl: `https://127.0.0.1:${server.address().port}`, Sandbox });
	const req = { name: "computer-0123456789ab", image: TEMPLATE, lifetimeMs: 600_000, labels: { [COMPUTER]: "1" }, egress: false, backstopAt: new Date(Date.now() + DAY).toISOString() };
	// The certificate is this test's own, so these calls check none: the TLS check is read at each connect.
	await withProcessEnv({ NODE_TLS_REJECT_UNAUTHORIZED: "0" }, async () => {
		await assert.rejects(provider.host.create(req, { timeoutMs: 5_000 }));
		await assert.rejects(provider.host.port("sbx-1", 8080, { timeoutMs: 5_000 }));
	});
	const created = seen.find((call) => call.method === "POST" && /^(?:\/v\d+)?\/sandboxes$/.test(call.url));
	assert.ok(created, `the SDK posted the create: ${JSON.stringify(seen.map(({ method, url }) => `${method} ${url}`))}`);
	assert.equal(created.body.timeout, -1);
	assert.equal(created.body.templateID, TEMPLATE);
	assert.deepEqual(created.body.metadata, { [COMPUTER]: "1" });
	assert.equal(created.body.network?.allowPublicTraffic, false);
	assert.match(created.key, new RegExp(KEY), "Cube's API server takes the key in X-API-Key or Authorization: Bearer");
	const connected = seen.find((call) => call.method === "POST" && /^(?:\/v\d+)?\/sandboxes\/sbx-1\/connect$/.test(call.url));
	assert.ok(connected, "the SDK posted the connect");
	assert.equal(connected.body.timeout, -1, "Cube's connect: -1 keeps no expiry, where a positive one never shortens it either");
});

test("the registry builds Cube from its options alone: providerFor reads no environment, CUBE_* and COMPUTER_CUBE_* alike", async () => {
	const { Sandbox } = recorder();
	await withProcessEnv({ CUBE_API_KEY: "never-this", CUBE_API_URL: "https://never.example.invalid", COMPUTER_CUBE_API_KEY: "never-this" }, async () => {
		await assert.rejects(registry.providerFor("cube", { Sandbox, daemonPath: DAEMON_PATH }), /options\.apiKey/);
		const built = await registry.providerFor("cube", { ...OPTIONS, Sandbox });
		assert.ok(built instanceof CubeProvider);
		assert.equal(built.id, "cube");
	});
});

test("the conformance module reads the cluster's settings from COMPUTER_CUBE_* alone, each required one named when unset, never a key", () => {
	const env = { [ENV.key]: KEY, [ENV.apiUrl]: API_URL, [ENV.domain]: DOMAIN, [ENV.template]: TEMPLATE };
	assert.deepEqual(settingsFromEnv(env), { apiKey: KEY, apiUrl: API_URL, domain: DOMAIN, template: TEMPLATE });
	assert.deepEqual(settingsFromEnv({ ...env, [ENV.arch]: "arm64", [ENV.kind]: "desktop" }), { apiKey: KEY, apiUrl: API_URL, domain: DOMAIN, template: TEMPLATE, arch: "arm64", kind: "desktop" });
	for (const name of [ENV.apiUrl, ENV.domain, ENV.template]) {
		const { [name]: _, ...without } = env;
		assert.throws(() => settingsFromEnv(without), (error) => error.message.includes(name) && !error.message.includes(KEY), name);
	}
	assert.throws(() => settingsFromEnv({ ...env, CUBE_API_KEY: KEY, [ENV.key]: undefined }), /COMPUTER_CUBE_API_KEY/);
	assert.throws(() => settingsFromEnv({ ...env, E2B_SANDBOX_URL: "https://x.example.invalid" }), /E2B_SANDBOX_URL/);
	assert.equal(conformanceImage({ env }), TEMPLATE);
});
