// OrgoProvider against a fake Orgo (test/fake-orgo.mjs): the REST calls through a fake fetch, and everything inside a
// computer through a fake OrgoChannel with a fake computerd behind its stdio bridge. Design (a): computerd runs in the
// Orgo VM, on Orgo's own X display, so the desktop is the same wire as every computer. No key is read from the
// environment, none leaves the Authorization header, and nothing reaches the network.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { kindOf, serves, sweep } from "../dist/index.js";
import { API, fakeOrgoApi, fakeOrgoChannel, KEY, LABELS_PATH, ORGO_AUTOCUTSELS, selectionsOf, VNC, WORKSPACE } from "./fake-orgo.mjs";
import { refusesHttp } from "./https-refusal.mjs";

/** A create's context with a request id of its own: each create here is a new request. */
let requests = 0;
const newRequest = (context = {}) => ({ requestId: `orgo-provider-${++requests}`, ...context });

const orgo = await import("../dist/orgo.js");
const { create, OrgoProvider } = orgo;
const { ORGO } = await import("../dist/descriptors/orgo.js");
const { claimProblem, orgoName } = await import("../dist/orgo-names.js");

const RUN = "run-7f3a";
const SPEC = { image: "linux", lifetimeMs: 30 * 60_000, network: "none", labels: { "agentrun.run": RUN, "agentrun.epoch": "3", team: "a" } };
const HOUR = 3_600_000;
const TIMEOUTS = { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 500, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5 };
const dir = mkdtempSync(join(tmpdir(), "computer-orgo-"));
const DAEMON_PATH = join(dir, "computerd");
const DAEMON_BYTES = Buffer.from("a stand-in for computerd, linux/amd64\n");
writeFileSync(DAEMON_PATH, DAEMON_BYTES);
test.after(() => rmSync(dir, { recursive: true, force: true }));

function setup(options = {}, { api: apiOptions = {}, channel: channelOptions = {} } = {}) {
	const api = fakeOrgoApi(apiOptions);
	const channel = fakeOrgoChannel(channelOptions);
	const provider = create({ apiKey: KEY, workspaceId: WORKSPACE, apiUrl: API, fetch: api.fetch, channel, daemonPath: DAEMON_PATH, timeouts: TIMEOUTS, ...options });
	return { api, channel, provider };
}
/** The key is in an Authorization header and nowhere else: no body, no path, no result, no error. */
const keyless = (value, what) => assert.ok(!JSON.stringify(value ?? null).includes(KEY), `${what} holds the key`);
const secretless = (value, what) => {
	keyless(value, what);
	assert.ok(!JSON.stringify(value ?? null).includes(VNC), `${what} holds the VNC password`);
};
const only = (api) => [...api.computers.values()].at(-1);

/** A computer as create leaves one, seeded into both fakes: its record, its labels file, init running. */
function seeded({ api, channel }, { labels = SPEC.labels, status = "running", deadline = new Date(Date.now() + 30 * 60_000).toISOString(), max = new Date(Date.now() + 720 * HOUR).toISOString(), name, file } = {}) {
	const record = api.add({ name: name ?? orgoName(labels, "0123456789ab", new Date(deadline)), status, ends_at: new Date(Date.now() + HOUR).toISOString() });
	const box = channel.boxOf(record.id);
	box.labels = file ?? JSON.stringify({ name: record.name, labels, deadline, maxDeadline: max, image: "linux", cpus: 1, memoryMb: 4096 });
	box.daemon = { path: "/opt/agentrun/computerd", bytes: DAEMON_BYTES };
	box.init = { deadline, user: "2510:2510", uid: 2510, gid: 2510, display: ":99", max, ownNetwork: true };
	return { record, box, ref: { id: record.id, name: record.name } };
}

test("Orgo preserves the epoch fence when a claim or the owner's labels lack the run start", () => {
	const start = Date.UTC(2026, 11, 7);
	for (const [heldStart, nextStart] of [[undefined, start], [start, undefined]]) {
		const labels = { "agentrun.run": RUN, "agentrun.epoch": "3", ...(heldStart === undefined ? {} : { "agentrun.run.start": String(heldStart) }) };
		const entry = { labels };
		assert.match(claimProblem("computer", "owner", entry, { run: RUN, epoch: 2, start: nextStart }) ?? "", /fenced:.*epoch 3/);
		assert.equal(claimProblem("computer", "owner", entry, { run: RUN, epoch: 4, start: nextStart }), undefined);
	}
	const labels = { "agentrun.run": RUN, "agentrun.epoch": "3", "agentrun.run.start": String(start) };
	assert.equal(claimProblem("computer", "owner", { labels }, { run: RUN, epoch: 2, start: start + 1 }), undefined);
});

test("Orgo: the provider takes its key and workspace as options, reads no environment, and says what is missing without the key", async () => {
	const api = fakeOrgoApi();
	assert.throws(() => create({ workspaceId: WORKSPACE, fetch: api.fetch }), /apiKey/);
	// No workspace named: it is built, and reads the key's account's one workspace when first needed (orgo-workspaces.test.mjs).
	assert.ok(create({ apiKey: KEY, fetch: api.fetch }) instanceof OrgoProvider);
	assert.throws(() => create({ apiKey: KEY, workspaceId: "../other", fetch: api.fetch }), (error) => /workspaceId/.test(error.message) && !error.message.includes(KEY));
	for (const apiUrl of ["http://orgo.example/api", "http://127.0.0.1:8080/api"]) {
		assert.throws(() => create({ apiKey: KEY, workspaceId: WORKSPACE, fetch: api.fetch, apiUrl }), refusesHttp("the Orgo API URL", apiUrl, KEY));
	}
	assert.deepEqual(api.requests, []);
	assert.throws(() => create({ apiKey: KEY, workspaceId: WORKSPACE, fetch: api.fetch, user: "0:0" }), /root/);
	const built = create({ apiKey: KEY, workspaceId: WORKSPACE, fetch: api.fetch });
	assert.ok(built instanceof OrgoProvider);
	assert.equal(built.id, "orgo");
	assert.deepEqual(ORGO.mounts, []);
	assert.deepEqual(
		ORGO.capabilities,
		[{ kind: "desktop", groups: ["exec", "files", "processes", "screen", "input.pointer", "input.keys", "apps"], isolation: "vm", image: "linux", options: {}, persistence: { keepsState: true, resume: true } }],
		"what a built provider declares, known without building one: the Linux desktop alone, by its image, keeping an agent's own computer; Windows and macOS are parked",
	);
	assert.equal(orgo.ENV, undefined, "the library names no environment variable");
	assert.equal(orgo.fromEnv, undefined, "every setting is an option");
	assert.deepEqual(api.requests, [], "building a provider calls nothing");
});

