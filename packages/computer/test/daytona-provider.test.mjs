// DaytonaProvider without a vendor fake: what Daytona's own host decides (its capabilities, its check, the create body,
// how it reads a sandbox back, the key on every request and where requests may go, the network it refuses to change),
// each read from options or from what an injected fetch is handed. The adapter's lifecycle is tested once, against its
// one fake host (hosted-provider.test.mjs); Daytona's own lifecycle is proven live (test/daytona). The fetch here only
// records what it is given and answers one canned reply per route: no sandbox exists, and nothing reaches the network.
// One test, the desktop over dial, routes to a sandbox it keeps, booted from its env (fake-dial-host.mjs bootDial).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { create, DaytonaProvider } from "../dist/daytona.js";
import { bakedEntrypoint, dialLaunch, shellLine } from "../dist/hosted/scripts.js";
import { AttachHub, checkLifetime, DAYTONA, kindRefusals, MACHINE_TOKEN_SOURCE, MemoryMachineTokens, mountsOf, readFile } from "../dist/index.js";
import { bootDial, desktopOverDial, dialServer } from "./fake-dial-host.mjs";
import { fakeHost } from "./fake-host.mjs";
import { refusesHttp } from "./https-refusal.mjs";

const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const KEY = "daytona_fake_computer_key_0123456789";
const BARE = "daytona_bare_key_must_never_be_used";
const API = "https://api.daytona.test/api";
const TOOLBOX = "https://proxy.daytona.test/toolbox";
const COMPUTER = "agentrun.computer";
const SPEC = { image: "agentrun-debian", lifetimeMs: 600_000, network: "none" };
const GPU = { type: "H100", count: 1 };
const TIMEOUTS = { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 1_000, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5, listedMs: 500, mountMs: 2_000, retryMs: 1 };
const REF = { id: "sb-0001", name: "computer-0123456789ab" };

const dir = mkdtempSync(join(tmpdir(), "computer-daytona-"));
const DAEMON = join(dir, "computerd");
writeFileSync(DAEMON, Buffer.from("a stand-in for computerd, linux/amd64\n"));

/** An Archil egress relay's address: a documentation address (RFC 5737), the mount lane and the data lane. */
const EGRESS = "192.0.2.40:18100:42050";

/**
 * The Daytona provider's host with its calls played by the adapter's one fake host (fake-host.mjs), its descriptor and
 * facts the provider's own: what the adapter does with the Daytona provider's options (archilEgress) is then what the
 * fake records, with no Daytona request.
 */
function fakeHostFor(provider, options = {}) {
	const fake = fakeHost({ descriptor: provider.host.descriptor, facts: { ...provider.host.facts }, box: { reached: [] }, ...options });
	for (const call of ["create", "get", "list", "delete", "exec", "upload", "errorCode"]) provider.host[call] = fake.host[call].bind(fake.host);
	return { host: provider.host, rootRuns: fake.rootRuns, fake };
}

const stray = [];
const real = { fetch: globalThis.fetch, WebSocket: globalThis.WebSocket };
before(() => {
	globalThis.fetch = async (...args) => {
		stray.push(["fetch", String(args[0])]);
		throw new Error("a test reached the global fetch");
	};
	globalThis.WebSocket = function WebSocket(url) {
		stray.push(["WebSocket", String(url)]);
		throw new Error("a test reached the global WebSocket");
	};
});
after(() => {
	globalThis.fetch = real.fetch;
	globalThis.WebSocket = real.WebSocket;
	rmSync(dir, { recursive: true, force: true });
	assert.deepEqual(stray, [], "no request ever left for a real host");
});

/**
 * A fetch that records every request and answers it from `routes`, "<METHOD> <path>" to a reply ({ status, body }) or
 * a function of the request; any other request is refused 401, as Daytona refuses a key it does not take.
 */
function recorder(routes = {}) {
	const requests = [];
	const fetch = async (url, init = {}) => {
		const at = new URL(url);
		const request = { method: init.method, url: String(url), host: at.host, path: at.pathname, query: at.searchParams, headers: init.headers ?? {}, redirect: init.redirect, body: typeof init.body === "string" ? JSON.parse(init.body) : init.body };
		requests.push(request);
		const route = routes[`${init.method} ${at.pathname}`];
		const reply = typeof route === "function" ? route(request) : (route ?? { status: 401, body: { statusCode: 401, message: "Invalid credentials" } });
		const status = reply.status ?? 200;
		if (reply.text !== undefined) return new Response(reply.text, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
		return new Response(reply.body === undefined || status === 204 ? null : JSON.stringify(reply.body), { status, headers: { "content-type": "application/json" } });
	};
	return { requests, fetch };
}

/** No sandbox listed, and a create Daytona refuses (400): what create was asked to send is in the POST's body. */
const refusedCreate = () => recorder({ "GET /api/sandbox": { body: { items: [] } }, "POST /api/sandbox": { status: 400, body: { statusCode: 400, message: "snapshot not found" } } });

function setup(routes, options = {}) {
	const rec = recorder(routes);
	const provider = new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch: rec.fetch, timeouts: TIMEOUTS, ...options });
	return { rec, provider };
}

const posted = (rec) => rec.requests.find((r) => r.method === "POST" && r.path === "/api/sandbox")?.body;

async function withProcessEnv(values, fn) {
	const before = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
	for (const [name, value] of Object.entries(values)) process.env[name] = value;
	try {
		return await fn();
	} finally {
		for (const [name, value] of Object.entries(before)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
}

/** A sandbox as Daytona reads one back that this provider made: over `fields`. */
function sandbox(fields = {}) {
	const deadline = new Date(Date.now() + 600_000).toISOString();
	return {
		id: REF.id,
		name: REF.name,
		snapshot: "agentrun-debian",
		state: "started",
		labels: { [COMPUTER]: "1", [`${COMPUTER}.name`]: REF.name, [`${COMPUTER}.image`]: "agentrun-debian", [`${COMPUTER}.deadline`]: deadline },
		public: false,
		networkBlockAll: true,
		autoStopInterval: 0,
		autoDeleteInterval: -1,
		autoDestroyAt: deadline,
		sandboxClass: "container",
		cpu: 1,
		memory: 1,
		toolboxProxyUrl: TOOLBOX,
		...fields,
	};
}

test("capabilities: a linux computer with init a child of Daytona's toolbox, a vendor lifetime up to 30 days, network none, open and a list probed from inside, a container, delete only, a synced folder, and the toolbox's port", () => {
	const { provider, rec } = setup();
	assert.equal(provider.id, "daytona");
	assert.equal(provider.version, VERSION);
	assert.deepEqual(provider.capabilities(), {
		kind: "linux",
		lifetime: "vendor",
		network: ["none", "open", "allow"],
		allow: { domains: { max: 256, ports: [80, 443] }, cidrs: { max: 256, ports: [80, 443] }, mixed: true },
		networkReadBack: false,
		isolation: "container",
		os: "linux",
		daemon: "child",
		groups: ["exec", "files", "processes"],
		maxLifetimeMs: 30 * 24 * 3600 * 1000,
		release: ["delete"],
		mount: ["sync"],
		vendorAgentPorts: [2280],
		// daytona-gpu's one H100 and its limits: its stop deletes it, it runs in region earth, its size is the snapshot's, and
		// it takes a synced folder alone.
		gpu: { types: ["H100"], max: 1, preemptible: true, stopDeletes: true, region: "earth", perGpu: { cpus: 16, memoryMb: 102400, diskMb: 409600 }, mounts: ["sync"], unmounted: { why: "Daytona's GPU runtime gives it no /dev/fuse", yet: false } },
	});
	assert.deepEqual(kindRefusals(provider.capabilities()), []);
	assert.equal(provider.extend, undefined, "no extend(): Daytona's TTL is set once, at create");
	assert.equal(provider.stream, undefined, "no stream()");
	assert.equal(setup({}, { sandboxClass: "linux-vm" }).provider.capabilities().isolation, "vm");
	assert.deepEqual(setup({}, { gpuSnapshot: "agentrun-archil-gpu-h100-0123456789ab" }).provider.capabilities().gpu.types, ["H100"]);
	assert.equal(rec.requests.length, 0);
});

test("capabilities with an Archil egress: the provider declares an Archil mount beside the synced folder, as the descriptor's mountsWith says for DAYTONA_ARCHIL_EGRESS; its GPU computers still take a synced folder alone", () => {
	const { provider, rec } = setup({}, { archilEgress: EGRESS });
	assert.deepEqual(provider.capabilities().mount, ["archil", "sync"]);
	assert.deepEqual(provider.capabilities().gpu.mounts, ["sync"], "Daytona's GPU host gives no /dev/fuse");
	// The provider's facts and the descriptor's agree: what mountsOf gives for the key set, and for none.
	assert.deepEqual({ mounts: provider.capabilities().mount, unmounted: provider.host.descriptor.unmounted }, mountsOf(DAYTONA, (name) => name === "DAYTONA_ARCHIL_EGRESS"));
	assert.deepEqual(provider.host.descriptor.unmounted, {}, "no reason left for the kind it now takes");
	const plain = setup().provider;
	assert.deepEqual({ mounts: plain.capabilities().mount, unmounted: plain.host.descriptor.unmounted }, mountsOf(DAYTONA, () => false));
	assert.deepEqual(DAYTONA.mounts, [], "the static descriptor lists no mount: hosted Daytona is the default, and the synced folder is derived");
	assert.deepEqual(setup({}, { archilEgress: "" }).provider.capabilities().mount, ["sync"], "an empty egress is none");
	assert.equal(rec.requests.length, 0);
});

test("the constructor refuses what it cannot run with, in words", () => {
	const make = (options) => () => new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch: async () => assert.fail("no request"), ...options });
	assert.throws(make({ apiKey: "" }), /the Daytona API key, is required/);
	assert.throws(() => create({ daemonPath: DAEMON }), /options\.apiKey/);
	for (const apiUrl of ["http://api.daytona.test/api", "http://127.0.0.1:3000/api", "http://localhost:3000/api"]) assert.throws(make({ apiUrl }), refusesHttp("the Daytona API URL", apiUrl, KEY));
	assert.throws(make({ apiUrl: "api.daytona.test" }), /^Error: the Daytona API URL is not a URL$/);
	assert.throws(make({ daemonUser: "0:0" }), /root/);
	assert.throws(make({ daemonUser: "1000:0" }), /root's group/);
	for (const daemonUser of ["00:1000", "000:000", "1000:00", "0:01000"]) assert.throws(make({ daemonUser }), /root or in root's group/, daemonUser);
	assert.throws(make({ daemonUser: "daytona" }), /uid:gid in numbers/);
	assert.throws(make({ sandboxClass: "windows" }), /container or linux-vm/);
	assert.throws(make({ arch: "riscv64" }), /amd64 or arm64/);
	for (const value of [-1, 1.5, "30"]) {
		assert.throws(make({ autoStopMinutes: value }), /autoStopMinutes is a whole number of minutes/, String(value));
		assert.throws(make({ autoDeleteMinutes: value }), /autoDeleteMinutes is a whole number of minutes/, String(value));
	}
	assert.throws(make({ gpuSnapshot: "someone-elses-gpu" }), /not a GPU snapshot of box\/Dockerfile/);
	assert.throws(make({ archilEgress: "192.0.2.40:8100:42050" }), /the Archil egress is <IPv4 gateway>:<mount lane>:<data lane>/);
	assert.throws(make({ archilEgress: "relay.example:18100:42050" }), /the Archil egress is/);
	assert.doesNotThrow(make({ archilEgress: EGRESS }), "a well-formed egress is taken");
	for (const attachEgress of ["relay.example:18443", "192.0.2.40", "192.0.2.40:0", "192.0.2.40:65536", "192.0.2.40:018443", "192.0.2.040:18443", "[2001:db8::1]:18443", "192.0.2.40:18443:1", " 192.0.2.40:18443"]) {
		assert.throws(make({ attachEgress }), /the attach egress is <IPv4 relay>:<port>, such as 192\.0\.2\.40:18443, a port from 1 to 65535; not "/, attachEgress);
	}
	assert.doesNotThrow(make({ attachEgress: "192.0.2.40:18443" }), "a well-formed attach egress is taken");
	assert.doesNotThrow(make({ attachEgress: "" }), "an empty one is none");
	for (const publicEgress of ["gate.example:8443", "192.0.2.40", "192.0.2.40:0", "192.0.2.40:65536", "192.0.2.40:08443", "192.0.2.040:8443", "[2001:db8::1]:8443", "192.0.2.40:8443:1", " 192.0.2.40:8443"]) {
		assert.throws(make({ publicEgress }), /the public egress is <IPv4>:<port>, such as 192\.0\.2\.40:8443, a port from 1 to 65535; not "/, publicEgress);
	}
	assert.doesNotThrow(make({ publicEgress: "192.0.2.40:8443" }), "a well-formed public egress is taken");
	assert.doesNotThrow(make({ publicEgress: "" }), "an empty one is none");
	assert.throws(make({ timeouts: { retryMs: 0 } }), /retryMs/);
});

test("check() refuses in words, field by field, before any request", () => {
	const { provider, rec } = setup();
	assert.deepEqual(provider.check(SPEC), []);
	assert.deepEqual(provider.check({ ...SPEC, labels: { team: "a" } }), []);
	const refused = (spec) => provider.check(spec).map((r) => r.field);
	const words = (spec) => provider.check(spec).map((r) => r.message).join("; ");
	for (const image of ["", undefined, "   ", "snap\nshot"]) assert.deepEqual(refused({ ...SPEC, image }), ["image"], JSON.stringify(image));
	for (const lifetimeMs of [undefined, 0, -1, 1.5, "600000", 30 * 24 * 3600 * 1000 + 1]) {
		assert.deepEqual(provider.check({ ...SPEC, lifetimeMs }), checkLifetime(lifetimeMs, provider.capabilities()), `${String(lifetimeMs)}: the shared rule, in its words`);
	}
	assert.match(words({ ...SPEC, lifetimeMs: 30 * 24 * 3600 * 1000 + 1 }), /at most 30 days \(2592000000 ms\)/);
	for (const network of ["wifi", { allow: [] }, { allow: ["10.0.0.0/8"] }]) assert.deepEqual(refused({ ...SPEC, network }), ["network"], JSON.stringify(network));
	for (const network of ["open", { allow: ["example.com"] }, { allow: ["208.80.154.232/32"] }]) assert.deepEqual(refused({ ...SPEC, network }), [], JSON.stringify(network));
	for (const field of ["cpus", "memoryMb"]) assert.match(words({ ...SPEC, [field]: 2 }), new RegExp(`a Daytona computer has the size of its snapshot: name a snapshot of the size you need, not ${field}`));
	assert.match(words({ ...SPEC, pids: 2 }), /size of its image/);
	assert.match(words({ ...SPEC, user: "0" }), /daemon user \(2510:2510\)/);
	assert.match(words({ ...SPEC, workdir: "/data" }), /works in \/work/);
	assert.match(words({ ...SPEC, gpu: 1 }), /gpu is \{ type, count \}/);
	assert.match(words({ ...SPEC, gpu: { type: "T4", count: 1 } }), /not one this provider offers: H100$/);
	// A GPU computer is made from daytona-gpu: a spec names it or "default", never another snapshot.
	for (const image of ["default", "daytona-gpu"]) assert.deepEqual(provider.check({ ...SPEC, image, gpu: GPU }), [], image);
	assert.deepEqual(refused({ ...SPEC, gpu: GPU }), ["image"]);
	assert.match(words({ ...SPEC, gpu: GPU }), /^a Daytona GPU computer here is made from the GPU snapshot daytona-gpu alone, not "agentrun-debian": give "daytona-gpu" or "default"/);
	assert.deepEqual(refused({ ...SPEC, labels: { "agentrun.computer.deadline": "never" } }), ["labels"]);
	assert.deepEqual(refused({ ...SPEC, labels: { team: 1 } }), ["labels"]);
	assert.equal(rec.requests.length, 0, "check makes no request");
});

// On Daytona's hosted cloud, Archil's client (0.10.1) never answers its own FUSE INIT on its container (Sysbox)
// sandboxes, on every kernel and mount shape tried (live 11-14). So a provider made with no Archil egress declares no
// mount, and a create that asks for one is refused up front in one sentence saying why: never a sandbox made and a 120 s
// timeout. A self-hosted Daytona target whose sandboxes reach Archil through the operator's egress relay mounts it (live
// 11-14): a provider made with archilEgress takes the mount.
const ARCHIL_SPEC = {
	...SPEC,
	labels: { "agentrun.run": "r1", "agentrun.epoch": "3" },
	mount: { kind: "archil", disk: "dsk-00000000000baf76", region: "aws-us-east-1", folder: "agents/a1/runs/r1/work", token: "tok-daytona-archil-0123456789abcdef" },
};
const NO_ARCHIL = "Archil mounts don't work on Daytona's hosted cloud, where Archil's client hangs on its sandboxes; a self-hosted Daytona target takes one once its operator sets DAYTONA_ARCHIL_EGRESS";

test("with no Archil egress (hosted Daytona), an Archil mount is refused up front, in one sentence saying why, and nothing is asked of Daytona", async () => {
	const { provider, rec } = setup();
	assert.deepEqual(provider.capabilities().mount, ["sync"], "Daytona declares a synced folder alone");
	assert.deepEqual(provider.check(ARCHIL_SPEC), [{ field: "mount", message: NO_ARCHIL }], "exactly one refusal");
	assert.deepEqual(provider.check({ ...ARCHIL_SPEC, gpu: GPU, image: "daytona-gpu" }).map((r) => r.message)[0], NO_ARCHIL, "a GPU computer's own refusal comes after it");
	const made = await provider.create(ARCHIL_SPEC, { requestId: "r-archil" });
	assert.equal(made.ok, false);
	assert.equal(made.error.code, "refused", "a mount kind Daytona doesn't declare");
	assert.ok(made.error.message.includes(NO_ARCHIL), made.error.message);
	assert.ok(!made.error.message.includes(ARCHIL_SPEC.mount.token), "the refusal holds no token");
	assert.ok(!made.error.message.includes(KEY), "the refusal holds no key");
	assert.equal(rec.requests.length, 0, "no request: no sandbox is made to time out");
});

test("with an Archil egress, check() takes an Archil mount and create() asks Daytona for a sandbox with egress for the mount's root steps; a GPU computer still takes none, in its own words", async () => {
	const rec = refusedCreate();
	const provider = new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch: rec.fetch, timeouts: TIMEOUTS, archilEgress: EGRESS });
	assert.deepEqual(provider.check(ARCHIL_SPEC), [], "the mount is taken");
	const gpu = provider.check({ ...ARCHIL_SPEC, gpu: GPU, image: "daytona-gpu" }).map((r) => r.message);
	assert.equal(gpu.length, 1, gpu.join("; "));
	assert.ok(!gpu[0].includes(NO_ARCHIL), "a GPU computer is refused by its GPU's words, not hosted Daytona's");
	const made = await provider.create(ARCHIL_SPEC, { requestId: "r-archil-egress" });
	assert.equal(made.ok, false, "the fake refuses the create (400)");
	assert.equal(posted(rec).networkBlockAll, false, "the sandbox may reach the relay: the mount's root steps need it");
	for (const text of [made.error.message, JSON.stringify(rec.requests.map((r) => r.body ?? null))]) {
		assert.ok(!text.includes(ARCHIL_SPEC.mount.token), "no token in the error or in what Daytona is sent");
		assert.ok(!text.includes(KEY), "no key in the error or in a request's body");
	}
});

test("with an Archil egress, the helper's mount names it as its last word: the Daytona provider's own option, through the adapter (its host's calls played by the adapter's fake host)", async () => {
	// The listing's stability window 0, as the adapter's own fake-host tests run it: two consecutive polls suffice.
	const provider = new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch: async () => assert.fail("no request to Daytona"), timeouts: { ...TIMEOUTS, listedStableMs: 0 }, archilEgress: EGRESS });
	const { host, rootRuns } = fakeHostFor(provider);
	assert.equal(host.descriptor.mounts.includes("archil"), true);
	const made = await provider.create(ARCHIL_SPEC, { requestId: "r-archil-fake" });
	assert.equal(made.ok, true, made.ok ? "" : `${made.error.code}: ${made.error.message}`);
	const mount = rootRuns.find(({ verb }) => verb === "mount");
	assert.ok(mount, "the helper's mount ran");
	assert.equal(mount.argv.at(-1), `egress=${EGRESS}`);
	assert.ok(!mount.argv.join(" ").includes(ARCHIL_SPEC.mount.token), "the token goes on stdin alone, never in argv");
});

test("DAYTONA_LISTED_MS is the provider's listedMs, create's wait for Daytona's eventually consistent label listing: a sandbox still unlisted then that reads started is kept; a value that is not a whole number of ms above 0 is refused", async () => {
	assert.deepEqual(DAYTONA.keys.find((key) => key.name === "DAYTONA_LISTED_MS"), { name: "DAYTONA_LISTED_MS", option: "listedMs", required: false });
	const { listedMs: _unset, ...timeouts } = TIMEOUTS;
	const provider = new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch: async () => assert.fail("no request to Daytona"), timeouts, listedMs: "300" });
	const { host } = fakeHostFor(provider);
	host.list = async () => [];
	const made = await provider.create(SPEC, { requestId: "r-listed-ms" });
	assert.equal(made.ok, true, made.ok ? "" : `${made.error.code}: ${made.error.message}`);
	assert.match(made.value.notes.join("\n"), /did not show computer-[0-9a-f]{12} \(machine [^)]+\) on 2 polls in a row within 0\.3 s .*so it is kept/);
	const make = (listedMs) => () => new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch: async () => assert.fail("no request"), listedMs });
	for (const bad of ["0", "-5", "1.5", "15s", 0, 2.5]) assert.throws(make(bad), /listedMs \(DAYTONA_LISTED_MS\) is a whole number of ms above 0/, String(bad));
	assert.doesNotThrow(make(" 45000 "));
	assert.doesNotThrow(make(""));
});

test("create() asks Daytona for the request's name and labels, a TTL in whole minutes, no public port, network none, and no resources", async () => {
	const rec = refusedCreate();
	const provider = new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch: rec.fetch, timeouts: TIMEOUTS, target: "eu", autoStopMinutes: 15, autoDeleteMinutes: 30 });
	const spec = { ...SPEC, lifetimeMs: 600_500, labels: { team: "a" } };
	const made = await provider.create(spec, { requestId: "r-body" });
	assert.equal(made.error?.code, "invalid", "a create Daytona refused made nothing");
	assert.equal(rec.requests.filter((r) => r.method === "DELETE").length, 0, "and nothing is deleted after it");
	const body = posted(rec);
	assert.match(body.name, /^computer-[0-9a-f]{12}$/);
	assert.equal(body.labels[`${COMPUTER}.name`], body.name, "the native name and the adapter's name label agree");
	assert.equal(body.labels.team, "a");
	assert.equal(body.labels[COMPUTER], "1");
	assert.equal(body.labels[`${COMPUTER}.image`], "agentrun-debian");
	assert.equal(body.snapshot, "agentrun-debian");
	assert.equal(body.target, "eu");
	assert.equal(body.ttlMinutes, 11, "whole minutes, up: never under the lifetime");
	assert.equal(body.autoStopInterval, 15);
	assert.equal(body.autoDeleteInterval, 30);
	assert.equal(body.networkBlockAll, true);
	assert.equal(body.public, false);
	assert.deepEqual(body.env, {});
	for (const field of ["cpu", "gpu", "gpuType", "memory", "disk"]) assert.equal(Object.hasOwn(body, field), false, `${field}: a snapshot carries its own resources`);
	// The same request again is the same name: Daytona never holds two sandboxes of one request.
	await provider.create(spec, { requestId: "r-body" });
	const names = rec.requests.filter((r) => r.method === "POST" && r.path === "/api/sandbox").map((r) => r.body.name);
	assert.equal(names.length, 2);
	assert.equal(new Set(names).size, 1);
});

test('create(): image "default" sends no snapshot, so Daytona makes the sandbox from its default; unset, autoDeleteMinutes sends -1', async () => {
	const rec = refusedCreate();
	const provider = new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch: rec.fetch, timeouts: TIMEOUTS });
	await provider.create({ ...SPEC, image: "default" }, { requestId: "r-default" });
	const body = posted(rec);
	assert.equal(Object.hasOwn(body, "snapshot"), false);
	assert.equal(Object.hasOwn(body, "target"), false, "no target: the organization's");
	assert.equal(body.autoStopInterval, 0);
	assert.equal(body.autoDeleteInterval, -1);
});

test("create() of a GPU computer asks for the GPU snapshot and no resources, ephemeral (autoDeleteInterval 0) in region earth, whatever the target", async () => {
	for (const [options, snapshot] of [
		[{}, "daytona-gpu"],
		[{ gpuSnapshot: "agentrun-archil-gpu-h100-0123456789ab" }, "agentrun-archil-gpu-h100-0123456789ab"],
	]) {
		const rec = refusedCreate();
		const provider = new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch: rec.fetch, timeouts: TIMEOUTS, target: "eu", autoDeleteMinutes: 30, ...options });
		await provider.create({ ...SPEC, image: "default", gpu: GPU }, { requestId: `r-gpu-${snapshot}` });
		const body = posted(rec);
		assert.equal(body.snapshot, snapshot);
		assert.equal(body.target, "earth");
		assert.equal(body.autoDeleteInterval, 0);
		for (const field of ["cpu", "gpu", "gpuType", "memory", "disk"]) assert.equal(Object.hasOwn(body, field), false, field);
	}
});

test("a name Daytona already holds (409) is exists, and makes and deletes nothing", async () => {
	const { rec, provider } = setup({ "GET /api/sandbox": { body: { items: [] } }, "POST /api/sandbox": { status: 409, body: { statusCode: 409, message: "Sandbox with name computer-x already exists" } } });
	const made = await provider.create(SPEC, { requestId: "r-409" });
	assert.equal(made.error?.code, "exists", JSON.stringify(made));
	assert.equal(rec.requests.filter((r) => r.method === "DELETE").length, 0);
});

test("a create Daytona refuses for its organization's memory limit (400) is limit, sent once, and makes and deletes nothing", async () => {
	const body = { statusCode: 400, message: "Total memory limit exceeded. Maximum allowed: 10GiB. To increase concurrency limits, upgrade your organization's Tier by visiting https://app.daytona.io/dashboard/limits.", error: "Bad Request" };
	const { rec, provider } = setup({ "GET /api/sandbox": { body: { items: [] } }, "POST /api/sandbox": { status: 400, body } });
	const made = await provider.create(SPEC, { requestId: "r-capacity" });
	assert.equal(made.error?.code, "limit", JSON.stringify(made));
	assert.equal(rec.requests.filter((r) => r.method === "POST").length, 1);
	assert.equal(rec.requests.filter((r) => r.method === "DELETE").length, 0);
});