test("Orgo create with no daemon at daemonPath is no_daemon, naming the file and how this checkout builds it, before Orgo is called", async () => {
	const daemonPath = join(dir, "computerd-never-built");
	const { api, channel, provider } = setup({ daemonPath });
	const made = await provider.create(SPEC, newRequest());
	assert.equal(made.ok, false);
	assert.deepEqual([made.error.code, made.error.message], ["no_daemon", `no daemon binary at ${daemonPath}: run \`pnpm --filter @parcha/agentrun-computer run build:daemon\``]);
	assert.deepEqual([api.requests, channel.calls], [[], []], "nothing asked of Orgo");
});

test("Orgo testConnection: one read of the workspace, which makes nothing; ok with the count; a refused key is unauthorized, in words without it", async () => {
	const fakes = setup();
	seeded(fakes);
	fakes.api.add({ name: "someone-elses-desktop" });
	const tested = await fakes.provider.testConnection();
	assert.equal(tested.ok, true, JSON.stringify(tested));
	assert.match(tested.value.detail, /Orgo answered: 1 computer of this provider/);
	assert.deepEqual(fakes.api.routes(), [`GET /workspaces/${WORKSPACE}`], "one account-level read, and no create");
	assert.deepEqual(fakes.channel.calls, [], "nothing runs in a computer");
	const refused = await create({ apiKey: "not-a-secret", workspaceId: WORKSPACE, apiUrl: API, fetch: fakes.api.fetch }).testConnection();
	assert.equal(refused.ok, false);
	assert.equal(refused.error.code, "unauthorized");
	assert.ok(!refused.error.message.includes("not-a-secret"));
});

test("Orgo: a Linux desktop with computerd as a child of Orgo's own agent, network none, Orgo's lifetime, delete, no mount; it serves the desktop kind", () => {
	const { provider } = setup();
	assert.deepEqual(provider.capabilities(), {
		kind: "desktop",
		lifetime: "janitor",
		network: ["none"],
		networkReadBack: false,
		isolation: "vm",
		os: "linux",
		daemon: "child",
		groups: ["exec", "files", "processes", "screen", "input.pointer", "input.keys", "apps"],
		maxLifetimeMs: 720 * HOUR,
		release: ["delete"],
		mount: [],
		vendorAgentPorts: [5999, 6080, 8080],
		persistence: { keepsState: true, resume: true },
	});
	assert.equal(serves(provider.capabilities(), "desktop"), true);
	assert.equal(kindOf(provider.capabilities()), "desktop");
	assert.equal(typeof provider.extend, "function");
});

test("Orgo check(): network none, Orgo's sizes, at most 720 h, a template or the base image; no user, workdir, pids or mount; labels outside the provider's namespace", () => {
	const { provider, api } = setup();
	assert.deepEqual(provider.check(SPEC), []);
	assert.deepEqual(provider.check({ ...SPEC, image: "default/my-desktop@1.0.0", cpus: 2, memoryMb: 8192 }), []);
	for (const [change, field, words] of [
		[{ network: "open" }, "network", /none/],
		[{ network: { allow: ["example.com"] } }, "network", /none/],
		[{ memoryMb: 3000 }, "memoryMb", /4096, 8192, 16384 or 32768/],
		[{ cpus: 3 }, "cpus", /0\.5, 1, 2, 4 or 6/],
		[{ lifetimeMs: 721 * HOUR }, "lifetimeMs", /at most/],
		[{ image: "ubuntu:22.04" }, "image", /template/],
		[{ user: "1000:1000" }, "user", /2510:2510/],
		[{ workdir: "/srv" }, "workdir", /\/work/],
		[{ pids: 100 }, "pids", /pids/],
		[{ mount: { kind: "bind", path: "/" } }, "mount", /no mount kind/],
		[{ labels: { "agentrun.computer.name": "x" } }, "labels", /namespace/],
	]) {
		const refusals = provider.check({ ...SPEC, ...change });
		assert.ok(refusals.some((r) => r.field === field && words.test(r.message)), `${JSON.stringify(change)}: ${JSON.stringify(refusals)}`);
	}
	assert.deepEqual(api.requests, [], "check calls nothing");
});

test("Orgo names: computer-<12 hex>, then the run's hash and the epoch when the labels carry them; nothing else of a label", () => {
	assert.equal(orgoName({}, "0123456789ab"), "computer-0123456789ab");
	const name = orgoName(SPEC.labels, "0123456789ab");
	assert.match(name, /^computer-0123456789ab-r[a-z2-7]{16}-e3$/);
	assert.equal(name, orgoName({ ...SPEC.labels, team: "b" }, "0123456789ab"), "only the run and the epoch are in a name");
	assert.notEqual(name, orgoName({ ...SPEC.labels, "agentrun.run": "run-other" }, "0123456789ab"));
	assert.ok(!name.includes(RUN), "the run is hashed, never written as given");
	assert.ok(orgoName({ "agentrun.run": "x".repeat(4000), "agentrun.epoch": String(Number.MAX_SAFE_INTEGER) }, "0123456789ab", new Date(8.64e15)).length <= 80, "a name Orgo can hold");
	// The janitor's deadline, in whole seconds (rounded up, so never before init's own) in base 36: list() reads it.
	const at = new Date("2026-11-08T22:33:04.733Z");
	assert.equal(orgoName(SPEC.labels, "0123456789ab", at), `${name}-d${Math.ceil(at.getTime() / 1000).toString(36)}`);
	assert.equal(orgoName({}, "0123456789ab", at), `computer-0123456789ab-d${Math.ceil(at.getTime() / 1000).toString(36)}`);
});