test("the read-back: Daytona's states as the adapter's, its end, its GPUs and its words for a failure; a destroyed sandbox is none", async () => {
	const read = async (fields) => {
		const sb = sandbox(fields);
		const { provider } = setup({ [`GET /api/sandbox/${sb.id}`]: { body: sb } });
		return await provider.host.get(sb.id, { timeoutMs: 1_000 });
	};
	const autoDestroyAt = "2026-01-02T03:04:05.000Z";
	const clean = await read({ autoDestroyAt });
	assert.deepEqual(Object.keys(clean).sort(), ["endsAt", "id", "labels", "resources", "state"], "no drift, network or image: Daytona's create options are not read back; what it gave the sandbox is (resources)");
	assert.equal(clean.state, "running");
	assert.equal(clean.endsAt.toISOString(), autoDestroyAt);
	for (const [state, want] of [
		["started", "running"],
		["creating", "starting"],
		["pulling_snapshot", "starting"],
		["stopping", "stopped"],
		["pausing", "stopped"],
		["stopped", "stopped"],
		["archived", "stopped"],
		["destroying", "gone"],
		["error", "gone"],
	]) {
		assert.equal((await read({ state })).state, want, state);
	}
	// A sandbox being destroyed cannot start again: it reads gone, while the wait after a delete waits for Daytona's 404.
	assert.equal((await read({ state: "started", desiredState: "destroyed" })).state, "gone", "asked to destroy, still started: going");
	assert.equal((await read({ state: "error", errorReason: "no capacity" })).why, "no capacity");
	assert.equal((await read({ state: "build_failed" })).why, "Daytona reads the sandbox build_failed, with no reason given", "a failed sandbox with no reason still carries a why");
	assert.equal((await read({ state: "destroying" })).why, undefined);
	assert.equal(await read({ state: "destroyed" }), undefined, "a destroyed sandbox is one Daytona no longer has");
	assert.equal(Object.hasOwn(await read({ snapshot: "daytona-gpu", gpu: 1, gpuType: "H100", autoDeleteInterval: 0 }), "gpu"), false, "a GPU is the adapter's label, not a read-back");
	const { provider } = setup({ [`GET /api/sandbox/${REF.id}`]: { status: 404, body: { statusCode: 404, message: "not found" } } });
	assert.equal(await provider.host.get(REF.id, { timeoutMs: 1_000 }), undefined);
});

test("the read-back's resources are what Daytona's answer says the sandbox was given (memory and disk in GiB), each only where it says it", async () => {
	const read = async (fields) => {
		const sb = sandbox(fields);
		const { provider } = setup({ [`GET /api/sandbox/${sb.id}`]: { body: sb } });
		return await provider.host.get(sb.id, { timeoutMs: 1_000 });
	};
	assert.deepEqual((await read({ cpu: 4, memory: 8, disk: 10, gpu: 1, gpuType: "H100" })).resources, { cpus: 4, memoryMb: 8192, diskGb: 10, gpu: { type: "H100", count: 1 } });
	assert.deepEqual((await read({ cpu: 2, memory: 4 })).resources, { cpus: 2, memoryMb: 4096 }, "no disk or GPU said: none");
	assert.deepEqual((await read({ cpu: 2, memory: undefined, gpu: 0, gpuType: "H100" })).resources, { cpus: 2 }, "no GPUs given");
	assert.deepEqual((await read({ cpu: 2, memory: undefined, gpu: 1 })).resources, { cpus: 2 }, "a GPU count with no type is no GPU figure");
	assert.equal(Object.hasOwn(await read({ cpu: "four", memory: -1 }), "resources"), false, "a figure that is not a positive number is none");
});

test("list: the adapter's label alone is asked for, every page followed, destroyed ones left out; the adapter keeps the rest by labels and reads each by get", async () => {
	const mine = sandbox({ id: "sb-1", labels: { ...sandbox().labels, team: "a" } });
	const other = sandbox({ id: "sb-2", labels: { ...sandbox().labels, team: "b" } });
	const destroyed = sandbox({ id: "sb-3", state: "destroyed", labels: { ...sandbox().labels, team: "a" } });
	const { rec, provider } = setup({
		"GET /api/sandbox": (request) => (request.query.get("cursor") === null ? { body: { items: [mine, destroyed], nextCursor: "page-2" } } : { body: { items: [other] } }),
		"GET /api/sandbox/sb-1": { body: mine },
	});
	const listed = await provider.host.list({ team: "a" }, { timeoutMs: 1_000 });
	assert.deepEqual(listed.map((m) => [m.id, m.state]), [["sb-1", "running"], ["sb-2", "running"]], "the listing as it reads");
	const pages = rec.requests.filter((r) => r.path === "/api/sandbox");
	assert.equal(pages.length, 2);
	for (const page of pages) assert.deepEqual(JSON.parse(page.query.get("labels")), { [COMPUTER]: "1" });
	const infos = await provider.list({ team: "a" });
	assert.deepEqual(infos.value.map((info) => [info.ref.id, info.network]), [["sb-1", "none"]]);
	assert.equal(rec.requests.filter((r) => r.path === "/api/sandbox/sb-1").length, 1, "one get of the listed computer kept: the listing finds, get answers");
});

test("a sandbox Daytona is destroying is gone: connect answers gone and list leaves it out; release still waits for Daytona's 404", async () => {
	const going = sandbox({ state: "destroying", desiredState: "destroyed" });
	const { provider } = setup({ "GET /api/sandbox": { body: { items: [going] } }, [`GET /api/sandbox/${REF.id}`]: { body: going } });
	const connected = await provider.connect(REF);
	assert.equal(connected.error?.code, "gone", JSON.stringify(connected));
	assert.match(connected.error.message, /is going/);
	assert.deepEqual((await provider.list({})).value, [], "a going sandbox is not listed, stopped or otherwise");

	let deleted = false;
	let destroying = 3;
	const released = setup({
		[`GET /api/sandbox/${REF.id}`]: () => (!deleted ? { body: sandbox() } : destroying-- > 0 ? { body: going } : { status: 404, body: { statusCode: 404, message: "not found" } }),
		[`DELETE /api/sandbox/${REF.id}`]: () => {
			deleted = true;
			return { status: 200 };
		},
	});
	assert.deepEqual(await released.provider.release(REF, "delete"), { ok: true, value: undefined });
	assert.ok(destroying < 0, "release ended only once Daytona answered 404, not while it read the sandbox destroying");
});

test("every request carries the key passed in, the source header and no redirect, whatever DAYTONA_ or COMPUTER_DAYTONA_ names hold; a refused key is never echoed", async () => {
	const rec = recorder();
	await withProcessEnv({ DAYTONA_API_KEY: BARE, COMPUTER_DAYTONA_API_KEY: BARE, DAYTONA_API_URL: "https://prod.example.invalid" }, async () => {
		const provider = create({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch: rec.fetch, timeouts: TIMEOUTS });
		assert.equal((await provider.create(SPEC, { requestId: "r-key" })).error?.code, "denied", "the listing by name the create starts with");
		assert.equal((await provider.list({})).error?.code, "denied");
		const tested = await provider.testConnection();
		assert.equal(tested.error?.code, "unauthorized");
		assert.doesNotMatch(tested.error.message, new RegExp(KEY));
		assert.equal((await provider.release(REF, "delete")).error?.code, "denied");
		assert.equal((await provider.connect(REF)).error?.code, "denied");
		assert.equal((await provider.attach({ labels: { team: "a" } })).error?.code, "denied");
	});
	assert.ok(rec.requests.length >= 6);
	for (const request of rec.requests) {
		assert.equal(request.host, "api.daytona.test", `${request.method} ${request.path}: options.apiUrl, never DAYTONA_API_URL`);
		assert.equal(request.headers.Authorization, `Bearer ${KEY}`, `${request.method} ${request.path}`);
		assert.equal(request.headers["X-Daytona-Source"], "agentrun-computer");
		assert.equal(request.redirect, "error", `${request.method} ${request.path}: a followed redirect would keep the key`);
	}
	assert.doesNotMatch(JSON.stringify(rec.requests), new RegExp(BARE));
});

test("a redirect is never followed, and a toolbox URL that is not https is refused before the key is sent to it", async () => {
	const redirecting = new DaytonaProvider({
		apiKey: KEY,
		apiUrl: API,
		daemonPath: DAEMON,
		timeouts: TIMEOUTS,
		fetch: async () => {
			throw new TypeError("fetch failed", { cause: new Error("unexpected redirect") });
		},
	});
	const listed = await redirecting.list({});
	assert.equal(listed.error?.code, "vendor");
	assert.match(listed.error.message, /redirect, which is never followed/);
	const sb = sandbox({ toolboxProxyUrl: "http://proxy.daytona.test/toolbox" });
	const { rec, provider } = setup({ [`GET /api/sandbox/${sb.id}`]: { body: sb } });
	const connected = await provider.connect(REF);
	assert.equal(connected.error?.code, "vendor");
	assert.match(connected.error.message, /the toolbox URL Daytona gave for \S+ must be https, so the key never crosses in the clear: http:/);
	assert.deepEqual([...new Set(rec.requests.map((r) => r.host))], ["api.daytona.test"], "nothing went to the toolbox");
});

test("download: GET files/download on the sandbox's toolbox, the path a query, the bytes as they come with the key; a refusal throws in Daytona's words", async () => {
	const bytes = Buffer.from([0, 1, 2, 255, 10, 13, 0]);
	const requests = [];
	const fetch = async (url, init = {}) => {
		const at = new URL(url);
		requests.push({ method: init.method, host: at.host, path: at.pathname, query: at.searchParams.get("path"), headers: init.headers ?? {} });
		if (at.pathname === `/api/sandbox/${REF.id}`) return Response.json(sandbox());
		if (at.pathname === `/toolbox/${REF.id}/files/download` && at.searchParams.get("path") === "/run/agentrun-read/a b") return new Response(bytes, { headers: { "content-type": "application/octet-stream" } });
		if (at.pathname === `/toolbox/${REF.id}/files/download`) return Response.json({ statusCode: 404, message: "file not found" }, { status: 404 });
		return Response.json({ statusCode: 401, message: "Invalid credentials" }, { status: 401 });
	};
	const provider = new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch, timeouts: TIMEOUTS });
	assert.equal(typeof provider.host.download, "function", "a Daytona host on connect exec has download");
	const got = await provider.host.download(REF.id, "/run/agentrun-read/a b", { timeoutMs: 1_000 });
	assert.equal(Buffer.compare(Buffer.from(got), bytes), 0, "the bytes, binary as they are");
	const download = requests.find((r) => r.path.endsWith("/files/download"));
	assert.deepEqual([download.method, download.host, download.path, download.query], ["GET", "proxy.daytona.test", `/toolbox/${REF.id}/files/download`, "/run/agentrun-read/a b"]);
	assert.equal(new Headers(download.headers).get("authorization"), `Bearer ${KEY}`);
	await assert.rejects(provider.host.download(REF.id, "/run/agentrun-read/gone", { timeoutMs: 1_000 }), (error) => {
		assert.equal(error.code, "not_found");
		assert.match(error.message, /file not found/);
		return true;
	});
});

test("a read past one chunk on a Daytona computer comes through the toolbox's files/download, not the bridge: the bridge carries the first chunk alone (the host's other calls played by the adapter's fake host)", async () => {
	const chunk = 512 * 1024;
	const big = Buffer.alloc(2 * chunk + 3);
	for (let i = 0; i < big.length; i++) big[i] = i % 251;
	const downloads = [];
	let fake;
	const fetch = async (url, init = {}) => {
		const at = new URL(url);
		const sandboxAt = /^\/api\/sandbox\/([^/]+)$/.exec(at.pathname);
		if (init.method === "GET" && sandboxAt) return Response.json(sandbox({ id: sandboxAt[1] }));
		const fileAt = /^\/toolbox\/([^/]+)\/files\/download$/.exec(at.pathname);
		if (init.method === "GET" && fileAt) {
			const path = at.searchParams.get("path");
			downloads.push(path);
			const bytes = fake.machines.get(fileAt[1])?.files.get(path);
			return bytes ? new Response(bytes) : Response.json({ statusCode: 404, message: "file not found" }, { status: 404 });
		}
		return assert.fail(`no other request to Daytona: ${init.method} ${at.pathname}`);
	};
	const provider = new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch, timeouts: { ...TIMEOUTS, listedStableMs: 0 } });
	({ fake } = fakeHostFor(provider));
	const made = await provider.create(SPEC, { requestId: "r-big-read" });
	assert.equal(made.ok, true, made.ok ? "" : `${made.error.code}: ${made.error.message}`);
	const m = fake.machines.get(made.value.id);
	m.files.set("/work/big.bin", big);
	const connected = await provider.connect({ id: made.value.id, name: made.value.name });
	assert.equal(connected.ok, true, connected.ok ? "" : `${connected.error.code}: ${connected.error.message}`);
	const before = fake.requests.length;
	const read = await readFile(connected.value.client, "/work/big.bin");
	assert.equal(read.ok, true, read.ok ? "" : `${read.error.code}: ${read.error.message}`);
	assert.equal(Buffer.compare(Buffer.from(read.value), big), 0, "every byte, in order");
	const bridged = fake.requests.slice(before).filter((r) => r.method === "files.read" && r.params.path === "/work/big.bin");
	assert.deepEqual(bridged.map((r) => r.params.offset), [0], "the bridge carried the first chunk alone");
	assert.equal(downloads.length, 1, "one download");
	assert.match(downloads[0], /^\/run\/agentrun-read\/[0-9a-f]{32}$/, "of the copy made as the daemon's user");
	// Its removal never holds up the read: a moment for it to run.
	for (let i = 0; i < 100 && m.files.has(downloads[0]); i++) await new Promise((done) => setTimeout(done, 5));
	assert.equal(m.files.has(downloads[0]), false, "the copy is removed");
	await connected.value.close();
});

/** A body of `bytes` handed out 64 KiB at a time as it is read, and how many bytes were read of it. */
function counted(bytes) {
	let at = 0;
	const body = new ReadableStream({
		pull(controller) {
			if (at >= bytes.length) return controller.close();
			const piece = bytes.subarray(at, at + 64 * 1024);
			at += piece.length;
			controller.enqueue(new Uint8Array(piece));
		},
	});
	return { body, read: () => at };
}

test("download: a body past the byte cap it is given is cut off as it comes, never held whole, and fails limit; one within it comes whole", async () => {
	const cap = 1024 * 1024;
	const big = Buffer.alloc(64 * 1024 * 1024, 1);
	let served;
	const fetch = async (url) => {
		const at = new URL(url);
		if (at.pathname === `/api/sandbox/${REF.id}`) return Response.json(sandbox());
		const path = at.searchParams.get("path");
		served = counted(path === "/run/agentrun-read/big" ? big : big.subarray(0, cap));
		return new Response(served.body, { headers: { "content-type": "application/octet-stream" } });
	};
	const provider = new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch, timeouts: TIMEOUTS });
	await assert.rejects(provider.host.download(REF.id, "/run/agentrun-read/big", { timeoutMs: 5_000 }, cap), (error) => {
		assert.equal(error.code, "limit", `${error.code}: ${error.message}`);
		assert.match(error.message, /past 1048576 bytes/);
		return true;
	});
	// The stream reads a piece or two ahead of the reader: a few pieces past the cap at most, never the body.
	assert.ok(served.read() <= cap + 4 * 64 * 1024, `read ${served.read()} bytes of a 64 MiB body with a cap of ${cap}: a few pieces past the cap at most`);
	const whole = await provider.host.download(REF.id, "/run/agentrun-read/fits", { timeoutMs: 5_000 }, cap);
	assert.equal(whole.length, cap, "a body of the cap's size comes whole");
});

test("a Daytona read of a file that grows after its first chunk downloads at most the size the daemon read and one byte, and the read still ends in the file's bytes", async () => {
	const chunk = 512 * 1024;
	const first = Buffer.alloc(2 * chunk + 3);
	for (let i = 0; i < first.length; i++) first[i] = i % 251;
	// What the run wrote while the read went on: the file 32 MiB longer than the daemon's size by the time it is copied.
	const grown = Buffer.concat([first, Buffer.alloc(32 * 1024 * 1024, 9)]);
	const served = [];
	let fake;
	const fetch = async (url, init = {}) => {
		const at = new URL(url);
		const sandboxAt = /^\/api\/sandbox\/([^/]+)$/.exec(at.pathname);
		if (init.method === "GET" && sandboxAt) return Response.json(sandbox({ id: sandboxAt[1] }));
		const fileAt = /^\/toolbox\/([^/]+)\/files\/download$/.exec(at.pathname);
		if (init.method === "GET" && fileAt) {
			const bytes = fake.machines.get(fileAt[1])?.files.get(at.searchParams.get("path"));
			if (bytes === undefined) return Response.json({ statusCode: 404, message: "file not found" }, { status: 404 });
			const body = counted(bytes);
			served.push(body);
			return new Response(body.body);
		}
		return assert.fail(`no other request to Daytona: ${init.method} ${at.pathname}`);
	};
	const provider = new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch, timeouts: { ...TIMEOUTS, listedStableMs: 0 } });
	const onStep = (step, m) => {
		if (step === "exec read-stage" && m.files.get("/work/grow.bin") === first) m.files.set("/work/grow.bin", grown);
	};
	({ fake } = fakeHostFor(provider, { onStep }));
	const made = await provider.create(SPEC, { requestId: "r-grow-read" });
	assert.equal(made.ok, true, made.ok ? "" : `${made.error.code}: ${made.error.message}`);
	fake.machines.get(made.value.id).files.set("/work/grow.bin", first);
	const connected = await provider.connect({ id: made.value.id, name: made.value.name });
	assert.equal(connected.ok, true, connected.ok ? "" : `${connected.error.code}: ${connected.error.message}`);
	const read = await readFile(connected.value.client, "/work/grow.bin");
	assert.equal(served.length, 1, "the copy was asked for once");
	assert.ok(served[0].read() <= first.length + 1 + 4 * 64 * 1024, `read ${served[0].read()} bytes of the copy for a file the daemon read as ${first.length}`);
	assert.equal(read.ok, true, read.ok ? "" : `${read.error.code}: ${read.error.message}`);
	assert.equal(Buffer.compare(Buffer.from(read.value).subarray(0, first.length), first), 0, "the daemon answers the read the copy could not");
	await connected.value.close();
});

test("network(): refuses a form Daytona never makes, with refused and no request: a Daytona computer's network is fixed at create (the read is the adapter's probe from inside)", async () => {
	const { rec, provider } = setup({ [`GET /api/sandbox/${REF.id}`]: { body: sandbox() } });
	for (const policy of [{ allow: [] }, { allow: ["198.51.100.0/24"] }, "wifi"]) {
		const changed = await provider.network(REF, policy);
		assert.equal(changed.error?.code, "refused", JSON.stringify(policy));
		assert.match(changed.error.message, /fixed at create/);
	}
	assert.deepEqual(rec.requests, [], "a refused change asks Daytona nothing");
});

/** A toolbox that takes a session and records the command each exec is given, then refuses the command (400). */
function toolboxRecorder() {
	const commands = [];
	const rec = recorder({ [`GET /api/sandbox/${REF.id}`]: { body: sandbox() }, [`POST /toolbox/${REF.id}/process/session`]: { body: {} } });
	const fetch = async (url, init = {}) => {
		const at = new URL(url);
		if (init.method === "POST" && /\/process\/session\/[^/]+\/exec$/.test(at.pathname)) {
			rec.requests.push({ method: init.method, host: at.host, path: at.pathname, headers: init.headers ?? {} });
			commands.push(JSON.parse(init.body));
			return new Response(JSON.stringify({ statusCode: 400, message: "refused" }), { status: 400 });
		}
		if (init.method === "DELETE") return new Response(null, { status: 204 });
		return rec.fetch(url, init);
	};
	return { commands, fetch, requests: rec.requests };
}

/** A log stream that opens at once and sends nothing: the command's output is not what these tests read. */
const openSocket = () => {
	const listeners = {};
	queueMicrotask(() => listeners.open?.({}));
	return { binaryType: "", addEventListener: (type, listener) => (listeners[type] = listener), close: () => listeners.close?.({ code: 1000 }) };
};

const DAYTONA_500 = { status: 500, body: { statusCode: 500, message: "internal error", code: "Internal Server Error" } };

/**
 * One exec with stdin over a toolbox whose input route answers `replies` in turn (a reply, or "throw" for no answer),
 * one line written: what it settled as, every input request's data, and every pause between two tries. The pause is
 * injected and records alone, so nothing waits on a clock.
 */
async function writeOnce(replies) {
	const inputs = [];
	const pauses = [];
	const left = [...replies];
	const rec = recorder({
		[`GET /api/sandbox/${REF.id}`]: { body: sandbox() },
		[`POST /toolbox/${REF.id}/process/session`]: { body: {} },
	});
	const fetch = async (url, init = {}) => {
		const at = new URL(url);
		if (init.method === "POST" && at.pathname.endsWith("/exec")) return new Response(JSON.stringify({ cmdId: "cmd-1" }), { status: 200 });
		if (init.method === "POST" && at.pathname.endsWith("/command/cmd-1/input")) {
			inputs.push(JSON.parse(init.body).data);
			const reply = left.shift() ?? { status: 204 };
			if (reply === "throw") throw new TypeError("fetch failed: other side closed");
			return new Response(reply.body === undefined ? null : typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body), { status: reply.status });
		}
		if (init.method === "DELETE") return new Response(null, { status: 204 });
		return rec.fetch(url, init);
	};
	const pause = async (ms) => {
		pauses.push(ms);
	};
	const provider = new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch, webSocket: openSocket, pause, timeouts: TIMEOUTS });
	const started = await provider.host.exec(REF.id, ["computerd", "stdio"], { timeoutMs: 1_000 });
	const line = '{"jsonrpc":"2.0","id":1,"method":"hello","params":{}}\n';
	let settled;
	try {
		await started.write(new TextEncoder().encode(line));
		settled = "ok";
	} catch (error) {
		settled = error.message;
	}
	await started.kill();
	return { settled, inputs, pauses, line };
}

test("stdin: a write Daytona answers its own 500 for is sent again, with a doubling pause, up to three tries; it never reached a reader, so the line is read once", async () => {
	const once = await writeOnce([DAYTONA_500]);
	assert.equal(once.settled, "ok");
	assert.deepEqual(once.inputs, [once.line, once.line], "the same whole line, sent again after the 500");
	assert.deepEqual(once.pauses, [1], "one pause of retryMs, injected: no clock");
	const always = await writeOnce([DAYTONA_500, DAYTONA_500, DAYTONA_500, DAYTONA_500]);
	assert.match(always.settled, /writing to the command failed \(vendor\): POST \/toolbox\/sb-0001\/process\/session\/agentrun-[0-9a-f]{16}\/command\/cmd-1\/input: 500 /);
	assert.equal(always.inputs.length, 3, "bounded: three tries in all");
	assert.deepEqual(always.pauses, [1, 2], "each pause twice the one before");
	assert.doesNotMatch(always.settled, /hello/, "its words never hold what was written");
});

test("stdin: a write is never sent again where the line may have reached the command: a 4xx, a 502, 503 or 504, a 500 that is not Daytona's own, or no answer", async () => {
	for (const reply of [
		{ status: 400, body: { statusCode: 400, message: "invalid body" } },
		{ status: 404, body: { statusCode: 404, message: "command not found" } },
		{ status: 410, body: { statusCode: 410, message: "command has already completed with exit code 0" } },
		{ status: 429, body: { statusCode: 429, message: "too many requests" } },
		{ status: 502 },
		{ status: 503, body: { statusCode: 503, message: "unavailable" } },
		{ status: 504, body: "gateway timeout" },
		{ status: 500 },
		{ status: 500, body: "<html>500</html>" },
		"throw",
	]) {
		const what = JSON.stringify(reply);
		const ran = await writeOnce([reply]);
		assert.notEqual(ran.settled, "ok", what);
		assert.equal(ran.inputs.length, 1, `${what}: sent once`);
		assert.deepEqual(ran.pauses, [], `${what}: no pause`);
	}
});

/**
 * A toolbox whose command cmd-1 the test drives: its log stream (send a frame, close it), its exit code in the session
 * (exitCode, unset while it runs), and every input, session read and delete recorded.
 */
function liveCommand({ sessionRead, deleteAnswer, pause, onNote, timeouts = TIMEOUTS } = {}) {
	const seen = { inputs: [], reads: 0, deleted: [], closedByClient: false };
	const command = { exitCode: undefined };
	const rec = recorder({ [`GET /api/sandbox/${REF.id}`]: { body: sandbox() }, [`POST /toolbox/${REF.id}/process/session`]: { body: {} } });
	const fetch = async (url, init = {}) => {
		const at = new URL(url);
		if (init.method === "POST" && at.pathname.endsWith("/exec")) return new Response(JSON.stringify({ cmdId: "cmd-1" }), { status: 200 });
		if (init.method === "POST" && at.pathname.endsWith("/command/cmd-1/input")) {
			seen.inputs.push(JSON.parse(init.body).data);
			return new Response(null, { status: 204 });
		}
		if (init.method === "GET" && /\/process\/session\/[^/]+$/.test(at.pathname)) {
			seen.reads++;
			if (sessionRead) return sessionRead();
			return new Response(JSON.stringify({ commands: [{ id: "cmd-1", ...(command.exitCode === undefined ? {} : { exitCode: command.exitCode }) }] }), { status: 200 });
		}
		if (init.method === "DELETE") {
			seen.deleted.push(at.pathname);
			if (deleteAnswer) return deleteAnswer(at.pathname, init);
			return new Response(null, { status: 204 });
		}
		return rec.fetch(url, init);
	};
	let listeners = {};
	let opened = () => {};
	const open = new Promise((done) => (opened = done));
	const webSocket = () => {
		listeners = {};
		queueMicrotask(() => {
			listeners.open?.({});
			opened();
		});
		return {
			binaryType: "",
			addEventListener: (type, listener) => (listeners[type] = listener),
			close: () => {
				seen.closedByClient = true;
				listeners.close?.({ code: 1000 });
			},
		};
	};
	const provider = new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch, webSocket, timeouts, ...(pause ? { pause } : {}), ...(onNote ? { onNote } : {}) });
	return {
		provider,
		seen,
		command,
		/** The log stream is open. */
		opened: open,
		send: (bytes) => listeners.message?.({ data: new Uint8Array(bytes).buffer }),
		/** The stream ends as Daytona's does: once the command's exit code is written. */
		end: (code) => {
			command.exitCode = code;
			listeners.close?.({ code: 1000 });
		},
	};
}

const frame = (prefix, text) => Buffer.concat([Buffer.from([prefix, prefix, prefix]), Buffer.from(text)]);

test("exec reads the log stream's prefixed lines as stdout and stderr, drops an echoed request, and reads the exit code once the stream ends, never while it runs", async () => {
	const live = liveCommand();
	const { runToExit } = await import("../dist/hosted/process.js");
	const running = runToExit(live.provider.host, REF.id, ["sh", "-c", "work"], { ms: 2_000, what: "a command" });
	await live.opened;
	live.send(Buffer.concat([frame(1, "out 1\n"), frame(2, "err 1\n"), frame(1, '{"jsonrpc":"2.0","id":1,"method":"hello"}\n'), frame(1, "out ")]));
	// The rest of that line, a character split across two frames.
	live.send(Buffer.from("€ 2\n").subarray(0, 1));
	for (let i = 0; i < 20; i++) await new Promise((done) => setImmediate(done));
	assert.equal(live.seen.reads, 0, "no session read while the stream is open: a bridge that runs for hours costs no call");
	live.send(Buffer.from("€ 2\n").subarray(1));
	live.end(3);
	const ran = await running;
	assert.equal(ran.ok, true, ran.ok ? "" : ran.error.message);
	assert.deepEqual(ran.value, { exitCode: 3, stdout: "out 1\nout € 2\n", stderr: "err 1\n" });
	assert.equal(live.seen.reads, 1, "one read, once the stream ended");
	assert.equal(live.seen.deleted.length, 1, "the session is removed");
});