test("Orgo create: the computer in the workspace, computerd uploaded and installed, Orgo's X socket checked, the labels file, init on :99 as 2510:2510, then the bridge, hello, the daemon and the probe", async () => {
	const { provider, api, channel } = setup();
	const created = await provider.create(SPEC, newRequest());
	assert.equal(created.ok, true, JSON.stringify(created));
	const record = only(api);
	assert.deepEqual(created.value.id, record.id);
	assert.equal(created.value.name, record.name);
	assert.match(record.name, /^computer-[0-9a-f]{12}-r[a-z2-7]{16}-e3-d[0-9a-z]+$/);
	assert.deepEqual(record.asked, { workspace_id: WORKSPACE, name: record.name, os: "linux", ram: 4, cpu: 1, ends_in_hours: 1 });
	assert.deepEqual(created.value.resources, { cpus: 1, memoryMb: 4096 }, "the size Orgo's answer says it ran: its computer's time is priced by it");
	const ops = channel.calls.map(({ op, kind }) => (kind ? `${op} ${kind}` : op));
	assert.deepEqual(ops.slice(0, 9), ["upload", "run install", "run orgo-x11", "run orgo-labels", "run orgo-ports", "run orgo-lockdown", "run orgo-primary-sync", "start init", "stdio stdio"]);
	// Every path socket of Orgo's desktop is made root's alone before any tool runs, but the display's own: the tools reach
	// the X server through it, and nothing else (live run 4 found root's D-Bus buses connectable by the tool user).
	assert.deepEqual(channel.calls.find((call) => call.kind === "orgo-lockdown").argv.slice(4), ["/tmp/.X11-unix/X99"]);
	assert.ok(created.value.notes.some((note) => /made root's alone: \/run\/dbus\/system_bus_socket, \/tmp\/dbus-3fd5ustF2v/.test(note)), JSON.stringify(created.value.notes));
	// Init and its programs in a network of their own, loopback alone; the probe tries every port root listens on in
	// Orgo's own network (its agent's, read at create) and the declared ones, on both loopbacks: all refused.
	assert.match(channel.calls.find((call) => call.op === "start").argv.join(" "), /--own-network/);
	const probed = channel.boxes.get(record.id).probes.at(-1);
	for (const port of [8231, 5900, 5999, 6080, 8080]) for (const host of ["127.0.0.1", "[::1]"]) assert.ok(probed.includes(`${host}:${port}`), `the probe tries ${host}:${port}: ${probed.join(", ")}`);
	assert.ok(created.value.notes.some((note) => /Orgo's own network listens on 5900, 8231/.test(note)), JSON.stringify(created.value.notes));
	const upload = channel.calls[0];
	assert.match(upload.path, /^\/tmp\/agentrun-computerd-[0-9a-f]{16}$/);
	assert.deepEqual(gunzipSync(upload.bytes), DAEMON_BYTES, "the daemon's gzip, which install unpacks");
	const x11 = channel.calls.find((call) => call.kind === "orgo-x11");
	assert.equal(x11.argv.at(-1), "/tmp/.X11-unix/X99", "the path socket, which init's own network namespace still reaches");
	const init = channel.boxes.get(record.id).init;
	assert.equal(init.display, ":99", "Orgo's own X server");
	assert.equal(init.user, "2510:2510");
	assert.ok(Date.parse(init.max) > Date.now() + 719 * HOUR, "the most an extend may move it to: the cap");
	assert.equal(channel.calls.find((call) => call.op === "start").how, "bash");
	assert.match(channel.calls.find((call) => call.op === "start").argv.join(" "), / --own-network /, "init in a network of its own, cut off from Orgo's agent beside it");
	const file = JSON.parse(channel.boxes.get(record.id).labels);
	assert.equal(channel.calls.find((call) => call.kind === "orgo-labels").argv.at(-2), LABELS_PATH);
	assert.deepEqual(file.labels, SPEC.labels);
	assert.equal(file.name, record.name);
	assert.equal(file.deadline, init.deadline);
	assert.equal(record.name.slice(record.name.lastIndexOf("-d") + 2), Math.ceil(Date.parse(init.deadline) / 1000).toString(36), "the name's deadline is init's, in whole seconds rounded up");
	assert.equal(file.maxDeadline, init.max);
	assert.deepEqual(api.routes(), [`GET /workspaces/${WORKSPACE}`, "POST /computers", `GET /workspaces/${WORKSPACE}`, `GET /workspaces/${WORKSPACE}`], "Orgo's REST is the lookup of the request's computer, the create, and the workspace read again after Orgo's answer and once the computer is up; the rest is the channel");
	for (const request of api.requests) keyless({ ...request, headers: { ...request.headers, authorization: undefined } }, `${request.method} ${request.path}`);
	secretless(created, "create's result");
});

test("Orgo create: the computer's size is the one Orgo's answer says it ran (ram in GB, cpu in vCPUs), over the size asked; the size asked where the answer leaves one out", async () => {
	// Orgo ran it at another size than the one asked: its answer is the size billed.
	const other = setup({}, { api: { gives: () => ({ ram: 8, cpu: 2 }) } });
	const bigger = await other.provider.create(SPEC, newRequest());
	assert.equal(bigger.ok, true, JSON.stringify(bigger));
	assert.deepEqual(only(other.api).asked.ram, 4);
	assert.deepEqual(bigger.value.resources, { cpus: 2, memoryMb: 8192 });
	// An answer with no size: the size asked, which Orgo runs or refuses (400), never another.
	const silent = setup({}, { api: { gives: () => ({ ram: undefined, cpu: undefined }) } });
	const asked = await silent.provider.create({ ...SPEC, cpus: 2, memoryMb: 16_384 }, newRequest());
	assert.equal(asked.ok, true, JSON.stringify(asked));
	assert.deepEqual(asked.value.resources, { cpus: 2, memoryMb: 16_384 });
	// A retry of the same request finds its computer by name and answers the size the listing says it runs.
	const api = fakeOrgoApi({ gives: () => ({ ram: 16, cpu: 4 }) });
	const channel = fakeOrgoChannel();
	const options = { apiKey: KEY, workspaceId: WORKSPACE, apiUrl: API, fetch: api.fetch, channel, daemonPath: DAEMON_PATH, timeouts: TIMEOUTS };
	const request = newRequest();
	const first = await create(options).create(SPEC, request);
	assert.equal(first.ok, true, JSON.stringify(first));
	const again = await create(options).create(SPEC, request);
	assert.equal(again.ok, true, JSON.stringify(again));
	assert.equal(again.value.id, first.value.id);
	assert.deepEqual(again.value.resources, { cpus: 4, memoryMb: 16_384 });
	// A retry whose read of the computer fails answers that failure, never the size it asked for in the read's place.
	const refusing = async (url, init) => {
		const { pathname } = new URL(String(url));
		if ((init?.method ?? "GET") === "GET" && pathname.endsWith(`/computers/${first.value.id}`)) return new Response(JSON.stringify({ error: "forbidden" }), { status: 403, headers: { "content-type": "application/json" } });
		return api.fetch(url, init);
	};
	const unread = await create({ ...options, fetch: refusing }).create(SPEC, request);
	assert.equal(unread.ok, false, JSON.stringify(unread));
});

test("Orgo create: a computer Orgo answers creating is waited for until it runs; the start goes through a named session when asked", async () => {
	const { provider, api, channel } = setup({ start: "session" }, { api: { create: "creating", creatingReads: 2 } });
	const created = await provider.create(SPEC, newRequest());
	assert.equal(created.ok, true, JSON.stringify(created));
	assert.ok(api.routes().filter((route) => route.startsWith("GET /computers/")).length >= 2);
	assert.equal(channel.calls.find((call) => call.op === "start").how, "session");
});

test("Orgo create: each refusal deletes the computer and says why, never with the key: an install that fails, a sha256 that differs, no X path socket, a daemon that drifts, a gate that fails (a probe that reaches out is its tripwire's: orgo-network-gate.test.mjs)", async () => {
	for (const [channelOptions, words] of [
		[{ install: 5 }, /installing the daemon/],
		[{ sha: "lie" }, /sha256/],
		[{ x11: false }, /\/tmp\/\.X11-unix\/X99.*abstract/],
		[{ box: { display: false } }, /screen/],
		[{ box: { status: { NoNewPrivs: "0" } } }, /no_new_privs/],
		[{ box: { status: { Seccomp: "0" } } }, /daemon seccomp: declared 2/],
		[{ box: { interfaces: ["lo", "eth0"] } }, /daemon network: declared its own \(lo alone\), read back lo, eth0/],
		[{ box: { raised: ["tunl0"] } }, /brought up tunl0/],
		[{ box: { routes: null } }, /network: declared none, and the routes could not be read/],
	]) {
		const { provider, api } = setup({}, { channel: channelOptions });
		const created = await provider.create(SPEC, newRequest());
		assert.equal(created.ok, false, JSON.stringify(channelOptions));
		assert.match(created.error.message, words);
		secretless(created, "the refusal");
		const record = only(api);
		assert.equal(record.deleted, true, `${JSON.stringify(channelOptions)}: the computer is deleted`);
		assert.ok(api.routes().includes(`DELETE /computers/${record.id}`));
	}
	const refused = setup({}, { api: { create: "unauthorized" } });
	const unauthorized = await refused.provider.create(SPEC, newRequest());
	assert.equal(unauthorized.ok, false);
	assert.equal(unauthorized.error.code, "denied");
	keyless(unauthorized, "an unauthorized create");
});

test("Orgo create: init not yet listening is tried again within helloMs; one that never listens is refused and deleted", async () => {
	const patient = setup({ timeouts: { ...TIMEOUTS, helloMs: 5_000 } }, { channel: { notListening: 2 } });
	assert.equal((await patient.provider.create(SPEC, newRequest())).ok, true);
	assert.equal(patient.channel.calls.filter((call) => call.op === "stdio").length, 3, "two bridges found no daemon, the third did");
	const wordy = setup({ timeouts: { ...TIMEOUTS, helloMs: 5_000 } }, { channel: { notListening: 2, says: 1 } });
	assert.equal((await wordy.provider.create(SPEC, newRequest())).ok, true, "a line of its own before each end is no reason to stop trying");
	const flooding = setup({ timeouts: { ...TIMEOUTS, helloMs: 5_000 } }, { channel: { notListening: 9, says: 600 } });
	const given = await flooding.provider.create(SPEC, newRequest());
	assert.equal(given.ok, false);
	assert.equal(flooding.channel.calls.filter((call) => call.op === "stdio").length, 2, "1,200 lines over two bridges: no third");
	const never = setup({}, { channel: { startFails: "the terminal closed with 4503" } });
	const refused = await never.provider.create(SPEC, newRequest());
	assert.equal(refused.ok, false);
	assert.match(refused.error.message, /4503/);
	assert.equal(only(never.api).deleted, true);
});

test("Orgo create: a daemon that does not answer is refused with what the computer holds: whether init runs, its socket, its log", async () => {
	for (const [channelOptions, words] of [
		[{ bridge: "timeout" }, /init running; socket present; log computerd: init: listening/],
		[{ initDies: true }, /init not running; socket absent; log computerd: init: terminated by signal 15/],
	]) {
		const { provider, api, channel } = setup({}, { channel: channelOptions });
		const created = await provider.create(SPEC, newRequest());
		assert.equal(created.ok, false);
		assert.match(created.error.message, /the daemon did not answer/);
		assert.match(created.error.message, words);
		assert.ok(channel.calls.some((call) => call.kind === "orgo-status"), "the status read through the channel");
		assert.equal(only(api).deleted, true);
		secretless(created, "the refusal");
	}
});

test("Orgo list: this workspace's computers by name, the run and epoch filtered by the name with nothing run inside; any other label read from the labels file", async () => {
	const fakes = setup();
	const mine = seeded(fakes);
	seeded(fakes, { labels: { "agentrun.run": RUN, "agentrun.epoch": "2" } });
	seeded(fakes, { labels: { "agentrun.run": "run-other", "agentrun.epoch": "3" } });
	fakes.api.add({ name: "someone-elses-desktop" });
	const byRun = await fakes.provider.list({ "agentrun.run": RUN, "agentrun.epoch": "3" });
	assert.equal(byRun.ok, true, JSON.stringify(byRun));
	assert.deepEqual(byRun.value.map((info) => info.ref.id), [mine.ref.id]);
	assert.deepEqual(byRun.value[0].labels, { "agentrun.run": RUN, "agentrun.epoch": "3" });
	assert.equal(byRun.value[0].network, "none");
	// Listed with no run to match, a computer gives its run's hash (the name keeps no more), so a caller can still tell
	// whose run it is: the janitor's list.
	const { runHash } = await import("../dist/labels.js");
	const unmatched = await fakes.provider.list({});
	assert.deepEqual(unmatched.value.find((info) => info.ref.id === mine.ref.id).labels, { "agentrun.run.hash": runHash(RUN), "agentrun.epoch": "3" });
	assert.equal(byRun.value[0].state, "running");
	const deadline = Date.parse(JSON.parse(mine.box.labels).deadline);
	assert.equal(byRun.value[0].deadline.getTime(), Math.ceil(deadline / 1000) * 1000, "the deadline read from the name: the janitor's");
	assert.deepEqual(fakes.channel.calls, [], "the name is the fast path: nothing runs in a computer");
	const runOnly = await fakes.provider.list({ "agentrun.run": RUN });
	assert.equal(runOnly.value.length, 2);
	const byTeam = await fakes.provider.list({ team: "a" });
	assert.deepEqual(byTeam.value.map((info) => info.ref.id), [mine.ref.id], "the one computer whose labels file says team a");
	assert.equal(fakes.channel.calls.length, 3, "each running computer's labels file read once");
	assert.ok(fakes.channel.calls.every((call) => call.kind === "orgo-labels-read"));
	assert.deepEqual(byTeam.value.find((info) => info.ref.id === mine.ref.id).labels, SPEC.labels);
	const all = await fakes.provider.list({});
	assert.equal(all.value.length, 3, "never a computer whose name is not this provider's");
	// A Windows or macOS desktop of the same run, in the same workspace, is the desktop provider's: Orgo's listing names
	// its os, so this provider never lists it, and its janitor never sweeps it.
	for (const os of ["windows", "macos"]) fakes.api.add({ name: orgoName({ "agentrun.run": RUN, "agentrun.epoch": "3" }, os === "windows" ? "00000000000c" : "00000000000d", new Date(Date.now() + HOUR)), os });
	assert.deepEqual((await fakes.provider.list({ "agentrun.run": RUN, "agentrun.epoch": "3" })).value.map((info) => info.ref.id), [mine.ref.id]);
	assert.equal((await fakes.provider.list({})).value.length, 3);
});

test("Orgo list: a computer that is not running is listed stopped, and never woken to read its labels file", async () => {
	const fakes = setup();
	seeded(fakes, { status: "frozen" });
	const listed = await fakes.provider.list({ "agentrun.run": RUN });
	assert.equal(listed.value[0].state, "stopped");
	const byTeam = await fakes.provider.list({ team: "a" });
	assert.deepEqual(byTeam.value, [], "its labels file cannot be read without waking it, so it proves no other label");
	assert.deepEqual(fakes.channel.calls, []);
});

test("Orgo list: a Windows or macOS desktop in the workspace is the other provider's, so neither list nor the janitor's sweep touches it, past its deadline too", async () => {
	const fakes = setup();
	const past = new Date(Date.now() - HOUR);
	const others = ["windows", "macos"].map((os, i) => fakes.api.add({ name: orgoName(SPEC.labels, `00000000000${i + 1}`, past), os, workspace_id: WORKSPACE }));
	const mine = fakes.api.add({ name: orgoName(SPEC.labels, "00000000000c", past), os: "linux", workspace_id: WORKSPACE });
	assert.deepEqual((await fakes.provider.list({})).value.map(({ ref }) => ref.id), [mine.id]);
	const swept = await sweep(fakes.provider, { now: new Date() });
	assert.deepEqual(swept, { ok: true, value: { deleted: [mine.name], kept: 0 } });
	for (const other of others) assert.notEqual(fakes.api.computers.get(other.id).deleted, true, other.os);
});

test("Orgo list: the deadline is the name's alone; a computer whose name has none is listed with none, whatever Orgo's end, and the janitor ends it", async () => {
	const fakes = setup();
	const bare = fakes.api.add({ name: orgoName(SPEC.labels, "00000000000e"), ends_at: new Date(Date.now() + 2 * HOUR).toISOString() });
	const listed = (await fakes.provider.list({})).value;
	assert.deepEqual(listed.map(({ ref, deadline }) => [ref.id, deadline]), [[bare.id, undefined]], "Orgo's end is not a deadline");
	assert.deepEqual(await sweep(fakes.provider, { now: new Date() }), { ok: true, value: { deleted: [bare.name], kept: 0 } });
});

test("Orgo attach: the labels file is the truth; the spec read back from inside; a name that disagrees with the file is drift", async () => {
	const fakes = setup();
	const { ref } = seeded(fakes);
	const attached = await fakes.provider.attach({ id: ref.id });
	assert.equal(attached.ok, true, JSON.stringify(attached));
	assert.equal(attached.value.name, ref.name);
	assert.equal(attached.value.spec.user, "2510:2510");
	assert.equal(attached.value.spec.network, "none");
	assert.equal(attached.value.spec.kind, "desktop");
	assert.equal(attached.value.spec.image, "linux");
	secretless(attached, "attach");
	const byLabels = await fakes.provider.attach({ labels: { "agentrun.run": RUN, "agentrun.epoch": "3" } });
	assert.equal(byLabels.ok, true);

	const drifted = setup();
	const other = seeded(drifted, { file: JSON.stringify({ name: "x", labels: { "agentrun.run": RUN, "agentrun.epoch": "4" }, deadline: new Date().toISOString(), maxDeadline: new Date(Date.now() + HOUR).toISOString(), image: "linux" }) });
	const refused = await drifted.provider.attach({ id: other.ref.id });
	assert.equal(refused.ok, false);
	assert.match(refused.error.message, /epoch/);
	const foreign = drifted.api.add({ name: "someone-elses-desktop" });
	assert.equal((await drifted.provider.attach({ id: foreign.id })).error.code, "not_found");
});

test("Orgo connect: the bridge after hello; a daemon of another version is refused; a computer not this provider's is not_found", async () => {
	const fakes = setup();
	const { ref } = seeded(fakes);
	const connected = await fakes.provider.connect(ref);
	assert.equal(connected.ok, true, JSON.stringify(connected));
	assert.equal(connected.value.hello.kind, "desktop");
	const ran = await connected.value.client.call("exec.run", { argv: ["true"], timeoutMs: 1000 });
	assert.equal(ran.ok, true);
	await connected.value.close();
	const drifted = setup({}, { channel: { box: { hello: { version: "0.0.0-other" } } } });
	const other = seeded(drifted);
	assert.equal((await drifted.provider.connect(other.ref)).error.code, "refused");
	assert.equal((await fakes.provider.connect({ id: ref.id, name: "computer-ffffffffffff" })).error.code, "not_found");
});

test("Orgo network: none, read back by the probe from inside; open or an allowlist is refused in words", async () => {
	const fakes = setup();
	const { ref } = seeded(fakes);
	assert.deepEqual(await fakes.provider.network(ref), { ok: true, value: "none" });
	assert.equal((await fakes.provider.network(ref, "open")).error.code, "refused");
	const reaching = setup({}, { channel: { box: { reached: ["8.8.8.8:443"] } } });
	const one = seeded(reaching);
	const read = await reaching.provider.network(one.ref);
	assert.ok(typeof read.value === "object" && /8\.8\.8\.8/.test(read.value.other), JSON.stringify(read));
});

test("Orgo release delete: DELETE, then waits until Orgo no longer has it; a computer gone already is done; a waking one is tried again; one not this provider's is left", async () => {
	const fakes = setup({}, { api: { waking: 1, lingers: 2 } });
	const { ref, record } = seeded(fakes);
	assert.deepEqual(await fakes.provider.release(ref, "delete"), { ok: true, value: undefined });
	assert.equal(record.deleted, true);
	assert.equal(fakes.api.routes().filter((route) => route === `DELETE /computers/${ref.id}`).length, 2, "a 409 computer_waking is tried again");
	assert.deepEqual(await fakes.provider.release(ref, "delete"), { ok: true, value: undefined }, "idempotent");
	assert.equal((await fakes.provider.release(ref, "stop")).error.code, "unsupported");
	const foreign = fakes.api.add({ name: "someone-elses-desktop" });
	assert.equal((await fakes.provider.release({ id: foreign.id, name: "someone-elses-desktop" }, "delete")).error.code, "invalid");
	assert.equal((await fakes.provider.release({ id: foreign.id, name: ref.name }, "delete")).error.code, "not_found");
	assert.equal(foreign.deleted, false);
});

// Live (12-05, a bench's five computers deleted at once, three rounds): Orgo answered 500 "Failed to delete computer"
// to 8 of the 14 DELETEs, and each of those 8 was still running afterwards, holding the workspace's memory until the
// next create was refused 403 for it; one DELETE each then answered 200.
test("Orgo release delete: a DELETE Orgo answers 5xx is tried again, and the computer is deleted; one that keeps failing fails as vendor after the tries", async () => {
	let failing = 2;
	const flaky = setup({}, { api: { deleteRefused: () => (failing-- > 0 ? { status: 500, error: "Failed to delete computer" } : undefined) } });
	const { ref, record } = seeded(flaky);
	assert.deepEqual(await flaky.provider.release(ref, "delete"), { ok: true, value: undefined });
	assert.equal(record.deleted, true);
	assert.equal(flaky.api.routes().filter((route) => route === `DELETE /computers/${ref.id}`).length, 3, "two 500s, then the DELETE that deleted it");
	const broken = setup({}, { api: { deleteRefused: () => ({ status: 503, error: "Service Unavailable" }) } });
	const stuck = seeded(broken);
	const released = await broken.provider.release(stuck.ref, "delete");
	assert.equal(released.ok, false);
	assert.equal(released.error.code, "vendor", released.error.message);
	assert.equal(broken.api.routes().filter((route) => route === `DELETE /computers/${stuck.ref.id}`).length, 5, "tried a bounded number of times");
	assert.equal(stuck.record.deleted, false);
	// A refusal is never sent again.
	const refusing = setup({}, { api: { deleteRefused: () => ({ status: 403, error: "Forbidden" }) } });
	const kept = seeded(refusing);
	assert.equal((await refusing.provider.release(kept.ref, "delete")).error.code, "denied");
	assert.equal(refusing.api.routes().filter((route) => route === `DELETE /computers/${kept.ref.id}`).length, 1);
});

test("Orgo is janitor-ended: the janitor's sweep deletes a computer past the deadline its name carries, with nothing run inside, and keeps one before it", async () => {
	const fakes = setup();
	const past = seeded(fakes, { deadline: new Date(Date.now() - 60_000).toISOString() });
	const live = seeded(fakes, { labels: { "agentrun.run": RUN, "agentrun.epoch": "4" } });
	const swept = await sweep(fakes.provider, { labels: { "agentrun.run": RUN }, now: new Date() });
	assert.equal(swept.ok, true, JSON.stringify(swept));
	assert.deepEqual(swept.value.deleted, [past.ref.name]);
	assert.equal(past.record.deleted, true);
	assert.equal(live.record.deleted, false);
	assert.deepEqual(fakes.channel.calls, [], "the janitor runs nothing in a computer");
});

test("Orgo extend: Orgo's end moved in whole hours with an Idempotency-Key, then init's deadline, then the labels file; never past the cap", async () => {
	const fakes = setup();
	const { ref, record, box } = seeded(fakes, { max: new Date(Date.now() + 3 * HOUR).toISOString() });
	const extended = await fakes.provider.extend(ref, 2 * HOUR);
	assert.equal(extended.ok, true, JSON.stringify(extended));
	const call = fakes.api.requests.find((request) => request.path === `/computers/${ref.id}/extend`);
	assert.ok(call.headers["idempotency-key"], "an Idempotency-Key, so a retry never adds time twice");
	assert.ok(Number.isInteger(call.body.hours) && call.body.hours >= 1);
	assert.ok(Date.parse(record.ends_at) >= Date.now() + 2 * HOUR - 1000, "Orgo ends it no earlier than asked");
	assert.equal(box.extended.length, 1, "init's deadline moved");
	assert.equal(JSON.parse(box.labels).deadline, extended.value.deadline.toISOString(), "and the labels file");
	// The janitor's deadline, in the name, follows: Orgo renames the computer (PATCH), the rest of its name as it was.
	const renamed = fakes.api.requests.find((request) => request.method === "PATCH" && request.path === `/computers/${ref.id}`);
	assert.ok(renamed, "a PATCH renames the computer");
	assert.equal(record.name, `${ref.name.slice(0, ref.name.lastIndexOf("-d"))}-d${Math.ceil(extended.value.deadline.getTime() / 1000).toString(36)}`);
	assert.equal(JSON.parse(box.labels).name, record.name, "the labels file names it as Orgo does");
	const listed = await fakes.provider.list({ "agentrun.run": RUN });
	assert.equal(listed.value[0].deadline.getTime(), Math.ceil(extended.value.deadline.getTime() / 1000) * 1000, "list() reads the extended deadline");
	// A ref made before the rename still reaches it: a computer is its id and the stable part of its name.
	const connected = await fakes.provider.connect(ref);
	assert.equal(connected.ok, true, JSON.stringify(connected));
	await connected.value.close();
	assert.equal((await fakes.provider.attach({ id: ref.id })).ok, true);
	const past = await fakes.provider.extend(ref, 4 * HOUR);
	assert.equal(past.ok, false);
	assert.equal(past.error.code, "limit");
	assert.equal(box.extended.length, 1, "nothing moved");
	// An extend never moves the deadline earlier: one that would is refused in words, the deadline as it was (live run 4).
	const extends_ = fakes.api.requests.filter((request) => request.path === `/computers/${ref.id}/extend`).length;
	const earlier = await fakes.provider.extend(ref, 60_000);
	assert.equal(earlier.ok, false, JSON.stringify(earlier));
	assert.equal(earlier.error.code, "refused");
	assert.match(earlier.error.message, /earlier/);
	assert.equal(box.extended.length, 1, "init's deadline did not move");
	assert.equal(JSON.parse(box.labels).deadline, extended.value.deadline.toISOString(), "nor the labels file");
	assert.equal(fakes.api.requests.filter((request) => request.path === `/computers/${ref.id}/extend`).length, extends_, "nor Orgo's end");
});

/** The janitor's deadline a name carries (its -d part, base-36 seconds), in ms. */
const nameDeadline = (name) => Number.parseInt(name.slice(name.lastIndexOf("-d") + 2), 36) * 1000;

test("Orgo extend: two at once are taken in turn, and the name's deadline never moves back: a shorter extend whose rename would land after a longer one's leaves the longer's", async () => {
	let longDone;
	const longer = new Promise((resolve) => (longDone = resolve));
	// The shorter call's rename waits until the longer call has finished: without turns, it lands last and moves the
	// name's deadline back, and the janitor, which trusts the name, deletes the desktop early.
	const fakes = setup({}, { api: { hold: ({ method, body }) => (method === "PATCH" && nameDeadline(body.name) < Date.now() + 1.5 * HOUR ? longer : undefined) } });
	const { ref, record, box } = seeded(fakes, { max: new Date(Date.now() + 3 * HOUR).toISOString() });
	const long = fakes.provider.extend(ref, 2 * HOUR).then((result) => (longDone(), result));
	const short = fakes.provider.extend(ref, HOUR);
	const [a, b] = await Promise.all([long, short]);
	assert.equal(a.ok, true, JSON.stringify(a));
	assert.equal(b.ok, false, JSON.stringify(b));
	assert.equal(b.error.code, "refused", "the shorter, taken after the longer, would move the deadline earlier");
	assert.equal(nameDeadline(record.name), Math.ceil(a.value.deadline.getTime() / 1000) * 1000, "the name keeps the longer deadline");
	assert.equal(box.init.deadline, a.value.deadline.toISOString(), "and init");
	assert.equal(JSON.parse(box.labels).deadline, a.value.deadline.toISOString(), "and the labels file");
});

test("Orgo extend: the name's deadline is the one init took, not the one asked, when the daemon answers another time", async () => {
	// The daemon takes 90 s more than asked (as an init that rounds its deadline up would).
	const fakes = setup({}, { channel: { box: { extendAt: (at) => new Date(Date.parse(at) + 90_000).toISOString() } } });
	const { ref, record, box } = seeded(fakes, { max: new Date(Date.now() + 3 * HOUR).toISOString() });
	const asked = Date.now() + 2 * HOUR;
	const extended = await fakes.provider.extend(ref, 2 * HOUR);
	assert.equal(extended.ok, true, JSON.stringify(extended));
	const took = extended.value.deadline.getTime();
	assert.ok(took >= asked + 89_000, "the result is the deadline init took");
	assert.equal(box.init.deadline, extended.value.deadline.toISOString());
	assert.equal(nameDeadline(record.name), Math.ceil(took / 1000) * 1000, "the name's deadline is init's, so the janitor ends it when init does");
	assert.equal(JSON.parse(box.labels).deadline, extended.value.deadline.toISOString(), "and the labels file's");
	assert.equal(JSON.parse(box.labels).name, record.name);
});

test("Orgo lockdown: the script fails when a socket's chown fails, though a later socket locks; and when the scan fails", () => {
	const stubs = mkdtempSync(join(dir, "lockdown-"));
	const sorts = spawnSync("sh", ["-c", "command -v sort"], { encoding: "utf8" }).stdout.trim();
	const stub = (name, body) => writeFileSync(join(stubs, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	stub("chown", '[ "$2" = /run/a.sock ] && exit 1; exit 0');
	stub("chmod", "exit 0");
	const run = (findBody) => {
		stub("find", findBody);
		return spawnSync("sh", ["-c", orgo.LOCKDOWN_SCRIPT, "sh", "/tmp/.X11-unix/X99"], { encoding: "utf8", env: { PATH: `${stubs}:${sorts.slice(0, sorts.lastIndexOf("/"))}:/usr/bin:/bin` } });
	};
	// The first socket's chown fails, the second's goes through: the script must not answer 0.
	const chown = run("printf '%s\\n' /run/a.sock /run/b.sock; exit 0");
	assert.notEqual(chown.status, 0, `the script answered 0 with a socket left open: ${chown.stdout}`);
	assert.match(chown.stdout, /^locked \/run\/b\.sock$/m, "the socket it could lock is locked");
	assert.doesNotMatch(chown.stdout, /^locked \/run\/a\.sock$/m);
	// The scan itself fails partway: the script must not answer 0 on what it found before.
	const scan = run("printf '%s\\n' /run/b.sock; exit 1");
	assert.notEqual(scan.status, 0, `the script answered 0 after its scan failed: ${scan.stdout}`);
	// Every socket locked: 0, each named.
	const fine = run("printf '%s\\n' /run/b.sock /run/c.sock /tmp/.X11-unix/X99; exit 0");
	assert.equal(fine.status, 0, fine.stdout + fine.stderr);
	assert.deepEqual(fine.stdout.trim().split("\n"), ["locked /run/b.sock", "locked /run/c.sock"]);
});

test("Orgo create: a lockdown that leaves a socket open refuses the create in words, and the computer is deleted", async () => {
	const fakes = setup({}, { channel: { lockdown: { exitCode: 1, output: "failed /run/dbus/system_bus_socket\nlocked /tmp/dbus-3fd5ustF2v\n" } } });
	const made = await fakes.provider.create(SPEC, newRequest());
	assert.equal(made.ok, false, JSON.stringify(made));
	assert.equal(made.error.code, "refused");
	assert.match(made.error.message, /making Orgo's desktop sockets root's alone .* failed \(exit 1\)/);
	assert.match(made.error.message, /\/run\/dbus\/system_bus_socket/);
	assert.match(made.error.message, /was deleted/);
	assert.equal(only(fakes.api).deleted, true, "the computer is deleted");
	assert.equal(fakes.channel.calls.some((call) => call.kind === "init"), false, "init never started");
});

// linux.files.move's oracle (Ctrl+A, Ctrl+X, Ctrl+L, the path, Enter, Ctrl+V in Thunar) moved nothing on Orgo in sandbox
// bench rounds 2 and 4, every seed, and moved both files on E2B, Agent37 and boxd. The live diagnostic
// (orgo-move-diag-1, 2026-11-28) read why, a capture after each step: after Ctrl+X Thunar owned CLIPBOARD with the cut
// (diag/captures/s02-after-ctrl+x.tool.txt); after Ctrl+L Thunar owned PRIMARY and autocutsel CLIPBOARD, as plain text
// (s03-after-ctrl+l.tool.txt); after Ctrl+V an "Error" window had focus and both files were where they were
// (s06-after-ctrl+v.tool.txt). Root's ps (facts.root.txt) holds both autocutsels, one per selection (ORGO_AUTOCUTSELS).
test("Orgo create: a cut survives a selection in a text field: Orgo's PRIMARY autocutsel is ended before any tool runs, its CLIPBOARD one kept", async () => {
	const { provider, api, channel } = setup();
	const created = await provider.create(SPEC, newRequest());
	assert.equal(created.ok, true, JSON.stringify(created));
	const box = channel.boxOf(only(api).id);
	const files = ["file:///tmp/computer-bench-4e788a/downloads-4e788a/beach-4e788a.txt", "file:///tmp/computer-bench-4e788a/downloads-4e788a/sunset-4e788a.txt"];
	const selections = selectionsOf(box);
	selections.cut(files);
	selections.select("/tmp/computer-bench-4e788a/downloads-4e788a");
	selections.select("/tmp/computer-bench-4e788a/photos-4e788a/");
	assert.deepEqual(box.clipboard, { owner: "thunar", targets: ["text/uri-list", "x-special/gnome-copied-files", "UTF8_STRING"], uris: files }, "Ctrl+V pastes the cut");
	const ops = channel.calls.map(({ op, kind }) => (kind ? `${op} ${kind}` : op));
	assert.ok(ops.indexOf("run orgo-primary-sync") >= 0 && ops.indexOf("run orgo-primary-sync") < ops.indexOf("start init"), `ended before init starts: ${ops.join(", ")}`);
	assert.deepEqual(box.processes, [ORGO_AUTOCUTSELS[0]], "the CLIPBOARD autocutsel runs on, so the clipboard still reaches Orgo's VNC viewer");
	assert.ok(created.value.notes.some((note) => /PRIMARY autocutsel ended \(pid 514\)/.test(note)), JSON.stringify(created.value.notes));
	// A desktop with no PRIMARY autocutsel (another Orgo image) ends nothing and says so.
	const plain = setup({}, { channel: { processes: [ORGO_AUTOCUTSELS[0]] } });
	const made = await plain.provider.create(SPEC, newRequest());
	assert.equal(made.ok, true, JSON.stringify(made));
	assert.deepEqual(plain.channel.boxOf(only(plain.api).id).processes, [ORGO_AUTOCUTSELS[0]]);
	assert.ok(made.value.notes.some((note) => /no PRIMARY autocutsel ran/.test(note)), JSON.stringify(made.value.notes));
});

// A PRIMARY autocutsel left running costs a cut its paste, not the desktop: the create goes on and its notes say so.
const STILL_RUNNING = (pid) => `Orgo's PRIMARY autocutsel is still running (${pid}): selecting text after a cut replaces the clipboard, so linux.files.move may paste text`;
for (const [how, primarySync, pid] of [
	["one that outlives its signal", { exitCode: 1, output: "autocutsel 514 outlived SIGTERM\n" }, "pid 514"],
	["two that outlive it", { exitCode: 1, output: "autocutsel 514 515 outlived SIGTERM\n" }, "pid 514, 515"],
	["a pgrep that fails", { exitCode: 1, output: "pgrep failed\n" }, "pid could not be read: pgrep failed"],
	["a channel that can't run the script", { error: { code: "vendor", vendor: "orgo", message: "Orgo's bash answered 502" } }, "pid could not be read: Orgo's bash answered 502"],
]) {
	test(`Orgo create: a PRIMARY autocutsel left running (${how}) is a warning in the create's notes, and the create goes on`, async () => {
		const fakes = setup({}, { channel: { primarySync } });
		const made = await fakes.provider.create(SPEC, newRequest());
		assert.equal(made.ok, true, JSON.stringify(made));
		assert.ok(made.value.notes.includes(STILL_RUNNING(pid)), JSON.stringify(made.value.notes));
		assert.notEqual(only(fakes.api).deleted, true, "the computer is kept");
		assert.equal(fakes.channel.calls.some((call) => call.kind === "init"), true, "init started");
	});
}

/** A PID namespace with a /proc of its own, in a user namespace: the primary sync case runs in one. */
const pidns = spawnSync("unshare", ["-Urpf", "--mount-proc", "true"]).status === 0;
const pidnsSkip = pidns ? false : "needs a PID namespace with its own /proc in a user namespace (unshare -Urpf --mount-proc), which this host refuses";

test("Orgo primary sync: the script ends a process whose whole command line is Orgo's PRIMARY autocutsel and no other", { skip: pidnsSkip }, () => {
	// Real processes with the command lines Orgo's ps showed (perl sets its own), and a lookalike of each kind, with the
	// script, all in a PID namespace of their own (and its own /proc): the script sees and signals these alone, never a
	// PRIMARY autocutsel of the host's or of another run of this test. The namespace's first process is the shell below;
	// when it ends, the kernel ends every process left in it.
	const inside = [
		"alive() { [ -e \"/proc/$1\" ] && [ \"$(sed -n 's/.*) \\([A-Z]\\).*/\\1/p' \"/proc/$1/stat\" 2>/dev/null)\" != Z ]; }",
		"perl -e '$0 = shift; sleep 600' 'autocutsel -fork -selection PRIMARY' & primary=$!",
		"perl -e '$0 = shift; sleep 600' 'autocutsel -fork -selection CLIPBOARD' & a=$!",
		"perl -e '$0 = shift; sleep 600' 'autocutsel -fork -selection PRIMARY -debug' & b=$!",
		"perl -e '$0 = shift; sleep 600' 'xautocutsel -fork -selection PRIMARY' & c=$!",
		"sleep 0.3",
		'for p in $primary $a $b $c; do alive $p && echo "started $p"; done',
		'echo "primary $primary"',
		'echo "others $a $b $c"',
		'out=$(sh -c "$1" sh 2>&1); echo "first $? $out"',
		'alive $primary && echo "primary alive"',
		'for p in $a $b $c; do alive $p && echo "runs on $p"; done',
		'out=$(sh -c "$1" sh 2>&1); echo "again $? $out"',
	].join("\n");
	const ran = spawnSync("unshare", ["-Urpf", "--mount-proc", "sh", "-c", inside, "sh", orgo.PRIMARY_SYNC_SCRIPT], { encoding: "utf8", timeout: 30_000 });
	assert.equal(ran.status, 0, `unshare -Urpf --mount-proc: ${ran.stdout}${ran.stderr}`);
	const lines = ran.stdout.trim().split("\n");
	const words = (head) => lines.find((line) => line.startsWith(`${head} `))?.slice(head.length + 1).split(" ") ?? [];
	const [primary] = words("primary");
	const others = words("others");
	assert.ok(primary, ran.stdout);
	assert.equal(others.length, 3, ran.stdout);
	for (const pid of [primary, ...others]) assert.ok(lines.includes(`started ${pid}`), `${pid} started: ${ran.stdout}`);
	assert.deepEqual(words("first"), ["0", "ended", primary], ran.stdout);
	assert.equal(lines.includes("primary alive"), false, `Orgo's PRIMARY autocutsel is gone: ${ran.stdout}`);
	for (const pid of others) assert.ok(lines.includes(`runs on ${pid}`), `${pid} is not Orgo's PRIMARY autocutsel and runs on: ${ran.stdout}`);
	assert.deepEqual(words("again"), ["0", "none"], ran.stdout);
});

test("Orgo list says when each computer was made, by Orgo's record, and nothing where the record says none", async () => {
	const fakes = setup();
	const createdAt = "2026-11-10T00:00:00.000Z";
	seeded(fakes).record.created_at = createdAt;
	delete seeded(fakes).record.created_at;
	const listed = (await fakes.provider.list({})).value;
	assert.deepEqual(listed.map((one) => one.createdAt), [new Date(createdAt), undefined]);
});