test("exec's stdin goes to Daytona in whole lines, since its input call ends each with a newline; end() sends what is left, and kill removes the session", async () => {
	const live = liveCommand();
	const proc = await live.provider.host.exec(REF.id, ["computerd", "stdio"], { timeoutMs: 1_000 });
	await proc.write(Buffer.from('{"a":'));
	assert.deepEqual(live.seen.inputs, [], "half a line waits for its end");
	await proc.write(Buffer.from('1}\n{"b":'));
	assert.deepEqual(live.seen.inputs, ['{"a":1}\n']);
	await proc.end();
	assert.deepEqual(live.seen.inputs, ['{"a":1}\n', '{"b":']);
	await proc.kill();
	assert.equal(live.seen.closedByClient, true, "the log stream is closed");
	assert.equal(await proc.wait(), -1, "killed: no exit code is read");
	assert.equal(live.seen.reads, 0);
	assert.equal(live.seen.deleted.length, 1, "the session is removed, once");
});

test("exec: a failed read of the command's exit code ends the run with that failure, at once, its session removed; never a later timeout", async () => {
	const live = liveCommand({ sessionRead: () => new Response(JSON.stringify({ statusCode: 403, message: "session read refused" }), { status: 403 }) });
	const { runToExit } = await import("../dist/hosted/process.js");
	const began = Date.now();
	const running = runToExit(live.provider.host, REF.id, ["true"], { ms: 1_000, what: "a command" });
	await live.opened;
	live.end(0);
	const ran = await running;
	assert.equal(ran.ok, false);
	assert.equal(ran.error.code, "vendor", ran.error.message);
	assert.match(ran.error.message, /a command failed: reading the command's exit code failed .*403 .*session read refused/);
	assert.ok(Date.now() - began < 1_000, "it ends with the read, not at the call's bound");
	assert.equal(live.seen.reads, 1, "a 403 is never sent again");
	assert.equal(live.seen.deleted.length, 1, "the session is removed");
	assert.match(live.seen.deleted[0], /\/process\/session\/agentrun-[0-9a-f]{16}$/);
});

test("exec: an exit code the first read misses is read again at once, the pauses short and doubling up to pollMs: no fixed pause of pollMs", async () => {
	const pauses = [];
	// pollMs at its default (1 s); the pause is injected and records alone, so nothing waits on a clock.
	const { pollMs: _pollMs, ...timeouts } = TIMEOUTS;
	let reads = 0;
	const live = liveCommand({
		timeouts,
		pause: async (ms) => void pauses.push(ms),
		// The exit code shows on the fourth read: Daytona's session listing trails the log stream's end.
		sessionRead: () => new Response(JSON.stringify({ commands: [{ id: "cmd-1", ...(++reads >= 4 ? { exitCode: 0 } : {}) }] }), { status: 200 }),
	});
	const { runToExit } = await import("../dist/hosted/process.js");
	const running = runToExit(live.provider.host, REF.id, ["true"], { ms: 5_000, what: "a command" });
	await live.opened;
	live.end(0);
	const ran = await running;
	assert.equal(ran.ok, true, ran.ok ? "" : ran.error.message);
	assert.equal(ran.value.exitCode, 0);
	assert.equal(live.seen.reads, 4);
	assert.equal(pauses.length, 3, "one pause between two reads");
	assert.ok(pauses[0] <= 50, `the first pause is short, not pollMs: ${pauses}`);
	assert.deepEqual(pauses, [pauses[0], pauses[0] * 2, pauses[0] * 4], "each pause twice the one before");
});

test("exec: an exit code never read ends the command within the log grace, polled with bounded pauses that add up to it; the run reads no exit (-1)", async () => {
	const pauses = [];
	const { pollMs: _pollMs, ...timeouts } = TIMEOUTS;
	const live = liveCommand({ timeouts, pause: async (ms) => void pauses.push(ms), sessionRead: () => new Response(JSON.stringify({ commands: [{ id: "cmd-1" }] }), { status: 200 }) });
	const { runToExit } = await import("../dist/hosted/process.js");
	const running = runToExit(live.provider.host, REF.id, ["true"], { ms: 5_000, what: "a command" });
	await live.opened;
	live.end(0);
	const ran = await running;
	assert.equal(ran.ok, true, ran.ok ? "" : ran.error.message);
	assert.equal(ran.value.exitCode, -1, "no exit code was read");
	const total = pauses.reduce((sum, ms) => sum + ms, 0);
	assert.ok(total <= 5_000, `the pauses add up to the 5 s grace at most: ${total}`);
	assert.ok(total >= 4_000, `and close to it: ${total}`);
	assert.ok(Math.max(...pauses) <= 1_000, "none past pollMs");
	assert.equal(live.seen.reads, pauses.length + 1, "a read after each pause");
	assert.equal(live.seen.deleted.length, 1, "the session is removed");
});

test("exec: once the exit code is read, the command ends without waiting for its session's removal; the DELETE is still sent", async () => {
	let answer;
	const live = liveCommand({ deleteAnswer: () => new Promise((done) => (answer = done)) });
	const { runToExit } = await import("../dist/hosted/process.js");
	const running = runToExit(live.provider.host, REF.id, ["true"], { ms: 1_000, what: "a command" });
	await live.opened;
	live.end(0);
	const ran = await running;
	assert.equal(ran.ok, true, ran.ok ? "" : `${ran.error.code}: ${ran.error.message}`);
	assert.equal(ran.value.exitCode, 0, "the exit, with the session's DELETE still unanswered");
	assert.equal(live.seen.deleted.length, 1, "the session's removal was sent");
	answer?.(new Response(null, { status: 204 }));
});

/** Every unhandled rejection while body runs, and a turn of the loop after it, so one from a DELETE left behind shows. */
async function rejectionsDuring(body) {
	const seen = [];
	const record = (reason) => seen.push(reason);
	process.on("unhandledRejection", record);
	try {
		await body();
		await new Promise((done) => setTimeout(done, 20));
	} finally {
		process.off("unhandledRejection", record);
	}
	return seen;
}

/** Waits, bounded, for a note to be said. */
async function noteOf(notes) {
	for (let i = 0; i < 300 && notes.length === 0; i++) await new Promise((done) => setTimeout(done, 10));
	return notes;
}

test("exec: a session DELETE that fails (a 5xx) or never answers holds up no exit and leaks no rejection; its failure is said through onNote, never dropped", async () => {
	const { runToExit } = await import("../dist/hosted/process.js");
	const cases = [
		["a 500", () => new Response(JSON.stringify({ statusCode: 500, message: "the session store is down" }), { status: 500 }), /500 .*the session store is down/],
		// It answers only the call's bound, as fetch does: never on its own.
		["one that never answers", (_path, init) => new Promise((_done, refuse) => init.signal.addEventListener("abort", () => refuse(init.signal.reason))), /did not answer within 0\.3 s/],
	];
	for (const [what, deleteAnswer, words] of cases) {
		const notes = [];
		let ran;
		const unhandled = await rejectionsDuring(async () => {
			const live = liveCommand({ deleteAnswer, onNote: (note) => notes.push(note), timeouts: { ...TIMEOUTS, requestMs: 300 } });
			const began = Date.now();
			const running = runToExit(live.provider.host, REF.id, ["true"], { ms: 2_000, what: "a command" });
			await live.opened;
			live.end(0);
			ran = await running;
			assert.ok(Date.now() - began < 250, `${what}: the exit came before the DELETE's answer or bound`);
			assert.equal(live.seen.deleted.length, 1, `${what}: the DELETE was sent`);
			await noteOf(notes);
		});
		assert.equal(ran.ok, true, `${what}: ${ran.ok ? "" : ran.error.message}`);
		assert.equal(ran.value.exitCode, 0, what);
		assert.deepEqual(unhandled, [], `${what}: no unhandled rejection`);
		assert.equal(notes.length, 1, `${what}: said once`);
		assert.equal(notes[0].computer, REF.id, what);
		assert.match(notes[0].note, /^the session agentrun-[0-9a-f]{16} of a command that ended was not removed: /, what);
		assert.match(notes[0].note, words, what);
	}
});

test("exec: an onNote that throws is no failure of the command and leaks no rejection", async () => {
	const { runToExit } = await import("../dist/hosted/process.js");
	let told = 0;
	let ran;
	const unhandled = await rejectionsDuring(async () => {
		const live = liveCommand({
			deleteAnswer: () => new Response(null, { status: 503 }),
			onNote: () => {
				told++;
				throw new Error("a log that failed");
			},
		});
		const running = runToExit(live.provider.host, REF.id, ["true"], { ms: 2_000, what: "a command" });
		await live.opened;
		live.end(0);
		ran = await running;
		for (let i = 0; i < 100 && told === 0; i++) await new Promise((done) => setTimeout(done, 10));
	});
	assert.equal(ran.ok, true);
	assert.equal(told, 1, "said");
	assert.deepEqual(unhandled, []);
});

test("delete waits for the sandbox's session DELETEs still running: the sandbox's own DELETE goes only after they answer, never racing them", async () => {
	const { runToExit } = await import("../dist/hosted/process.js");
	let answer;
	const live = liveCommand({
		deleteAnswer: (path) => (/\/process\/session\//.test(path) ? new Promise((done) => (answer = done)) : new Response(null, { status: 204 })),
	});
	const running = runToExit(live.provider.host, REF.id, ["true"], { ms: 2_000, what: "a command" });
	await live.opened;
	live.end(0);
	assert.equal((await running).ok, true);
	assert.equal(live.seen.deleted.length, 1, "the session's DELETE is out, unanswered");
	let deleted = false;
	const deleting = live.provider.host.delete(REF.id, { timeoutMs: 2_000 }).then(() => (deleted = true));
	for (let i = 0; i < 20; i++) await new Promise((done) => setTimeout(done, 5));
	assert.equal(deleted, false, "the sandbox's delete waits");
	assert.deepEqual(live.seen.deleted.filter((path) => path.startsWith("/api/sandbox/")), [], "no DELETE of the sandbox while its session's runs");
	answer(new Response(null, { status: 204 }));
	await deleting;
	assert.equal(live.seen.deleted.at(-1), `/api/sandbox/${REF.id}`, "then the sandbox's");
	assert.equal(live.seen.deleted.length, 2);
});

test("a Daytona create runs one command between the daemon's upload and the bridge: the daemon installed, /tmp's session buses closed and init started together", async () => {
	const provider = new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch: async () => assert.fail("no request to Daytona"), timeouts: { ...TIMEOUTS, listedStableMs: 0 } });
	const { fake } = fakeHostFor(provider, { sockets: ["/tmp/dbus-Y8OW6E3FDx"] });
	const made = await provider.create(SPEC, { requestId: "r-one-start" });
	assert.equal(made.ok, true, made.ok ? "" : `${made.error.code}: ${made.error.message}`);
	const runs = fake.events.filter(({ what }) => what.startsWith("run ")).map(({ what }) => what);
	assert.deepEqual(runs.slice(0, 2), ["run boot", "run stdio"], "one command, not three");
	assert.ok(made.value.notes.includes("session buses in /tmp closed to the computer's user: /tmp/dbus-Y8OW6E3FDx"), made.value.notes.join("\n"));
});

test("exec is a session command of its own: argv as one shell line, async, no input echo, and Daytona adds no word of its own", async () => {
	const run = async (argv) => {
		const tb = toolboxRecorder();
		const provider = new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch: tb.fetch, timeouts: TIMEOUTS });
		await assert.rejects(provider.host.exec(REF.id, argv, { timeoutMs: 1_000 }), /400 .*refused/);
		assert.equal(tb.commands.length, 1);
		assert.equal(tb.commands[0].runAsync, true);
		assert.equal(tb.commands[0].suppressInputEcho, true);
		for (const request of tb.requests) assert.equal(request.headers.Authorization, `Bearer ${KEY}`);
		return tb.commands[0].command;
	};
	assert.equal(await run(["/usr/local/bin/tool", "run", "a1", "/f", "k=v:1"]), "/usr/local/bin/tool run a1 /f k=v:1", "plain words go as given");
	assert.equal(await run(["sh", "-c", 'echo "$1"', "sh", "it's"]), `sh -c 'echo "$1"' sh 'it'\\''s'`, "every word but a plain one quoted");
});

test("the loopback block: the toolbox's port declared, and open and allowlists taken, through init's egress proxy alone (it refuses the toolbox's port)", () => {
	const { provider } = setup();
	const { network, vendorAgentPorts } = provider.capabilities();
	assert.deepEqual(network, ["none", "open", "allow"]);
	assert.deepEqual(vendorAgentPorts, [2280]);
	for (const policy of ["open", { allow: ["example.com"] }]) assert.deepEqual(provider.check({ ...SPEC, network: policy }), [], JSON.stringify(policy));
});

test("create() under open or a list asks Daytona for the sandbox's network (networkBlockAll false) for init's egress proxy, and records the form in a label; under none it blocks it", async () => {
	for (const [network, blocked, form] of [
		["none", true, undefined],
		["open", false, "open"],
		[{ allow: ["Example.com"] }, false, "allow:example.com"],
	]) {
		const rec = refusedCreate();
		const provider = new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch: rec.fetch, timeouts: TIMEOUTS });
		await provider.create({ ...SPEC, network }, { requestId: `r-net-${JSON.stringify(network)}` });
		const body = posted(rec);
		assert.equal(body.networkBlockAll, blocked, JSON.stringify(network));
		assert.equal(body.labels[`${COMPUTER}.network`], form, JSON.stringify(network));
	}
});

/** A dial provider's server in tests: http on 127.0.0.1, which a dial provider takes in tests alone, its tokens and hub. */
const dialOf = () => ({ url: "http://127.0.0.1:8080", tokens: new MemoryMachineTokens(), hub: new AttachHub({ helloMs: 1_000 }) });
/** The boot env's names a dial sandbox's env holds: all but AGENTRUN_ATTACH_URL, which goes to agentrun-dial's start alone. */
const BOOT_NAMES = ["AGENTRUN_ATTACH_TOKEN", "AGENTRUN_DAEMON_SHA256", "AGENTRUN_DAEMON_URL", "AGENTRUN_INIT_ARGS"];

test("connect dial: create sends the boot env as the sandbox's env, AGENTRUN_ATTACH_URL left out, and its network on, from the snapshot named, and the host has no exec and no upload", async () => {
	const rec = refusedCreate();
	const dial = dialOf();
	const provider = new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch: rec.fetch, timeouts: TIMEOUTS, connect: "dial", dial });
	assert.equal(provider.host.facts.connect, "dial");
	assert.equal(provider.host.exec, undefined, "no exec");
	assert.equal(provider.host.upload, undefined, "no upload");
	assert.equal(provider.host.download, undefined, "no download");
	const made = await provider.create({ ...SPEC, image: "agentrun-archil-0123456789ab" }, { requestId: "r-dial" });
	assert.equal(made.error?.code, "invalid", "a create Daytona refused made nothing");
	const body = posted(rec);
	assert.equal(body.snapshot, "agentrun-archil-0123456789ab");
	assert.deepEqual(Object.keys(body.env).sort(), BOOT_NAMES);
	assert.equal("AGENTRUN_ATTACH_URL" in body.env, false, "the URL goes on agentrun-dial's start alone (README, Daytona on dial)");
	assert.equal(body.env.AGENTRUN_DAEMON_URL, "http://127.0.0.1:8080/v2/computers/daemon?arch=amd64");
	assert.match(body.env.AGENTRUN_ATTACH_TOKEN, new RegExp(`^${MACHINE_TOKEN_SOURCE}$`));
	assert.match(body.env.AGENTRUN_INIT_ARGS, /^--deadline \S+ --user 2510:2510 --own-network --max-deadline \S+$/);
	assert.equal(body.networkBlockAll, false, "its root reaches the server; its tools' network none is init's");
	assert.equal(dial.tokens.check(body.env.AGENTRUN_ATTACH_TOKEN), undefined, "a create Daytona refused has its token revoked");
	assert.equal(rec.requests.some((r) => r.url.startsWith(TOOLBOX)), false, "nothing goes through the toolbox");
	// Exec stays the default: no env, the network as the spec says, and the toolbox's exec and upload.
	const plain = setup({ "GET /api/sandbox": { body: { items: [] } }, "POST /api/sandbox": { status: 400, body: { statusCode: 400, message: "snapshot not found" } } });
	await plain.provider.create(SPEC, { requestId: "r-exec" });
	assert.deepEqual(posted(plain.rec).env, {});
	assert.equal(posted(plain.rec).networkBlockAll, true);
	assert.equal(plain.provider.host.facts.connect, undefined);
	assert.equal(typeof plain.provider.host.exec, "function");
	assert.equal(typeof plain.provider.host.upload, "function");
});

test("connect dial with DAYTONA_ATTACH_EGRESS's attachEgress: the boot env carries the relay as AGENTRUN_ATTACH_EGRESS, the public addresses unchanged; a desktop's too; exec sends no env still", async () => {
	assert.deepEqual(DAYTONA.keys.find((key) => key.name === "DAYTONA_ATTACH_EGRESS"), { name: "DAYTONA_ATTACH_EGRESS", option: "attachEgress", required: false });
	for (const kind of ["linux", "desktop"]) {
		const rec = refusedCreate();
		const provider = new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch: rec.fetch, timeouts: TIMEOUTS, connect: "dial", dial: dialOf(), attachEgress: "192.0.2.40:18443", kind });
		await provider.create({ ...SPEC, image: "agentrun-box-0123456789ab" }, { requestId: `r-dial-egress-${kind}` });
		const { env } = posted(rec);
		assert.deepEqual(Object.keys(env).sort(), [...BOOT_NAMES, "AGENTRUN_ATTACH_EGRESS", ...(kind === "desktop" ? ["DISPLAY"] : [])].sort(), kind);
		assert.equal(env.AGENTRUN_ATTACH_EGRESS, "192.0.2.40:18443");
		assert.equal(env.AGENTRUN_DAEMON_URL, "http://127.0.0.1:8080/v2/computers/daemon?arch=amd64");
	}
	const rec = refusedCreate();
	await new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch: rec.fetch, timeouts: TIMEOUTS, attachEgress: "192.0.2.40:18443" }).create(SPEC, { requestId: "r-exec-egress" });
	assert.deepEqual(posted(rec).env, {}, "a machine on exec dials nothing, so it is given nothing");
});

test("DAYTONA_PUBLIC_EGRESS's publicEgress: a dial machine's AGENTRUN_INIT_ARGS give init --public-egress after --network under open and a list, and never under none; the boot env's names unchanged", async () => {
	assert.deepEqual(DAYTONA.keys.find((key) => key.name === "DAYTONA_PUBLIC_EGRESS"), { name: "DAYTONA_PUBLIC_EGRESS", option: "publicEgress", required: false });
	for (const [network, form] of [
		["open", "open"],
		[{ allow: ["Example.com"] }, "allow:example.com"],
		["none", undefined],
	]) {
		const rec = refusedCreate();
		const provider = new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch: rec.fetch, timeouts: TIMEOUTS, connect: "dial", dial: dialOf(), publicEgress: "192.0.2.40:8443" });
		await provider.create({ ...SPEC, image: "agentrun-box-0123456789ab", network }, { requestId: `r-dial-public-${JSON.stringify(network)}` });
		const { env } = posted(rec);
		assert.deepEqual(Object.keys(env).sort(), BOOT_NAMES, JSON.stringify(network));
		if (form === undefined) assert.match(env.AGENTRUN_INIT_ARGS, /^--deadline \S+ --user 2510:2510 --own-network --max-deadline \S+$/, "none: no proxy, no public egress");
		else assert.match(env.AGENTRUN_INIT_ARGS, new RegExp(`^--deadline \\S+ --user 2510:2510 --own-network --max-deadline \\S+ --network ${form} --public-egress 192\\.0\\.2\\.40:8443$`), form);
	}
	const rec = refusedCreate();
	await new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch: rec.fetch, timeouts: TIMEOUTS, connect: "dial", dial: dialOf() }).create({ ...SPEC, image: "agentrun-box-0123456789ab", network: "open" }, { requestId: "r-dial-public-unset" });
	assert.match(posted(rec).env.AGENTRUN_INIT_ARGS, /--network open$/, "unset: init's flags as before");
});

/** A dial machine's token and attach URL in the host tests: a URL with words a shell would split or expand, quoted. */
const DIAL_TOKEN = `art_fake-test-key-not-a-secret-${"0".repeat(16)}`;
const DIAL_URL = "wss://agentrun.example/v2/computers/attach?a=1&b='2' $HOME";
/** What the adapter asks of a dial host's create: the boot env with every name, the URL among them. */
const dialRequest = () => ({
	name: REF.name,
	image: "agentrun-box-0123456789ab",
	labels: { [COMPUTER]: "1", [`${COMPUTER}.name`]: REF.name },
	lifetimeMs: 600_000,
	backstopAt: new Date(Date.now() + 900_000).toISOString(),
	egress: true,
	boot: { env: { AGENTRUN_ATTACH_URL: DIAL_URL, AGENTRUN_ATTACH_TOKEN: DIAL_TOKEN, AGENTRUN_DAEMON_URL: "https://agentrun.example/v2/computers/daemon?arch=amd64", AGENTRUN_DAEMON_SHA256: "0".repeat(64), AGENTRUN_INIT_ARGS: "--deadline x --user 2510:2510 --own-network" } },
});

/**
 * A Daytona whose one sandbox reads `states` in turn (the last one from then on; a state, or the sandbox's fields) and
 * whose toolbox takes the dial's session and command, or answers `session` / `exec` instead; `seen` holds each sandbox
 * read, session and command in order. The host is a dial provider's.
 */
function dialDaytona({ states = ["started"], session, exec, routes = {} } = {}) {
	const left = [...states];
	const seen = [];
	const read = () => {
		const next = left.length > 1 ? left.shift() : left[0];
		const fields = typeof next === "string" ? { state: next } : next;
		seen.push(`state ${fields.state}`);
		return sandbox({ ...fields, ...(fields.state === "error" ? { errorReason: "the snapshot's image could not be pulled" } : {}) });
	};
	const rec = recorder({
		"POST /api/sandbox": () => ({ body: read() }),
		[`GET /api/sandbox/${REF.id}`]: () => ({ body: read() }),
		[`POST /toolbox/${REF.id}/process/session`]: ({ body }) => {
			seen.push(`session ${body.sessionId}`);
			return session ?? { body: {} };
		},
		[`POST /toolbox/${REF.id}/process/session/agentrun-dial/exec`]: () => {
			seen.push("exec");
			return exec ?? { body: { cmdId: "cmd-dial" } };
		},
		...routes,
	});
	const provider = new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch: rec.fetch, timeouts: TIMEOUTS, connect: "dial", dial: dialOf() });
	return { rec, seen, host: provider.host };
}

test("connect dial: create sends every boot name but AGENTRUN_ATTACH_URL as the sandbox's env, then starts agentrun-dial in a session of its own, async, through dialLaunch's line (E2B's), the URL a quoted assignment on it and the token on none", async () => {
	const { rec, seen, host } = dialDaytona();
	assert.deepEqual(await host.create(dialRequest(), { timeoutMs: 2_000 }), { id: REF.id });
	const { env } = posted(rec);
	assert.deepEqual(Object.keys(env).sort(), BOOT_NAMES);
	assert.equal(env.AGENTRUN_ATTACH_TOKEN, DIAL_TOKEN, "the token stays in the sandbox's env, which a session command inherits");
	assert.deepEqual(seen.filter((one) => !one.startsWith("state")), ["session agentrun-dial", "exec"], "one session, one command");
	const ran = rec.requests.filter((r) => r.method === "POST" && r.path.endsWith("/process/session/agentrun-dial/exec"));
	assert.equal(ran.length, 1);
	assert.equal(ran[0].host, "proxy.daytona.test", "through the sandbox's toolbox");
	assert.equal(ran[0].body.runAsync, true);
	assert.equal(ran[0].body.command, dialLaunch({ attach: DIAL_URL }));
	for (const r of rec.requests.filter((one) => one.url.startsWith(TOOLBOX))) {
		assert.equal(`${r.url} ${JSON.stringify(r.body ?? null)}`.includes(DIAL_TOKEN), false, `${r.method} ${r.path} holds no token`);
	}
	assert.equal(rec.requests.some((r) => r.method === "DELETE"), false, "the session is kept: its log is the dial's last words");
});

test("connect dial: a sandbox that reads creating, then pulling_snapshot, gets agentrun-dial's session only once it reads started; one that reads error fails create in Daytona's words, with no session", async () => {
	const { seen, host } = dialDaytona({ states: ["creating", "pulling_snapshot", "pulling_snapshot", "started"] });
	await host.create(dialRequest(), { timeoutMs: 2_000 });
	const session = seen.indexOf("session agentrun-dial");
	assert.ok(session > 0, JSON.stringify(seen));
	assert.equal(seen.indexOf("state started") < session, true, JSON.stringify(seen));
	assert.deepEqual(seen.slice(0, 3), ["state creating", "state pulling_snapshot", "state pulling_snapshot"]);

	const failed = dialDaytona({ states: ["creating", "error"] });
	await assert.rejects(failed.host.create(dialRequest(), { timeoutMs: 2_000 }), (error) => {
		assert.equal(error.code, "vendor");
		assert.match(error.message, /the snapshot's image could not be pulled/);
		return true;
	});
	assert.equal(failed.seen.some((one) => one.startsWith("session")), false, "no session in a failed sandbox");

	// Asked to destroy while it starts: gone, as a read of the machine says, so create fails at that read.
	const doomed = dialDaytona({ states: ["creating", { state: "starting", desiredState: "destroyed" }] });
	await assert.rejects(doomed.host.create(dialRequest(), { timeoutMs: 2_000 }), (error) => {
		assert.equal(error.code, "vendor");
		assert.match(error.message, /Daytona reads the sandbox sb-0001 starting, to be destroyed, so agentrun-dial was not started/);
		return true;
	});
	assert.deepEqual(doomed.seen, ["state creating", "state starting"], "no read after it, and no session");

	const slow = dialDaytona({ states: ["creating"] });
	await assert.rejects(slow.host.create(dialRequest(), { timeoutMs: 100 }), (error) => {
		assert.equal(error.code, "timeout");
		assert.match(error.message, /did not read started within 0\.1 s/);
		return true;
	});
	assert.equal(slow.seen.some((one) => one.startsWith("session")), false);
});

test("connect dial: a session Daytona refuses fails create in its words, and the adapter deletes the sandbox it made; its token is revoked", async () => {
	const refused = dialDaytona({ exec: { status: 400, body: { statusCode: 400, message: "session refused: no shell" } } });
	await assert.rejects(refused.host.create(dialRequest(), { timeoutMs: 2_000 }), (error) => {
		assert.equal(error.code, "vendor", "a create that made a sandbox: the adapter's sweep deletes it");
		assert.match(error.message, /starting agentrun-dial in sb-0001 failed: .*session refused: no shell/);
		return true;
	});
	const unmade = dialDaytona({ session: { status: 500, body: { statusCode: 500, message: "toolbox not ready" } } });
	await assert.rejects(unmade.host.create(dialRequest(), { timeoutMs: 2_000 }), /starting agentrun-dial in sb-0001 failed: .*toolbox not ready/);

	// Through the provider: the sandbox it made is listed by its name and deleted.
	let made;
	const ID = REF.id;
	const rec = recorder({
		"GET /api/sandbox": () => ({ body: { items: made === undefined || made.state === "destroyed" ? [] : [made] } }),
		"POST /api/sandbox": ({ body }) => {
			made = sandbox({ id: ID, name: body.name, labels: body.labels, networkBlockAll: body.networkBlockAll });
			return { body: made };
		},
		[`GET /api/sandbox/${ID}`]: () => (made.state === "destroyed" ? { status: 404, body: { statusCode: 404, message: "Sandbox not found" } } : { body: made }),
		[`DELETE /api/sandbox/${ID}`]: () => {
			made.state = "destroyed";
			return { status: 204 };
		},
		[`POST /toolbox/${ID}/process/session`]: { body: {} },
		[`POST /toolbox/${ID}/process/session/agentrun-dial/exec`]: { status: 400, body: { statusCode: 400, message: "session refused: no shell" } },
	});
	const dial = dialOf();
	const provider = new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch: rec.fetch, timeouts: { ...TIMEOUTS, listedStableMs: 0 }, connect: "dial", dial });
	const created = await provider.create({ ...SPEC, image: "agentrun-box-0123456789ab" }, { requestId: "r-dial-session" });
	assert.equal(created.ok, false);
	assert.equal(created.error.code, "vendor");
	assert.match(created.error.message, /session refused: no shell/);
	assert.equal(made.state, "destroyed", "the sandbox create made was deleted");
	assert.equal(dial.tokens.check(posted(rec).env.AGENTRUN_ATTACH_TOKEN), undefined, "its token is revoked");
});

test("connect dial: dialLog is one read of agentrun-dial's command's log, the toolbox's plain text with its stream prefixes dropped; none when this host started no agentrun-dial there; a read that fails throws", async () => {
	const LOGS = `/toolbox/${REF.id}/process/session/agentrun-dial/command/cmd-dial/logs`;
	// The toolbox's answer to a client that names no SDK version: the log file as written, each write behind its stream's
	// prefix (daytonaio/daytona@b5a5d9e7 apps/daemon/pkg/toolbox/process/session/log.go:55-65).
	const framed = "\x01\x01\x01fetching the daemon\n\x02\x02\x02curl: (7) Failed to connect\n\x01\x01\x01connect: no route to host\n";
	const { host, rec } = dialDaytona({ routes: { [`GET ${LOGS}`]: { text: framed } } });
	assert.equal(typeof host.dialLog, "function");
	assert.equal(await host.dialLog(REF.id, { timeoutMs: 2_000 }), undefined, "no start by this host: agentrun-dial never started");
	await host.create(dialRequest(), { timeoutMs: 2_000 });
	const read = rec.requests.length;
	assert.equal(await host.dialLog(REF.id, { timeoutMs: 2_000 }), "fetching the daemon\ncurl: (7) Failed to connect\nconnect: no route to host\n");
	assert.deepEqual(rec.requests.slice(read).map((r) => `${r.method} ${r.path}`), [`GET ${LOGS}`], "one read: the command create started");
	assert.ok(rec.requests.every((r) => r.method !== "DELETE"));

	const down = dialDaytona({ routes: { [`GET ${LOGS}`]: { status: 502, body: { statusCode: 502, message: "bad gateway" } } } });
	await down.host.create(dialRequest(), { timeoutMs: 2_000 });
	await assert.rejects(down.host.dialLog(REF.id, { timeoutMs: 2_000 }));
	assert.equal(setup().provider.host.dialLog, undefined, "a host on exec has no dialLog");
});

test("connect dial: dialExit reads agentrun-dial's command in its session, undefined while it runs; redial starts it once more in a session of its own, by dialLaunch's line, and dialLog and dialExit read that one", async () => {
	const SESSION = `/toolbox/${REF.id}/process/session/agentrun-dial`;
	const AGAIN = `/toolbox/${REF.id}/process/session/agentrun-dial-2`;
	let exited;
	const { host, rec, seen } = dialDaytona({
		routes: {
			[`GET ${SESSION}`]: () => ({ body: { sessionId: "agentrun-dial", commands: [{ id: "cmd-other", exitCode: 0 }, { id: "cmd-dial", command: "...", ...(exited === undefined ? {} : { exitCode: exited }) }] } }),
			[`POST ${AGAIN}/exec`]: ({ body }) => {
				seen.push(`exec again ${body.command}`);
				return { body: { cmdId: "cmd-again" } };
			},
			[`GET ${AGAIN}`]: { body: { sessionId: "agentrun-dial-2", commands: [{ id: "cmd-again" }] } },
			[`GET ${AGAIN}/command/cmd-again/logs`]: { text: "\x01\x01\x01second start\n" },
		},
	});
	assert.equal(typeof host.dialExit, "function");
	assert.equal(await host.dialExit(REF.id, { timeoutMs: 2_000 }), undefined, "no start by this host");
	await assert.rejects(host.redial(REF.id, { timeoutMs: 2_000 }), /no agentrun-dial was started in the sandbox/);
	await host.create(dialRequest(), { timeoutMs: 2_000 });
	assert.equal(await host.dialExit(REF.id, { timeoutMs: 2_000 }), undefined, "it runs");
	exited = 3;
	assert.equal(await host.dialExit(REF.id, { timeoutMs: 2_000 }), 3, "its own command's exit, not another's");
	await host.redial(REF.id, { timeoutMs: 2_000 });
	assert.ok(seen.includes("session agentrun-dial-2"), seen.join(", "));
	const line = seen.find((one) => one.startsWith("exec again "))?.slice("exec again ".length);
	const firstLine = rec.requests.find((r) => r.method === "POST" && r.path === `${SESSION}/exec`)?.body.command;
	assert.equal(line, firstLine, "the line create's start ran");
	assert.ok(line.endsWith("exec /usr/local/bin/agentrun-dial"), line);
	assert.ok(!line.includes(DIAL_TOKEN), "the token is on no command line");
	assert.equal(await host.dialExit(REF.id, { timeoutMs: 2_000 }), undefined, "the second start runs");
	assert.equal(await host.dialLog(REF.id, { timeoutMs: 2_000 }), "second start\n");
	assert.ok(rec.requests.every((r) => r.method !== "DELETE"));
	assert.equal(setup().provider.host.dialExit, undefined, "a host on exec has no dialExit");
	assert.equal(setup().provider.host.redial, undefined, "nor redial");
});

test("connect dial: no Archil mount, no GPU and not Daytona's default snapshot, each refused in words; labels refused as on exec; no value but exec or dial", () => {
	const { provider, rec } = setup({}, { connect: "dial", dial: dialOf(), archilEgress: EGRESS });
	const caps = provider.capabilities();
	assert.equal(caps.kind, "linux");
	assert.equal(caps.daemon, "child", "init is agentrun-dial's child, and agentrun-dial a session command create starts");
	assert.deepEqual(caps.mount, ["sync"], "no Archil mount on dial, even with an egress: a synced folder alone, its /workspace made by agentrun-dial");
	assert.equal(caps.gpu, undefined, "no GPU on dial");
	assert.deepEqual(caps.vendorAgentPorts, [2280], "the toolbox still runs, and its port is still blocked");
	const mount = provider.check(ARCHIL_SPEC);
	assert.deepEqual(mount.map(({ field }) => field), ["mount"]);
	assert.ok(mount[0].message.includes(mountsOf(DAYTONA, () => false, true).unmounted.archil), mount[0].message);
	const gpu = provider.check({ ...SPEC, image: "default", gpu: GPU });
	assert.ok(gpu.length > 0 && gpu.every(({ field }) => field === "gpu"), JSON.stringify(gpu));
	assert.ok(gpu.some(({ message }) => /a Daytona computer that dials this server takes no GPU: daytona-gpu holds no agentrun-dial/.test(message)), JSON.stringify(gpu));
	assert.deepEqual(provider.check({ ...SPEC, labels: { "agentrun.computer.deadline": "never" } }).map(({ field }) => field), ["labels"]);
	assert.deepEqual(provider.check(SPEC), []);
	const plain = provider.check({ ...SPEC, image: "default" });
	assert.deepEqual(plain.map(({ field }) => field), ["image"], "Daytona's default snapshot holds no agentrun-dial");
	assert.match(plain[0].message, /Daytona's default snapshot has none, so it would never dial/);
	assert.throws(() => setup({}, { connect: "ssh" }), /connect is how Daytona reaches its machines, "exec" \(the default\) or "dial", not "ssh"/);
	assert.equal(rec.requests.length, 0);
});

test("kind desktop on connect dial: the desktop's groups, no GPU, the window manager computerd starts (init --window-manager), and DISPLAY beside the boot env, with no resources beside the snapshot; on connect exec it is refused when made, in kindRefusal's words", async () => {
	const rec = refusedCreate();
	const dial = dialOf();
	const provider = new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch: rec.fetch, timeouts: TIMEOUTS, connect: "dial", dial, kind: "desktop" });
	const caps = provider.capabilities();
	assert.equal(caps.kind, "desktop");
	assert.deepEqual(caps.groups, ["exec", "files", "processes", "screen", "input.pointer", "input.keys", "apps"]);
	assert.equal(caps.gpu, undefined);
	assert.equal(provider.host.facts.windowManager, true, "a snapshot of box/Dockerfile has xfwm4");
	const made = await provider.create({ ...SPEC, image: "agentrun-box-0123456789ab" }, { requestId: "r-dial-desktop" });
	assert.equal(made.error?.code, "invalid", "a create Daytona refused made nothing");
	const body = posted(rec);
	assert.deepEqual(Object.keys(body.env).sort(), [...BOOT_NAMES, "DISPLAY"]);
	assert.equal(body.env.DISPLAY, ":0");
	assert.match(body.env.AGENTRUN_INIT_ARGS, / --window-manager$/, "computerd starts the window manager, as root makes its network namespace");
	assert.deepEqual([body.cpu, body.memory, body.disk], [undefined, undefined, undefined], "the snapshot's 2 CPUs and 4 GB: no resources beside a snapshot");
	for (const connect of [undefined, "exec"]) {
		assert.throws(() => setup({}, { ...(connect ? { connect } : {}), kind: "desktop" }), /^Error: Daytona gives a desktop computer on connect "dial" alone, not "exec"$/, `connect ${connect}`);
		assert.equal(setup({}, { ...(connect ? { connect } : {}), kind: "linux" }).provider.capabilities().kind, "linux");
	}
});

test("Daytona's desktop configuration, as serve builds it over connect exec, makes a desktop over dial from the box snapshot: the sandbox boots from its env, dials, its X server starts over that socket and computerd starts xfwm4", async () => {
	const dial = dialServer();
	// The operator's snapshot of box/Dockerfile (AGENTRUN_DAYTONA_SNAPSHOT, box/build-daytona.py's name): it holds Xvfb and xfwm4.
	const SNAPSHOT = "agentrun-box-0123456789ab";
	const ID = "sb-desktop-1";
	let made;
	let booted;
	// A Daytona API that keeps the one sandbox it makes: it boots when agentrun-dial's session command runs, from the env
	// it was posted and the URL that command gives (bootDial).
	let env;
	const rec = recorder({
		"GET /api/sandbox": () => ({ body: { items: made === undefined || made.state === "destroyed" ? [] : [made] } }),
		"POST /api/sandbox": ({ body }) => {
			made = sandbox({ id: ID, name: body.name, snapshot: body.snapshot, labels: body.labels, networkBlockAll: body.networkBlockAll });
			env = body.env;
			return { body: made };
		},
		[`POST /toolbox/${ID}/process/session`]: { body: {} },
		[`POST /toolbox/${ID}/process/session/agentrun-dial/exec`]: ({ body }) => {
			const url = `${dial.url.replace(/^http/, "ws")}/v2/computers/attach`;
			assert.equal(body.command, dialLaunch({ attach: url }), "agentrun-dial dials the server's attach address");
			booted = bootDial({ ...env, AGENTRUN_ATTACH_URL: url }, dial, { daemon: readFileSync(DAEMON) });
			return { body: { cmdId: "cmd-dial" } };
		},
		[`GET /api/sandbox/${ID}`]: () => (made.state === "destroyed" ? { status: 404, body: { statusCode: 404, message: "Sandbox not found" } } : { body: made }),
		[`DELETE /api/sandbox/${ID}`]: () => {
			made.state = "destroyed";
			return { status: 204 };
		},
	});
	const { options } = DAYTONA.capabilities.find(({ kind }) => kind === "desktop");
	// serve's options for this provider: the keys' and the settings' (daytonaConnect exec), then the configuration's.
	const provider = new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch: rec.fetch, timeouts: { ...TIMEOUTS, listedStableMs: 0 }, dial, connect: "exec", ...options });
	assert.equal(provider.capabilities().kind, "desktop");
	assert.equal(provider.host.facts.connect, "dial");
	await desktopOverDial(provider, dial, () => booted, { image: SNAPSHOT, lifetimeMs: 600_000, network: "none" });
	const body = posted(rec);
	assert.equal(body.snapshot, SNAPSHOT, "made from the box snapshot");
	assert.deepEqual([body.cpu, body.memory, body.disk], [undefined, undefined, undefined], "the snapshot's 2 CPUs, 4 GB and 10 GB: no resources beside a snapshot");
	assert.equal(made.state, "destroyed", "release deleted the sandbox");
});

test("Daytona's descriptor offers a sandbox and, on connect dial, a desktop, and leaves no kind unserved", () => {
	assert.deepEqual(DAYTONA.capabilities.map(({ kind, options }) => [kind, options?.connect]), [["linux", undefined], ["desktop", "dial"]]);
	assert.equal(DAYTONA.unserved, undefined);
});

test("Daytona's descriptor declares the connect setting, with no default of its own: a server's settings pass it to create() as connect, else the provider's exec holds", () => {
	assert.deepEqual(DAYTONA.settings, [{ name: "daytonaConnect", option: "connect" }]);
});

test("a Daytona computer never bakes (no bake hook, on exec or dial): every create installs the daemon as before, from the spec's image, with no seed and no request to Daytona's snapshots", async () => {
	const fetched = [];
	const provider = new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch: async (url) => (fetched.push(String(url)), assert.fail("no request to Daytona")), timeouts: { ...TIMEOUTS, listedStableMs: 0 } });
	assert.equal(provider.host.bake, undefined, "exec: no bake hook");
	assert.equal(new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch: recorder().fetch, timeouts: TIMEOUTS, connect: "dial", dial: dialOf() }).host.bake, undefined, "dial: none either");
	const { fake } = fakeHostFor(provider);
	for (const requestId of ["r-no-bake-1", "r-no-bake-2"]) {
		const made = await provider.create(SPEC, { requestId });
		assert.equal(made.ok, true, made.ok ? "" : `${made.error.code}: ${made.error.message}`);
		const runs = fake.events.filter(({ machine, what }) => machine === made.value.ref.id && what.startsWith("run ")).map(({ what }) => what);
		assert.equal(runs[0], "run boot", `${requestId}: the daemon uploaded and installed, then init (${runs.join(", ")})`);
		assert.equal(fake.machines.get(made.value.ref.id).request.image, SPEC.image, `${requestId}: from the spec's image`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	assert.deepEqual(fake.seeds(), [], "no seed machine");
	assert.equal(fake.machines.size, 2, "one machine per create");
	assert.deepEqual(fetched, [], "no request to Daytona");
});

// --- the baked snapshot (src/hosted/bake.ts): the seed committed, then a snapshot of that with an entrypoint of its own ---

const SEED_ID = "sb-seed-0001";
const BAKE_NAME = "agentrun-probe-r1-0123456789ab-89abcdef";
const FS_REF = "registry.daytona.test/project-1/daytona-0f1e2d3c4b5a:daytona";

/** The routes of one bake: the seed's commit (fs) read missing `missing` times, then active; the snapshot over it pending, then `last`. */
function bakeRoutes({ missing = 1, pending = 1, last = { state: "active" }, seedAfter = "snapshotting" } = {}) {
	let fsReads = 0;
	let reads = 0;
	return {
		[`POST /api/sandbox/${SEED_ID}/snapshot`]: { body: sandbox({ id: SEED_ID, state: "snapshotting" }) },
		[`GET /api/sandbox/${SEED_ID}`]: { body: sandbox({ id: SEED_ID, state: seedAfter }) },
		[`GET /api/snapshots/${BAKE_NAME}-fs`]: () => (++fsReads <= missing ? { status: 404, body: { statusCode: 404, message: "Snapshot not found" } } : { body: { id: "snap-fs-1", name: `${BAKE_NAME}-fs`, state: "active", ref: FS_REF, cpu: 2, mem: 4, disk: 10, regionIds: ["eu"], sandboxClass: "container" } }),
		"POST /api/snapshots": { body: { id: "snap-2", name: BAKE_NAME, state: "pending" } },
		[`GET /api/snapshots/${BAKE_NAME}`]: () => (++reads <= pending ? { body: { id: "snap-2", name: BAKE_NAME, state: "pending" } } : { body: { id: "snap-2", name: BAKE_NAME, errorReason: null, ...last } }),
	};
}

test("Daytona's bake hook (connect exec): the seed committed as a snapshot of its own (<name>-fs), then the image a snapshot over that one's ref with the baked entrypoint and its size and region; answered once active, by its name, as booting (MachineRequest.ready)", async () => {
	const { rec, provider } = setup(bakeRoutes({ missing: 2, pending: 2 }));
	const { bake } = provider.host;
	const image = await bake.snapshot(SEED_ID, BAKE_NAME, { timeoutMs: 5_000 });
	assert.deepEqual(image, { image: BAKE_NAME, boots: true }, "its image runs a create's ready as it starts");
	const commit = rec.requests.find((r) => r.method === "POST" && r.path === `/api/sandbox/${SEED_ID}/snapshot`);
	assert.deepEqual(commit.body, { name: `${BAKE_NAME}-fs` }, "the seed's filesystem, no memory");
	const over = rec.requests.find((r) => r.method === "POST" && r.path === "/api/snapshots");
	assert.deepEqual(over.body, { name: BAKE_NAME, imageName: FS_REF, entrypoint: bakedEntrypoint, cpu: 2, memory: 4, disk: 10, regionId: "eu", sandboxClass: "container" });
	assert.equal(over.headers.Authorization, `Bearer ${KEY}`);
	const order = rec.requests.map((r) => `${r.method} ${r.path}`);
	assert.ok(order.indexOf("POST /api/snapshots") > order.lastIndexOf(`GET /api/snapshots/${BAKE_NAME}-fs`), "the second snapshot once the commit is there");
});

test("Daytona's bake: a commit that ends with no snapshot (the seed back to started, none of its name) throws in words, and the commit's wait never goes past its time", async () => {
	const lost = setup(bakeRoutes({ missing: 1_000, seedAfter: "started" }));
	await assert.rejects(lost.provider.host.bake.snapshot(SEED_ID, BAKE_NAME, { timeoutMs: 5_000 }), new RegExp(`the seed ${SEED_ID} was not committed: Daytona reads it started and has no snapshot ${BAKE_NAME}-fs`));
	assert.equal(lost.rec.requests.some((r) => r.path === "/api/snapshots" && r.method === "POST"), false, "no second snapshot");
	const slow = setup(bakeRoutes({ missing: 1_000_000 }));
	const began = Date.now();
	await assert.rejects(slow.provider.host.bake.snapshot(SEED_ID, BAKE_NAME, { timeoutMs: 200 }), /within 0\.2 s/);
	assert.ok(Date.now() - began < 2_000, `${Date.now() - began} ms`);
});

test("Daytona's bake, step 2 refused or failed (the pull of the commit's internal ref, say): the image is the commit alone, which does not boot (ready by exec); the failed snapshot deleted by its id, and onNote says which path ran", async () => {
	for (const [what, routes] of [
		["reads error", bakeRoutes({ last: { state: "error", errorReason: "failed to pull image" } })],
		["refused", { ...bakeRoutes(), "POST /api/snapshots": { status: 400, body: { statusCode: 400, message: "image registry.daytona.test/project-1 is not accessible" } } }],
	]) {
		const deleted = [];
		const notes = [];
		const { provider } = setup({ ...routes, "DELETE /api/snapshots/snap-2": () => (deleted.push("snap-2"), { status: 200 }) }, { onNote: (note) => notes.push(note) });
		const image = await provider.host.bake.snapshot(SEED_ID, BAKE_NAME, { timeoutMs: 5_000 });
		assert.deepEqual(image, { image: `${BAKE_NAME}-fs` }, `${what}: the commit, not booting`);
		assert.deepEqual(deleted, what === "refused" ? [] : ["snap-2"], `${what}: the failed snapshot deleted, where there is one`);
		assert.equal(notes.length, 1, JSON.stringify(notes));
		assert.match(notes[0].note, new RegExp(`^the snapshot ${BAKE_NAME} over the seed's commit was not made \\(.+\\), so computers start from the commit ${BAKE_NAME}-fs and run ready by a command`));
	}
	const slow = setup({ ...bakeRoutes({ pending: 1_000_000 }), "DELETE /api/snapshots/snap-2": { status: 200 } });
	assert.deepEqual(await slow.provider.host.bake.snapshot(SEED_ID, BAKE_NAME, { timeoutMs: 300 }), { image: `${BAKE_NAME}-fs` }, "not active in its time: the commit too");
});

test("Daytona's bake find (a process that starts again): the image by its name once active, booting; one still building waited for; else the commit alone, not booting, a failed image over it deleted; none: undefined, and what a bake left half made deleted by its id", async () => {
	const missing = { status: 404, body: { statusCode: 404, message: "Snapshot not found" } };
	const find = async (routes, timeoutMs = 2_000) => {
		const deleted = [];
		const { provider } = setup({ ...routes, "DELETE /api/snapshots/snap-2": () => (deleted.push("snap-2"), { status: 200 }), "DELETE /api/snapshots/snap-fs-1": () => (deleted.push("snap-fs-1"), { status: 200 }) });
		return { found: await provider.host.bake.find(BAKE_NAME, { timeoutMs }), deleted };
	};
	const active = await find({ [`GET /api/snapshots/${BAKE_NAME}`]: { body: { id: "snap-2", name: BAKE_NAME, state: "active" } } });
	assert.deepEqual(active, { found: { image: BAKE_NAME, boots: true }, deleted: [] });
	let reads = 0;
	const building = await find({ [`GET /api/snapshots/${BAKE_NAME}`]: () => ({ body: { id: "snap-2", name: BAKE_NAME, state: ++reads < 3 ? "pending" : "active" } }) });
	assert.deepEqual(building, { found: { image: BAKE_NAME, boots: true }, deleted: [] }, "another process's bake, waited for");
	const commit = await find({
		[`GET /api/snapshots/${BAKE_NAME}`]: { body: { id: "snap-2", name: BAKE_NAME, state: "error", errorReason: "failed to pull image" } },
		[`GET /api/snapshots/${BAKE_NAME}-fs`]: { body: { id: "snap-fs-1", name: `${BAKE_NAME}-fs`, state: "active" } },
	});
	assert.deepEqual(commit, { found: { image: `${BAKE_NAME}-fs` }, deleted: ["snap-2"] });
	const none = await find({ [`GET /api/snapshots/${BAKE_NAME}`]: missing, [`GET /api/snapshots/${BAKE_NAME}-fs`]: missing });
	assert.deepEqual(none, { found: undefined, deleted: [] });
	const half = await find({ [`GET /api/snapshots/${BAKE_NAME}`]: missing, [`GET /api/snapshots/${BAKE_NAME}-fs`]: { body: { id: "snap-fs-1", name: `${BAKE_NAME}-fs`, state: "pending" } } });
	assert.deepEqual(half, { found: undefined, deleted: ["snap-fs-1"] }, "a commit a bake left: deleted, so the bake's commit of that name is made");
	const stuck = await find({ [`GET /api/snapshots/${BAKE_NAME}`]: { body: { id: "snap-2", name: BAKE_NAME, state: "pending" } }, [`GET /api/snapshots/${BAKE_NAME}-fs`]: missing }, 200);
	assert.deepEqual(stuck, { found: undefined, deleted: ["snap-2"] }, "one not active in its time: deleted");
});

test("Daytona's bake forget: the image's snapshot and the commit under it deleted by their ids, read by name; one Daytona no longer has is skipped", async () => {
	const deleted = [];
	const routes = {
		[`GET /api/snapshots/${BAKE_NAME}`]: { body: { id: "snap-2", name: BAKE_NAME, state: "active" } },
		[`GET /api/snapshots/${BAKE_NAME}-fs`]: { status: 404, body: { statusCode: 404, message: "Snapshot not found" } },
		"DELETE /api/snapshots/snap-2": () => (deleted.push("snap-2"), { status: 200 }),
	};
	const { provider } = setup(routes);
	await provider.host.bake.forget(BAKE_NAME, { timeoutMs: 2_000 });
	assert.deepEqual(deleted, ["snap-2"]);
	const both = [];
	const second = setup({
		[`GET /api/snapshots/${BAKE_NAME}`]: { body: { id: "snap-2", name: BAKE_NAME } },
		[`GET /api/snapshots/${BAKE_NAME}-fs`]: { body: { id: "snap-fs-1", name: `${BAKE_NAME}-fs` } },
		"DELETE /api/snapshots/snap-2": () => (both.push("snap-2"), { status: 200 }),
		"DELETE /api/snapshots/snap-fs-1": () => (both.push("snap-fs-1"), { status: 200 }),
	});
	await second.provider.host.bake.forget(BAKE_NAME, { timeoutMs: 2_000 });
	assert.deepEqual(both, ["snap-2", "snap-fs-1"], "the image first, then the commit its ref may share");
});

test("Daytona's create of a booting image: ready's argv as one shell line in the sandbox's env (AGENTRUN_READY), which the baked entrypoint runs; none without it", async () => {
	const rec = recorder({ "POST /api/sandbox": { body: sandbox() } });
	const provider = new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch: rec.fetch, timeouts: TIMEOUTS });
	const ready = ["sh", "-c", "# agentrun-computer: ready\nexit 0", "sh", "0", "/opt/agentrun/computerd", "f".repeat(64), "", "", "", "0", "/run/agentrun-init.log"];
	const req = { name: REF.name, image: BAKE_NAME, labels: { [COMPUTER]: "1" }, lifetimeMs: 600_000, backstopAt: new Date(Date.now() + 700_000).toISOString(), egress: false };
	await provider.host.create({ ...req, ready }, { timeoutMs: 2_000 });
	const body = posted(rec);
	assert.equal(body.snapshot, BAKE_NAME);
	assert.deepEqual(body.env, { AGENTRUN_READY: shellLine(ready) });
	assert.equal(JSON.stringify(body).includes(KEY), false, "the key is in no field Daytona keeps");
	rec.requests.length = 0;
	await provider.host.create(req, { timeoutMs: 2_000 });
	assert.deepEqual(posted(rec).env, {}, "no ready, no AGENTRUN_READY");
});

test("Daytona's bake scope: a hash of the API, the target and the key, never the key; another of any is another scope; a dial provider has no bake hook", () => {
	const scopeOf = (options = {}) => new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch: recorder().fetch, timeouts: TIMEOUTS, ...options }).host.bake?.scope;
	const scope = scopeOf();
	assert.match(scope, /^[0-9a-f]{64}$/);
	assert.equal(scope.includes(KEY), false);
	assert.equal(scopeOf(), scope, "the same account");
	assert.notEqual(scopeOf({ apiKey: "daytona_fake_computer_key_other" }), scope, "another key");
	assert.notEqual(scopeOf({ target: "us" }), scope, "another target");
	assert.notEqual(scopeOf({ apiUrl: "https://daytona.example/api" }), scope, "another API");
	assert.equal(new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch: recorder().fetch, timeouts: TIMEOUTS, connect: "dial", dial: dialOf() }).host.bake, undefined);
});

test("the provider writes nowhere but its results, and reads no environment: its source has no console, no stdio and no process.env", () => {
	const source = readFileSync(new URL("../src/daytona.ts", import.meta.url), "utf8");
	assert.doesNotMatch(source, /console\.|process\.std(out|err)/);
	assert.doesNotMatch(source, /process\.env/);
});
