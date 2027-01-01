// The shared machine-host adapter (src/hosted/provider.ts) against its one fake host (test/fake-host.mjs): the lifecycle
// every vendor on it gets, tested once. Create by request id (races, retries, refusals), the read-back and the probe,
// the deadline and extend, delete-then-wait-gone, nothing left behind after any failed step, the Archil mount, and the
// pid1 branch. No vendor, no network.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { getEventListeners } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { checkLifetime, computerNameFor as nameOf, failAs, pullTar, readFile, sweep } from "../dist/index.js";
import { readFromCopy } from "../dist/hosted/copied-read.js";
import { TREE_PIECE_BYTES } from "../dist/hosted/download.js";
import { HostError } from "../dist/host.js";
import { MAX_READ_BYTES } from "../dist/surface/index.js";
import { DAEMON, DESKTOP_GROUPS, deferred, FAKE_DESCRIPTOR, fakeHost, gpuDescriptor, LINUX_GROUPS, NETWORK_DESCRIPTOR, NotFound, tarOfPath, VERSION } from "./fake-host.mjs";

const { HostedProvider } = await import("../dist/hosted/provider.js");
const { AGENTRUN_DIAL, dialLaunch, hostedCommands, initFlags, quote, volumesCommand } = await import("../dist/hosted/scripts.js");
const VALUES = await import("../dist/hosted/values.js");

const COMPUTER = "agentrun.computer";
const NAME = "agentrun.computer.name";
const DEADLINE = "agentrun.computer.deadline";
const MAX = "agentrun.computer.max-deadline";
const SPEC = { image: "img", lifetimeMs: 600_000, network: "none" };
/** A pid1 host that takes a spec's user (its capabilities' user). */
const USER_FACTS = { daemon: "pid1", user: ["uid"] };
const GPU_LABEL = "agentrun.computer.gpu";
const H100 = { type: "H100", count: 1 };
/** The fake's descriptor with one H100, as Daytona's offers. */
const WITH_GPU = { descriptor: gpuDescriptor({ types: ["H100"], max: 1 }) };
const HOUR = 3_600_000;
const INSTALLER_NOTE = "the daemon was installed by root (uid 0), as root";
const dir = mkdtempSync(join(tmpdir(), "computer-hosted-"));
const DAEMON_PATH = join(dir, "computerd");
const DAEMON_BYTES = Buffer.from("a stand-in for computerd, linux/amd64\n");
writeFileSync(DAEMON_PATH, DAEMON_BYTES);
test.after(() => rmSync(dir, { recursive: true, force: true }));

/** Short bounds, so the waits in these tests take milliseconds. */
const TIMEOUTS = { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 1_000, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5, listedMs: 500, listedStableMs: 0, mountMs: 2_000 };

/** The fake host and a provider over it; a descriptor given goes on the host, which carries it (src/host.ts). */
function setup({ descriptor, ...options } = {}, fakeOptions = {}) {
	const fake = fakeHost({ ...fakeOptions, ...(descriptor === undefined ? {} : { descriptor }) });
	const provider = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS, ...options });
	return { fake, provider };
}
let requests = 0;
/** A create of a new request. */
const create = (provider, spec = SPEC, context = {}) => provider.create(spec, { requestId: `req-${++requests}`, ...context });
const made = (result) => {
	assert.equal(result.ok, true, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
	return result.value;
};
const runsOf = (fake, id) => fake.events.filter((event) => event.machine === id).map(({ what }) => what);
const only = (fake) => {
	assert.equal(fake.machines.size, 1, "one machine was made");
	return [...fake.machines.values()][0];
};
/** Nothing left behind: every machine the host made is deleted, and none lists. */
async function nothingLeft(fake, what) {
	assert.deepEqual(fake.live().map((m) => m.id), [], `${what}: every machine made was deleted`);
	// The listing finds; get answers: a listing may still show a deleted machine, and get reads each gone.
	for (const id of fake.machines.keys()) {
		const read = await fake.host.get(id, { timeoutMs: 1_000 });
		assert.ok(read === undefined || read.state === "gone", `${what}: get reads ${id} gone`);
	}
}

// --- capabilities and check ---

test("keeping an agent's computer needs pause and an opt-in: a host without it refuses owner and detach in words", async () => {
	const { provider } = setup();
	assert.deepEqual(provider.check({ ...SPEC, owner: { agent: "a1" } }), [{ field: "owner", message: "the Fakehost provider keeps no computer for an agent (it declares no persistence), so spec.owner is refused: leave it out for a run's computer" }]);
	const ref = made(await create(provider));
	assert.deepEqual((await provider.release(ref, "detach")).error, { code: "unsupported", message: "the Fakehost provider keeps no computer for an agent (it declares no persistence), so release detach is refused: release it with delete" });
	made(await provider.release(ref, "delete"));
	assert.throws(() => setup({}, { facts: { keeps: "pause" } }), /parks/);
});

test("a host that is not Archil never pauses a computer with an Archil mount: refused, left running, and never paused; one with no mount is", async () => {
	const { fake, provider } = setup({}, { box: { reached: [] } });
	const paused = [];
	fake.host.facts.parks = "pause";
	Object.assign(fake.host, { pause: async (id) => void paused.push(id), resume: async () => {} });
	const mounted = made(await create(provider, ARCHIL_SPEC));
	const refused = await provider.release(mounted, "stop");
	assert.equal(refused.ok, false);
	assert.equal(refused.error.code, "refused");
	assert.match(refused.error.message, /does not pause it/);
	assert.deepEqual(paused, []);
	assert.equal((await fake.host.get(mounted.id, { timeoutMs: 1_000 })).state, "running");
	const plain = made(await create(provider));
	made(await provider.release(plain, "stop"));
	assert.deepEqual(paused, [plain.id]);
	made(await provider.release(mounted, "delete"));
	made(await provider.release(plain, "delete"));
});

test("capabilities come from the host's descriptor (network, mounts, the kind's groups and GPUs), its facts and the adapter's options alone", () => {
	const { provider } = setup({ kind: "desktop" });
	assert.deepEqual(provider.capabilities(), {
		kind: "desktop",
		lifetime: "vendor",
		listing: "bulk",
		network: ["none"],
		// The probe from inside is the network's truth: no hosted vendor's read-back is held.
		networkReadBack: false,
		isolation: "microvm",
		os: "linux",
		daemon: "child",
		groups: DESKTOP_GROUPS,
		maxLifetimeMs: 24 * HOUR,
		release: ["delete"],
		mount: ["archil", "sync"],
		vendorAgentPorts: [7777],
	});
	assert.deepEqual(setup().provider.capabilities().groups, LINUX_GROUPS, "linux by default");
	assert.equal(provider.id, "fakehost");
	assert.equal(provider.version, VERSION);
	assert.equal(typeof provider.extend, "function", "extend with a vendor timer");
	assert.equal(typeof setup({}, { facts: { lifetime: "janitor" } }).provider.extend, "function", "extend with the janitor's label: the host's extend either way");
	assert.equal(setup({}, { facts: { labels: { named: true } } }).provider.capabilities().listing, undefined, "name-only hosts do not advertise recovery listing");
	assert.equal(setup({}, { timer: "none" }).provider.extend, undefined, "no extend where the host has none");
	assert.throws(() => setup({ maxLifetimeMs: 25 * HOUR }), /at most 86400000 ms, the longest Fakehost keeps a computer/);
	assert.throws(() => setup({ daemonUser: "0:0" }), /root or in root's group/);
	// The descriptor is the network's and the mounts' one source: the host's facts name neither. A synced folder is derived
	// from a configuration with exec and files, unless the descriptor says why not.
	const unmounted = setup({ descriptor: { ...FAKE_DESCRIPTOR, mounts: [], unmounted: { archil: "Archil mounts don't work on Fakehost" } } }).provider;
	assert.deepEqual(unmounted.capabilities().mount, ["sync"]);
	const unsynced = setup({ descriptor: { ...FAKE_DESCRIPTOR, mounts: [], unmounted: { sync: "no /workspace on Fakehost" } } }).provider;
	assert.deepEqual(unsynced.capabilities().mount, []);
	assert.deepEqual(unsynced.check({ ...SPEC, mount: { kind: "sync" } }), [{ field: "mount", message: "no /workspace on Fakehost" }]);
	assert.match(unmounted.check({ ...SPEC, mount: { kind: "archil", disk: "d", region: "r", folder: "f", token: "t" } })[0].message, /Archil mounts don't work on Fakehost/);
	assert.deepEqual(setup(WITH_GPU).provider.capabilities().gpu, { types: ["H100"], max: 1 }, "the kind's GPUs, from its configuration");
	assert.equal(setup({ ...WITH_GPU, kind: "desktop" }).provider.capabilities().gpu, undefined, "a desktop configuration offers none");
	assert.throws(() => setup({ descriptor: { ...FAKE_DESCRIPTOR, capabilities: [FAKE_DESCRIPTOR.capabilities[0]] }, kind: "desktop" }), /Fakehost offers no desktop computer/);
});

test("check() refuses, with no host call, what no hosted computer is: open, an allowlist, pids, a user, a workdir, the adapter's own labels, a lifetime past the cap; sizes are the host's to refuse", () => {
	const { provider, fake } = setup({ maxLifetimeMs: HOUR });
	assert.deepEqual(provider.check({ ...SPEC, labels: { run: "r1" } }), []);
	const fields = (spec) => provider.check(spec).map((r) => r.field);
	assert.deepEqual(fields({ ...SPEC, image: "" }), ["image"]);
	assert.deepEqual(fields({ ...SPEC, network: "open" }), ["network"]);
	assert.deepEqual(fields({ ...SPEC, network: { allow: ["example.com"] } }), ["network"]);
	for (const field of ["pids", "workdir"]) assert.deepEqual(fields({ ...SPEC, [field]: field === "workdir" ? "/tmp" : 2 }), [field]);
	assert.deepEqual(fields({ ...SPEC, cpus: 2, memoryMb: 1024 }), [], "the host's check refuses a size it does not take: this one has none");
	assert.deepEqual(fields({ ...SPEC, user: "0" }), ["user"]);
	assert.deepEqual(fields({ ...SPEC, labels: { [COMPUTER]: "2" } }), ["labels"]);
	assert.deepEqual(fields({ ...SPEC, labels: { [`${COMPUTER}.x`]: "2" } }), ["labels"]);
	assert.deepEqual(fields({ ...SPEC, gpu: { type: "H100", count: 1 } }), ["gpu"]);
	assert.deepEqual(provider.check({ ...SPEC, lifetimeMs: HOUR + 1 }), checkLifetime(HOUR + 1, provider.capabilities()));
	assert.deepEqual(fields({ ...SPEC, owner: { agent: "a1" } }), ["owner"], "no persistence: an owner is refused");
	assert.deepEqual(fake.calls, []);
});

test("check() refuses a caller's label under a packed map's own keys (agentrun, agentrun-<n>) in words naming them, with no host call; agentrun-tool, agentrun.run and my-agentrun-0 are taken", () => {
	const { provider, fake } = setup();
	for (const key of ["agentrun", "agentrun-0", "agentrun-1", "agentrun-12"]) {
		const refusals = provider.check({ ...SPEC, labels: { run: "r1", [key]: "pforged" } });
		assert.deepEqual(refusals.map((r) => r.field), ["labels"], key);
		assert.equal(refusals[0].message, `the label ${key} is reserved: agentrun and agentrun-<n> (agentrun-0, agentrun-1 and on) hold a computer's packed labels`);
	}
	for (const key of ["agentrun-tool", "agentrun.run", "my-agentrun-0", "agentrun-0x", "agentrun-"]) assert.deepEqual(provider.check({ ...SPEC, labels: { [key]: "v" } }), [], key);
	assert.deepEqual(fake.calls, []);
});

test("a host's own rules (check) are held at check()", () => {
	const fake = fakeHost();
	const strict = new HostedProvider({ ...fake.host, check: (spec) => (spec.image === "bad" ? [{ field: "image", message: "not a vendor image" }] : []) }, { daemonPath: DAEMON_PATH });
	assert.deepEqual(strict.check({ ...SPEC, image: "bad" }), [{ field: "image", message: "not a vendor image" }]);
	// The host's check is given an object, whatever the caller gave: it reads the fields with no check of its own.
	for (const given of [null, undefined, "img", 7]) assert.deepEqual(strict.check(given).find(({ field }) => field === "image")?.message, "an image is required: the name of a Fakehost image", String(given));
});

// --- create ---

test("create needs a request id: none, an empty one or one with a NUL is invalid, with no host call", async () => {
	const { provider, fake } = setup();
	for (const context of [undefined, {}, { requestId: "" }, { requestId: 7 }, { requestId: "a\0b" }]) {
		const refused = await provider.create(SPEC, context);
		assert.equal(refused.ok, false);
		assert.equal(refused.error.code, "invalid", JSON.stringify(context));
		assert.match(refused.error.message, /requestId/);
	}
	assert.deepEqual(fake.calls, []);
});

test("create names the computer from its request id, makes the machine with the labels, the lifetime and network none, then upload, install, start and the read-back", async () => {
	const { provider, fake } = setup({ kind: "desktop" });
	const ref = made(await provider.create({ ...SPEC, labels: { team: "a" } }, { requestId: "claim-1#3" }));
	assert.equal(ref.name, `computer-${createHash("sha256").update("claim-1#3").digest("hex").slice(0, 12)}`);
	assert.equal(ref.name, nameOf("claim-1#3"));
	// Network none's accepted addresses are its tripwire's, after create answers (hosted-network-none.test.mjs).
	assert.deepEqual(ref.notes, [INSTALLER_NOTE]);
	const m = only(fake);
	const { request } = m;
	assert.equal(request.name, ref.name);
	assert.equal(request.lifetimeMs, 600_000);
	assert.equal(request.egress, false, "no way out: the vendor's network is none");
	assert.equal(request.network, undefined, "network none always: egress is the one word");
	assert.equal(request.command, undefined, "a child host's machine runs the vendor's own first process");
	assert.equal(request.labels.team, "a");
	assert.equal(request.labels[COMPUTER], "1");
	assert.equal(request.labels[NAME], ref.name);
	assert.equal(request.labels["agentrun.computer.image"], "img");
	assert.ok(Date.parse(request.labels[DEADLINE]) > Date.now());
	assert.deepEqual(m.daemon.bytes, DAEMON_BYTES);
	assert.equal(m.daemon.atomic, true, "a child daemon is moved into place only once it reads the upload's sha256");
	assert.equal(m.daemon.sha256, createHash("sha256").update(DAEMON_BYTES).digest("hex"));
	assert.equal(m.daemon.marker, undefined, "no marker: a child has no entrypoint waiting on one");
	assert.equal(m.init.user, "2510:2510");
	assert.equal(m.init.display, ":0");
	assert.equal(m.init.max, request.labels[MAX]);
	const runs = runsOf(fake, m.id);
	assert.deepEqual(runs.slice(0, 2), ["run boot", "run stdio"], "after the upload, one command that installs the daemon, closes /tmp's session buses and starts init detached; then the bridge");
	assert.ok(!runs.includes("run install") && !runs.includes("run start"), "no install or start of its own");
	assert.ok(runs.includes("daemon process.start"), "the X server started through the daemon");
	assert.ok(runs.includes("daemon exec.run"), "the probe ran");
	assert.deepEqual(fake.uploads.map(({ through }) => through), ["upload"], "the daemon went in through the host's file API");
});

test("every child host's session buses in /tmp (D-Bus, /tmp/dbus-*) are closed to the computer's user before init starts, with no fact naming them, and said in the notes; one that will not close refuses the computer", async () => {
	const sockets = ["/tmp/dbus-Y8OW6E3FDx", "/tmp/dbus-AAAAAAAAAA", "/tmp/.X11-unix/X0", "/tmp/sub/dbus-nested"];
	const { provider, fake } = setup({}, { sockets });
	assert.equal(fake.host.facts.vendorSockets, undefined, "no host fact names them");
	const ref = made(await create(provider));
	assert.deepEqual(ref.notes, [INSTALLER_NOTE, "session buses in /tmp closed to the computer's user: /tmp/dbus-AAAAAAAAAA, /tmp/dbus-Y8OW6E3FDx"]);
	const runs = runsOf(fake, only(fake).id);
	assert.deepEqual(runs.slice(0, 2), ["run boot", "run stdio"], "closed after the install, in the one command that installs the daemon and starts init: no command of their own");
	assert.ok(!runs.includes("run sockets"), "no sockets command of its own");
	assert.deepEqual(hostedCommands().sockets?.slice(4), ["/tmp/dbus-*"], "each pattern one argument");
	assert.deepEqual(hostedCommands().start.slice(4, 7), ["1", "/tmp/dbus-*", hostedCommands().log[4]], "start: the patterns' count, each pattern one argument, then init's log");
	assert.deepEqual(hostedCommands().boot?.slice(13, 16), ["1", "/tmp/dbus-*", hostedCommands().log[4]], "boot: install's nine arguments, then start's");
	const none = setup();
	assert.deepEqual(made(await create(none.provider)).notes, [INSTALLER_NOTE], "none found: nothing said");
	const failing = setup({}, { sockets, socketsFail: "/tmp/dbus-Y8OW6E3FDx" });
	const refused = await create(failing.provider);
	assert.equal(refused.error?.code, "refused");
	assert.match(refused.error.message, /closing the session buses in \/tmp to the computer's user failed \(exit 1\): closed \/tmp\/dbus-AAAAAAAAAA\nfailed \/tmp\/dbus-Y8OW6E3FDx$/);
	assert.doesNotMatch(refused.error.message, /init was not started|starting the daemon|installer|sha256/, "the buses' words alone");
	assert.equal(only(failing.fake).init, undefined, "init never started");
	await nothingLeft(failing.fake, "a computer whose session buses would not close");
	const pid1 = setup({}, { facts: USER_FACTS, sockets });
	made(await create(pid1.provider));
	const pid1Runs = runsOf(pid1.fake, only(pid1.fake).id);
	assert.ok(!pid1Runs.includes("run sockets") && !pid1Runs.includes("run start") && !pid1Runs.includes("run boot"), "a pid1 host's init is its main process: no sockets script, no start");
});

test("a child's one command after the upload fails in each step's own words: the checksum, the install, the session buses, init's start; a command that never ends, a machine gone under it; init never starts and nothing is left", async () => {
	const BOOT = /installing the daemon, closing the session buses in \/tmp and starting it in computer-[0-9a-f]{12}/;
	const words = async (fakeOptions, what) => {
		const { provider, fake } = setup({}, fakeOptions);
		const failed = await create(provider);
		assert.equal(failed.error?.code, "refused", `${what}: ${failed.error?.message}`);
		assert.deepEqual(runsOf(fake, only(fake).id).filter((run) => run.startsWith("run ")), ["run boot"], `${what}: one command, and nothing after it`);
		assert.equal(only(fake).init, undefined, `${what}: init never started`);
		assert.doesNotMatch(failed.error.message, /the daemon was not installed, so init was not started|init was not started: a session bus/, `${what}: the command's marker line is not in the words`);
		await nothingLeft(fake, what);
		return failed.error.message;
	};

	const sum = createHash("sha256").update(DAEMON_BYTES).digest("hex");
	const checksum = await words({ sha: "lie" }, "a daemon that reads another sha256");
	assert.match(checksum, new RegExp(`it did not match its spec: daemon: uploaded sha256 ${sum}, the binary written reads back ${"0".repeat(64)}, so it was not moved into place`));
	assert.doesNotMatch(checksum, /installing the daemon failed|session buses|starting the daemon/, "the checksum's words alone");

	const install = await words({ install: 5 }, "an install that fails");
	assert.match(install, /installing the daemon failed \(exit 5\): installing the daemon at \/\S+ failed$/);
	assert.doesNotMatch(install, /uploaded sha256|session buses|starting the daemon/, "the install's words alone");

	const buses = await words({ sockets: ["/tmp/dbus-Y8OW6E3FDx"], socketsFail: "/tmp/dbus-Y8OW6E3FDx" }, "a bus that will not close");
	assert.match(buses, /closing the session buses in \/tmp to the computer's user failed \(exit 1\): failed \/tmp\/dbus-Y8OW6E3FDx$/);
	assert.doesNotMatch(buses, /installer|sha256|installing|starting the daemon/, "the buses' words alone");

	const start = await words({ startFails: "sudo: a password is required\n" }, "a start that fails");
	assert.match(start, /starting the daemon failed \(exit 1\): sudo: a password is required$/);
	assert.doesNotMatch(start, /session buses|installer|sha256|installing/, "the start's words alone");

	const hung = setup({ timeouts: { ...TIMEOUTS, execMs: 200 } }, { hang: "boot" });
	const late = await create(hung.provider);
	assert.equal(late.error?.code, "timeout", late.error?.message);
	assert.match(late.error.message, new RegExp(`${BOOT.source} did not end within 0\\.2 s`));
	await nothingLeft(hung.fake, "a command that never ended");

	let lost;
	const vanished = setup({}, { onStep: (name, m) => (name === "exec boot" && m ? ((m.deleted = true), (lost = m.id)) : undefined) });
	const gone = await create(vanished.provider);
	assert.ok(lost, "the machine went under the command");
	assert.equal(gone.ok, false);
	assert.match(gone.error.message, new RegExp(`${BOOT.source} failed: NotFound: machine ${lost} not found`));
	await nothingLeft(vanished.fake, "a machine gone under the command");
});

test("the sockets script, run by sh: each socket a pattern names loses others' access (owner and group keep theirs), a link or a file is left alone, and it says each", () => {
	const root = mkdtempSync(join(tmpdir(), "computer-sockets-"));
	try {
		// Not root here: the script reaches root through sudo -n, which this stand-in runs as it is.
		const bin = join(root, "bin");
		mkdirSync(bin);
		writeFileSync(join(bin, "sudo"), '#!/bin/sh\n[ "$1" = -n ] && shift\nexec "$@"\n', { mode: 0o755 });
		const bind = (path) => {
			execFileSync("python3", ["-I", "-c", "import socket, sys\ns = socket.socket(socket.AF_UNIX)\ns.bind(sys.argv[1])", path]);
			chmodSync(path, 0o777);
		};
		const bus = join(root, "dbus-Y8OW6E3FDx");
		const other = join(root, "agentrun.sock");
		const target = join(root, "target.sock");
		for (const path of [bus, other, target]) bind(path);
		symlinkSync(target, join(root, "dbus-link"));
		writeFileSync(join(root, "dbus-file"), "");
		chmodSync(join(root, "dbus-file"), 0o666);
		const argv = hostedCommands({ sockets: [`${root}/dbus-*`, `${root}/absent-*`] }).sockets;
		const out = execFileSync(argv[0], argv.slice(1), { env: { PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8" });
		assert.equal(out, `closed ${bus}\n`);
		assert.equal(statSync(bus).mode & 0o777, 0o770, "others lose read, write and search; the owner and group keep theirs");
		assert.equal(statSync(other).mode & 0o777, 0o777, "a socket no pattern names is left alone");
		assert.equal(statSync(target).mode & 0o777, 0o777, "a link is never followed");
		assert.equal(statSync(join(root, "dbus-file")).mode & 0o777, 0o666, "a file that is not a socket is left alone");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a host's rootOnly paths are made root's alone before anything of the create's is in the machine, on a child and a pid1 host alike; a host with none runs nothing; one that fails refuses the computer", async () => {
	const paths = ["/usr/local", "/usr/bin/envd"];
	const { provider, fake } = setup({}, { facts: { rootOnly: paths } });
	const ref = made(await create(provider));
	assert.deepEqual(runsOf(fake, only(fake).id).slice(0, 3), ["run root-only", "run boot", "run stdio"], "first, before the install and init");
	assert.deepEqual(fake.uploads.map(({ rootOnly }) => rootOnly), [paths], "made root's alone before the daemon's upload");
	assert.deepEqual(ref.notes, [INSTALLER_NOTE], "nothing said");
	assert.deepEqual(hostedCommands({ rootOnly: paths }).rootOnly.slice(4), paths, "each path one argument");
	const pid1 = setup({}, { facts: { ...USER_FACTS, rootOnly: paths } });
	made(await create(pid1.provider));
	assert.equal(runsOf(pid1.fake, only(pid1.fake).id)[0], "run root-only", "a pid1 host's too, before its install");
	assert.deepEqual(pid1.fake.uploads.map(({ rootOnly }) => rootOnly), [paths]);
	const none = setup();
	made(await create(none.provider));
	assert.ok(!runsOf(none.fake, only(none.fake).id).includes("run root-only"), "a host that names none runs no script");
	const failing = setup({}, { facts: { rootOnly: paths }, rootOnlyFail: "/usr/local/x is not root's alone" });
	const refused = await create(failing.provider);
	assert.equal(refused.error?.code, "refused");
	assert.match(refused.error.message, /making system paths root's alone failed \(exit 5\): \/usr\/local\/x is not root's alone/);
	assert.deepEqual(failing.fake.uploads, [], "no daemon went in");
	assert.ok(!failing.fake.events.some(({ what }) => what === "run install" || what === "run start" || what === "run boot"), "nothing installed or started");
	await nothingLeft(failing.fake, "a computer whose system paths would not close");
});

test("a spec's named volumes are made the computer user's, as root, before the daemon goes in; one that can't be is refused and the machine deleted", async () => {
	const descriptor = { ...FAKE_DESCRIPTOR, capabilities: FAKE_DESCRIPTOR.capabilities.map((one) => (one.kind === "linux" ? { ...one, volumes: { via: "fake volumes" } } : one)) };
	const deleteVolume = async () => true;
	const volumes = { "/mnt/models": "weights", "/data": "cache" };
	const { provider, fake } = setup({ descriptor }, { deleteVolume });
	assert.deepEqual(provider.capabilities().volumes, { via: "fake volumes" });
	made(await create(provider, { ...SPEC, volumes }));
	const machine = only(fake);
	assert.deepEqual(runsOf(fake, machine.id).slice(0, 2), ["run volumes", "run boot"], "before the daemon's install and init");
	assert.deepEqual(machine.volumes, ["2510:2510", "/mnt/models", "/data"], "the daemon's user, then each mount");
	const none = setup({ descriptor }, { deleteVolume });
	made(await create(none.provider));
	assert.ok(!runsOf(none.fake, only(none.fake).id).includes("run volumes"), "no volumes, no script");
	const failing = setup({ descriptor }, { deleteVolume, volumesFail: "the volume at /data was not made the computer user's" });
	const refused = await create(failing.provider, { ...SPEC, volumes });
	assert.equal(refused.error?.code, "refused");
	assert.match(refused.error.message, /making the volumes the computer user's failed \(exit 5\): the volume at \/data/);
	await nothingLeft(failing.fake, "a computer whose volumes were not made its user's");
});

test("the volumes script, run by sh: each mount chowned to the user as root (sudo -n here), a link to a folder too (Modal's gVisor mounts one so); a path that is no folder refuses", { skip: process.getuid?.() === 0 ? "run as root" : false }, () => {
	const root = mkdtempSync(join(tmpdir(), "computer-volumes-"));
	try {
		const bin = join(root, "bin");
		mkdirSync(bin);
		const log = join(root, "chowns");
		// sudo -n runs its command as it is; chown records its arguments.
		writeFileSync(join(bin, "sudo"), '#!/bin/sh\n[ "$1" = -n ] && shift\nexec "$@"\n', { mode: 0o755 });
		writeFileSync(join(bin, "chown"), `#!/bin/sh\necho "$@" >> ${log}\n`, { mode: 0o755 });
		mkdirSync(join(root, "a"));
		mkdirSync(join(root, "b"));
		symlinkSync(join(root, "a"), join(root, "link"));
		const run = (...paths) => spawnSync(volumesCommand("2510:2510", paths)[0], volumesCommand("2510:2510", paths).slice(1), { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8" });
		assert.equal(run(join(root, "a"), join(root, "b")).status, 0);
		assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), [`2510:2510 ${join(root, "a")}`, `2510:2510 ${join(root, "b")}`]);
		assert.equal(run(join(root, "link")).status, 0, "a link to a folder is a folder");
		assert.equal(readFileSync(log, "utf8").trim().split("\n").at(-1), `2510:2510 ${join(root, "link")}`, "chown follows it");
		writeFileSync(join(root, "file"), "");
		symlinkSync(join(root, "gone"), join(root, "dangling"));
		for (const path of ["missing", "file", "dangling"]) {
			const refused = run(join(root, path));
			assert.equal(refused.status, 6, path);
			assert.match(refused.stdout, /is not a folder/, path);
		}
		// A chown that fails refuses, saying who owns the folder.
		mkdirSync(join(root, "shut"), { mode: 0o555 });
		writeFileSync(join(bin, "chown"), "#!/bin/sh\necho \"chown: changing ownership of '$2': Operation not permitted\" >&2\nexit 1\n", { mode: 0o755 });
		const shut = run(join(root, "shut"));
		assert.equal(shut.status, 5);
		assert.match(shut.stdout, /the volume at .*shut was not made the computer user's \(dr-x.* \d+ \d+ .*shut\)/, "with its owner by number");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("the root-only script, run by sh: group and other write go from each path and everything under it, an owner not root is made root or refused, a link inside is never followed, a missing path is skipped, a path that is a link refuses", { skip: process.getuid?.() === 0 ? "run as root, every file here is already root's" : false }, () => {
	const root = mkdtempSync(join(tmpdir(), "computer-root-only-"));
	try {
		// Not root here: the script reaches root through sudo -n, which this stand-in runs as it is.
		const bin = join(root, "bin");
		mkdirSync(bin);
		writeFileSync(join(bin, "sudo"), '#!/bin/sh\n[ "$1" = -n ] && shift\nexec "$@"\n', { mode: 0o755 });
		const local = join(root, "local");
		mkdirSync(join(local, "sbin"), { recursive: true });
		writeFileSync(join(local, "sbin", "helper"), "#!/bin/sh\n");
		writeFileSync(join(root, "single"), "");
		const outside = join(root, "outside");
		writeFileSync(outside, "");
		symlinkSync(outside, join(local, "sbin", "link"));
		for (const path of [local, join(local, "sbin"), join(local, "sbin", "helper"), join(root, "single"), outside]) chmodSync(path, 0o777);
		// Root here is this test's user, whose files these are; chown is a stand-in that only records what it was asked.
		const chowned = join(root, "chowned");
		writeFileSync(join(bin, "chown"), `#!/bin/sh\necho "$*" >> '${chowned}'\n`, { mode: 0o755 });
		const run = (paths) => {
			const argv = hostedCommands({ rootOnly: paths }).rootOnly;
			return spawnSync(argv[0], argv.slice(1), { env: { PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8" });
		};
		const ran = run([local, join(root, "single"), join(root, "absent")]);
		assert.equal(ran.status, 0, ran.stdout + ran.stderr);
		for (const path of [local, join(local, "sbin"), join(local, "sbin", "helper"), join(root, "single")]) assert.equal(statSync(path).mode & 0o777, 0o755, path);
		assert.equal(statSync(outside).mode & 0o777, 0o777, "a link inside is never followed");
		assert.equal(existsSync(chowned), false, "nothing already root's is chowned");
		const linked = join(root, "linked");
		symlinkSync(local, linked);
		const refused = run([linked]);
		assert.equal(refused.status, 6);
		assert.match(refused.stdout, /is a symbolic link/);
		// An entry another user owns: chown is asked to make root its owner (the link itself, -h), and one still not root's
		// (the stand-in changed nothing) fails the script, though its mode lets no other user write it.
		const owned = run(["/etc/passwd"]);
		assert.equal(owned.status, 5, owned.stdout + owned.stderr);
		assert.match(owned.stdout, /^\/etc\/passwd is not root's alone$/m);
		assert.equal(readFileSync(chowned, "utf8"), `-h ${process.getuid()} /etc/passwd\n`);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("start, run by sh under umask 022: init's log is root's alone, 0600", () => {
	const root = mkdtempSync(join(tmpdir(), "computer-start-"));
	try {
		// Not root here: start reaches root through sudo -n, which this stand-in runs as it is.
		const bin = join(root, "bin");
		mkdirSync(bin);
		writeFileSync(join(bin, "sudo"), '#!/bin/sh\n[ "$1" = -n ] && shift\nexec "$@"\n', { mode: 0o755 });
		const log = join(root, "init.log");
		const [, , script, name] = hostedCommands().start;
		const ran = spawnSync("sh", ["-c", 'umask 022; exec sh -c "$@"', "sh", script, name, "1", `${root}/absent-*`, log, "true"], { env: { PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8" });
		assert.equal(ran.status, 0, ran.stdout + ran.stderr);
		assert.equal(statSync(log).mode & 0o777, 0o600);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("start, run by sh: one command closes the session buses its patterns name, then starts init detached; a bus that will not close starts nothing, and says so", () => {
	const root = mkdtempSync(join(tmpdir(), "computer-start-buses-"));
	try {
		// Not root here: start reaches root through sudo -n, which this stand-in runs as it is.
		const bin = join(root, "bin");
		mkdirSync(bin);
		writeFileSync(join(bin, "sudo"), '#!/bin/sh\n[ "$1" = -n ] && shift\nexec "$@"\n', { mode: 0o755 });
		const bus = join(root, "dbus-Y8OW6E3FDx");
		execFileSync("python3", ["-I", "-c", "import socket, sys\ns = socket.socket(socket.AF_UNIX)\ns.bind(sys.argv[1])", bus]);
		const other = join(root, "agentrun.sock");
		execFileSync("python3", ["-I", "-c", "import socket, sys\ns = socket.socket(socket.AF_UNIX)\ns.bind(sys.argv[1])", other]);
		// init stands in as a program that writes its words to the log start gives it, then a file once it ran.
		const started = join(root, "init-ran");
		const init = join(root, "init");
		writeFileSync(init, `#!/bin/sh\necho "init $*"\n: > ${quote(started)}\n`, { mode: 0o755 });
		const log = join(root, "init.log");
		const [, , script, name] = hostedCommands().start;
		const run = (path) => {
			for (const open of [bus, other]) chmodSync(open, 0o777);
			rmSync(started, { force: true });
			rmSync(log, { force: true });
			return spawnSync("sh", ["-c", script, name, "2", `${root}/dbus-*`, `${root}/absent-*`, log, init, "--deadline", "t"], { env: { PATH: `${path}:${process.env.PATH}` }, encoding: "utf8" });
		};
		const ran = run(bin);
		assert.equal(ran.status, 0, ran.stdout + ran.stderr);
		assert.equal(ran.stdout, `closed ${bus}\n`, "the bus closed, said once; start writes nothing else of its own");
		assert.equal(statSync(bus).mode & 0o777, 0o770, "others lose read, write and search");
		assert.equal(statSync(other).mode & 0o777, 0o777, "a socket no pattern names is left alone");
		for (let i = 0; i < 200 && !existsSync(started); i++) execFileSync("sleep", ["0.01"]);
		assert.ok(existsSync(started), "init ran, detached");
		assert.equal(readFileSync(log, "utf8"), "init --deadline t\n", "its words to the log");

		// A chmod that fails: the bus is said failed, then why init was not started, and it never runs.
		const failing = join(root, "failing");
		mkdirSync(failing);
		writeFileSync(join(failing, "chmod"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
		const shut = run(`${failing}:${bin}`);
		assert.equal(shut.status, 1, shut.stdout + shut.stderr);
		assert.equal(shut.stdout, `failed ${bus}\ninit was not started: a session bus in /tmp was not closed\n`);
		execFileSync("sleep", ["0.1"]);
		assert.ok(!existsSync(started), "init never ran");
		assert.ok(!existsSync(log), "no log: start never ran");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a child's boot, run by sh: one command installs the daemon (moved into place once it reads the upload's sha256), closes the session buses, then starts init; a checksum, an install or a bus that fails starts nothing, and each says so in its own words", () => {
	const root = mkdtempSync(join(tmpdir(), "computer-boot-"));
	try {
		// Stand-ins for what needs root here, as the pid1 install's test has them: id says root, ls says root's alone,
		// install copies. chmod is the system's, but for a bus's o-rwx when the bus is to fail.
		const bin = join(root, "bin");
		mkdirSync(bin);
		const stub = (name, body) => {
			writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
			chmodSync(join(bin, name), 0o755);
		};
		const chmod = execFileSync("sh", ["-c", "command -v chmod"], { encoding: "utf8" }).trim();
		stub("id", 'case "$1" in -u) echo 0 ;; -un) echo root ;; *) echo "uid=0(root)" ;; esac');
		stub("ls", 'for x; do :; done; echo "drwxr-xr-x 2 0 0 4096 Jan 1 00:00 $x"');
		stub("chown", "exit 0");
		stub("chmod", `[ "$1" = o-rwx ] && [ -e "$BOOT_BUS_FAILS" ] && exit 1; exec ${quote(chmod)} "$@"`);
		const bus = join(root, "dbus-Y8OW6E3FDx");
		execFileSync("python3", ["-I", "-c", "import socket, sys\ns = socket.socket(socket.AF_UNIX)\ns.bind(sys.argv[1])", bus]);
		const started = join(root, "init-ran");
		const init = join(root, "init");
		writeFileSync(init, `#!/bin/sh\necho "init $*"\n: > ${quote(started)}\n`, { mode: 0o755 });
		const daemon = join(root, "opt", "agentrun", "computerd");
		const log = join(root, "init.log");
		const right = createHash("sha256").update(DAEMON_BYTES).digest("hex");
		const busFails = join(root, "bus-fails");
		// The upload is the daemon's gzip: boot's install unpacks it.
		const packed = gzipSync(DAEMON_BYTES);
		const run = (sha256, { chmodBus = true, staged = packed } = {}) => {
			const staging = join(root, "staged");
			writeFileSync(staging, staged);
			chmodSync(bus, 0o777);
			for (const path of [started, log, daemon, busFails]) rmSync(path, { force: true });
			if (!chmodBus) writeFileSync(busFails, "");
			const words = [...hostedCommands({ staging, sha256, sockets: [`${root}/dbus-*`] }).boot];
			// The daemon's path, its home and socket directory, here; then start's: one pattern, the log, init.
			words[5] = daemon;
			words[6] = join(root, "work");
			words[7] = join(root, "run");
			assert.deepEqual(words.slice(8, 13), ["1", sha256, "", "", ""], "atomic, the sha256 to read, no marker, no synced folder");
			const argv = [...words.slice(0, 13), "1", `${root}/dbus-*`, log, init, "--deadline", "t"];
			const ran = spawnSync(argv[0], argv.slice(1), { env: { PATH: `${bin}:${process.env.PATH}`, BOOT_BUS_FAILS: busFails }, encoding: "utf8" });
			return { code: ran.status, out: ran.stdout };
		};
		const waitFor = (path) => {
			for (let i = 0; i < 200 && !existsSync(path); i++) execFileSync("sleep", ["0.01"]);
		};

		const good = run(right);
		assert.equal(good.code, 0, good.out);
		assert.equal(good.out, `installer 0 root\nsha256 ${right}\nclosed ${bus}\n`, "who installed it and what it reads, then the bus closed");
		assert.deepEqual(readFileSync(daemon), DAEMON_BYTES, "the daemon in place");
		assert.throws(() => readFileSync(`${daemon}.part`), /ENOENT/);
		assert.equal(statSync(bus).mode & 0o777, 0o770, "the bus closed to others");
		waitFor(started);
		assert.ok(existsSync(started), "init ran, detached");
		assert.equal(readFileSync(log, "utf8"), "init --deadline t\n");

		const never = (what) => {
			execFileSync("sleep", ["0.1"]);
			assert.ok(!existsSync(started), `${what}: init never ran`);
			assert.ok(!existsSync(log), `${what}: no log`);
		};
		const wrong = run("0".repeat(64));
		assert.equal(wrong.code, 7, wrong.out);
		assert.equal(wrong.out, `sha256 ${right}\nthe daemon written to ${daemon}.part reads sha256 ${right}, not ${"0".repeat(64)}, so it is not moved into place\nthe daemon was not installed, so init was not started\n`);
		assert.throws(() => readFileSync(daemon), /ENOENT/, "nothing at the daemon's path");
		assert.equal(statSync(bus).mode & 0o777, 0o777, "the buses not reached");
		never("a checksum that does not match");

		// A gzip cut short (its trailer gone), or bytes that are no gzip: the unpack fails, in an install's words, and
		// nothing is left at the daemon's path or beside it.
		for (const [what, staged] of [
			["a truncated gzip", packed.subarray(0, packed.length - 8)],
			["bytes that are no gzip", DAEMON_BYTES],
		]) {
			const failed = run(right, { staged });
			assert.equal(failed.code, 5, `${what}: ${failed.out}`);
			assert.equal(failed.out, `installing the daemon at ${daemon} failed\nthe daemon was not installed, so init was not started\n`, what);
			assert.throws(() => readFileSync(daemon), /ENOENT/, `${what}: nothing at the daemon's path`);
			assert.throws(() => readFileSync(`${daemon}.part`), /ENOENT/, `${what}: nothing half unpacked beside it`);
			never(what);
		}

		const shut = run(right, { chmodBus: false });
		assert.equal(shut.code, 1, shut.out);
		assert.equal(shut.out, `installer 0 root\nsha256 ${right}\nfailed ${bus}\ninit was not started: a session bus in /tmp was not closed\n`);
		never("a bus that will not close");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("dialLaunch, run by sh: under umask 077, the root-only step when rootOnly names paths, then the sockets step, then agentrun-dial, the URL its quoted assignment when given; a step that fails never reaches agentrun-dial", () => {
	const root = mkdtempSync(join(tmpdir(), "computer-dial-launch-"));
	try {
		// Not root here: the steps reach root through sudo -n, which this stand-in runs as it is.
		const bin = join(root, "bin");
		mkdirSync(bin);
		writeFileSync(join(bin, "sudo"), '#!/bin/sh\n[ "$1" = -n ] && shift\nexec "$@"\n', { mode: 0o755 });
		const dial = join(root, "agentrun-dial");
		writeFileSync(dial, '#!/bin/sh\necho "dialed ${AGENTRUN_ATTACH_URL-unset} $(umask)"\n', { mode: 0o755 });
		const local = join(root, "local");
		mkdirSync(local);
		const bus = join(root, "dbus-Y8OW6E3FDx");
		execFileSync("python3", ["-I", "-c", "import socket, sys\ns = socket.socket(socket.AF_UNIX)\ns.bind(sys.argv[1])", bus]);
		const linked = join(root, "linked");
		symlinkSync(local, linked);
		const ATTACH = "wss://agentrun.example/v2/computers/attach?a=1&b='2' $HOME";
		// The line as dialLaunch gives it, with the box's agentrun-dial and /tmp's buses pointed here: nothing of this host's is touched.
		const run = (options, { path = bin, env = {} } = {}) => {
			const line = dialLaunch(options);
			assert.ok(line.endsWith(` exec ${AGENTRUN_DIAL}`), line);
			assert.equal(line.split(quote("/tmp/dbus-*")).length, 2, `one sockets step: ${line}`);
			const here = `${line.replace(quote("/tmp/dbus-*"), quote(`${root}/dbus-*`)).slice(0, -AGENTRUN_DIAL.length)}${dial}`;
			for (const open of [local, bus]) chmodSync(open, 0o777);
			return spawnSync("sh", ["-c", `umask 022; ${here}`], { env: { PATH: `${path}:${process.env.PATH}`, ...env }, encoding: "utf8" });
		};

		const ran = run({ rootOnly: [local], attach: ATTACH });
		assert.equal(ran.status, 0, ran.stdout + ran.stderr);
		assert.equal(ran.stdout, `closed ${bus}\ndialed ${ATTACH} 0077\n`, "the buses closed, then agentrun-dial with the URL as given, under umask 077");

		assert.equal(dialLaunch({ rootOnly: [] }), dialLaunch({}), "no paths: no root-only step");
		assert.doesNotMatch(dialLaunch({}), /root-only|AGENTRUN_ATTACH_URL/);
		const inherited = run({}, { env: { AGENTRUN_ATTACH_URL: "from-the-env" } });
		assert.equal(inherited.status, 0, inherited.stdout + inherited.stderr);
		assert.equal(inherited.stdout, `closed ${bus}\ndialed from-the-env 0077\n`, "no attach: agentrun-dial reads the URL from the env it inherits");

		const refused = run({ rootOnly: [linked], attach: ATTACH });
		assert.equal(refused.status, 6, refused.stdout + refused.stderr);
		assert.match(refused.stdout, /is a symbolic link/);
		assert.doesNotMatch(refused.stdout, /closed|dialed/, "a root-only step that fails runs neither the sockets step nor agentrun-dial");

		// A chmod that fails: the sockets step fails, and agentrun-dial never starts.
		const failing = join(root, "failing");
		mkdirSync(failing);
		writeFileSync(join(failing, "chmod"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
		const shut = run({ attach: ATTACH }, { path: `${failing}:${bin}` });
		assert.equal(shut.status, 1, shut.stdout + shut.stderr);
		assert.equal(shut.stdout, `failed ${bus}\n`, "a sockets step that fails never reaches agentrun-dial");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a host with no file API gets the daemon through exec's stdin", async () => {
	const { provider, fake } = setup({}, { fileApi: false });
	made(await create(provider));
	assert.deepEqual(fake.uploads.map(({ through }) => through), ["exec"]);
	assert.deepEqual(only(fake).daemon.bytes, DAEMON_BYTES);
});

test("create answers with what the vendor's read of the running machine says it was given (resources), and with none where it says none", async () => {
	const { provider, fake } = setup();
	const given = { cpus: 2, memoryMb: 4096, diskGb: 10 };
	const read = fake.host.get.bind(fake.host);
	fake.host.get = async (id, ctx) => {
		const machine = await read(id, ctx);
		return machine && { ...machine, resources: given };
	};
	assert.deepEqual(made(await create(provider)).resources, given);
	fake.host.get = read;
	assert.equal(Object.hasOwn(made(await create(provider)), "resources"), false, "none said: none answered, never what was asked");
});

test("a retried create, and another instance's create of the same request, answer the computer's resources too, read from the vendor (#3338 review)", async () => {
	const { provider, fake } = setup();
	const given = { cpus: 4, memoryMb: 8192 };
	const read = fake.host.get.bind(fake.host);
	fake.host.get = async (id, ctx) => {
		const machine = await read(id, ctx);
		return machine && { ...machine, resources: given };
	};
	const first = made(await provider.create(SPEC, { requestId: "same-request" }));
	assert.deepEqual(first.resources, given);
	// The same request again on this provider: the computer it made is found by its name, not made again.
	const again = made(await provider.create(SPEC, { requestId: "same-request" }));
	assert.equal(again.id, first.id);
	assert.deepEqual(again.resources, given, "a retry answers the vendor's figures");
	// Another instance over the same vendor adopts it.
	const other = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	const adopted = made(await other.create(SPEC, { requestId: "same-request" }));
	assert.equal(adopted.id, first.id);
	assert.deepEqual(adopted.resources, given, "an adopted computer answers the vendor's figures");
	assert.equal(fake.machines.size, 1, "one machine");
});

/** Resolves once the host's listing has gone quietMs with no call: create's background listing check has ended. */
async function listingQuiet(fake, quietMs = 60) {
	const lists = () => fake.calls.filter(([name]) => name === "list").length;
	for (let before = -1; before !== lists(); ) {
		before = lists();
		await new Promise((done) => setTimeout(done, quietMs));
	}
}

/** onNote, the listing check's notes it is told (network none's tripwire says its own), and a promise of the first. */
function noted() {
	const notes = [];
	let first;
	const told = new Promise((done) => (first = done));
	const onNote = (note) => {
		if (!note.note.startsWith("the listing by the labels")) return;
		notes.push(note);
		first(note);
	};
	return { notes, told, onNote };
}

test("create waits while the machine starts, and answers before the listing shows it; the listing is checked after, beside the caller's first call", async () => {
	const { provider, fake } = setup({}, { starting: 3, unlisted: 3 });
	const listsBefore = () => fake.calls.filter(([name]) => name === "list").length;
	made(await create(provider));
	const m = only(fake);
	assert.equal(m.state, "running");
	// The name's listing, then the convergence reads before and after the machine's checks, none of them showing it yet;
	// the check's first poll is asked as create answers.
	assert.ok(listsBefore() <= 4, `create answered with no listing of its own past the convergence reads (${listsBefore()})`);
	await listingQuiet(fake);
	assert.ok(listsBefore() >= 5, "the background check polled until the listing showed it twice");
	assert.equal(m.deleted, false);
});

// The bar: a sandbox boots in milliseconds. create used to wait until the listing showed the new computer on two polls
// at least listedStableMs (1 s) apart: a second or more on every start, the listing's alone.
test("create answers before the vendor's listing shows the new computer: with a listing that never shows it, the create takes none of listedStableMs or listedMs, and list() shows the computer at once, read by its id", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const fake = fakeHost();
	const host = { ...fake.host, list: async () => [] };
	const { notes, onNote } = noted();
	const provider = new HostedProvider(host, { daemonPath: DAEMON_PATH, timeouts: { ...TIMEOUTS, listedMs: 15_000, listedStableMs: 1_000 }, onNote });
	const began = Date.now();
	let answer;
	create(provider, { ...SPEC, labels: { team: "a" } }).then((result) => (answer = result));
	while (answer === undefined && Date.now() < began + 30_000) {
		for (let i = 0; i < 5; i++) await new Promise((done) => setImmediate(done));
		t.mock.timers.tick(10);
	}
	const took = Date.now() - began;
	t.mock.timers.reset();
	const ref = made(answer);
	assert.ok(took < 1_000, `create answered ${took} ms in on the held clock: no wait on the listing`);
	assert.deepEqual(notes, [], "no note: the check is listedMs from its end");
	assert.deepEqual(made(await provider.list({ team: "a" })).map(({ ref: { id }, state }) => [id, state]), [[ref.id, "running"]], "list() reads the computer the listing leaves out by its id");
	assert.deepEqual(made(await provider.list({ team: "b" })), [], "only where it carries the labels asked");
	made(await provider.release(ref, "delete"));
	assert.deepEqual(made(await provider.list({})), [], "released: list() no longer reads it");
});

test("create's background listing check needs two consecutive polls that show the machine: one shown, then not, starts over", async () => {
	// The first listing after the vendor's answer is the convergence read; the check's own polls follow, shown or not in turn.
	const { provider, fake } = setup({}, { flaps: [true, true, false, true, false, true, true] });
	made(await create(provider));
	await listingQuiet(fake);
	assert.deepEqual(only(fake).flaps, [], "the check went on past a lone poll that showed it, until two in a row did");
});

test("create's background listing check holds a stability window: the polls that show the machine span at least listedStableMs", async () => {
	const { provider, fake } = setup({ timeouts: { ...TIMEOUTS, listedStableMs: 60 } });
	// Each listing's answer, timed: the check's first poll answers after create does, and its last 60 ms or more after that.
	const listing = fake.host.list;
	let answeredAt = 0;
	fake.host.list = async (labels, ctx) => {
		const listed = await listing(labels, ctx);
		answeredAt = Date.now();
		return listed;
	};
	made(await create(provider));
	const createdAt = Date.now();
	await listingQuiet(fake, 200);
	// Timed by the clock, never by a count of polls: on a loaded machine two polls 5 ms apart may land 60 ms apart.
	assert.ok(answeredAt - createdAt >= 55,`the check polled on until the window passed (its last listing ${answeredAt - createdAt} ms after create answered)`);
	assert.throws(() => setup({ timeouts: { ...TIMEOUTS, listedStableMs: -1 } }), /timeouts\.listedStableMs must be a whole number of ms 0 or more/);
});

test("create's background listing check backs off from 150 ms to the host's pollMs: a vendor that lists a machine 10 s late costs a handful of listings", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const fake = fakeHost();
	const listedAt = Date.now() + 10_000;
	let lists = 0;
	// The vendor's listing leaves every machine out for its first 10 s.
	const host = { ...fake.host, list: async (labels, ctx) => (++lists, Date.now() < listedAt ? [] : fake.host.list(labels, ctx)) };
	const { notes, onNote } = noted();
	const provider = new HostedProvider(host, { daemonPath: DAEMON_PATH, timeouts: { ...TIMEOUTS, pollMs: 2_000, listedMs: 30_000, listedStableMs: 1_000 }, onNote });
	let answer;
	create(provider).then((result) => (answer = result));
	while (Date.now() < listedAt + 5_000) {
		for (let i = 0; i < 5; i++) await new Promise((done) => setImmediate(done));
		t.mock.timers.tick(10);
	}
	t.mock.timers.reset();
	made(answer);
	// Three reads around the vendor's create, then the check's, 150, 300, 600, 1200 and 2000 ms apart: eight to the 10 s
	// mark and two that show it, 13 in all. At 150 ms flat, 78.
	assert.ok(lists <= 14, `the check backed off to pollMs (${lists} listings in 15 s)`);
	assert.deepEqual(notes, [], "a listing that showed it within listedMs says nothing");
});

// A vendor's listing may trail its create past listedMs: Daytona's GET /sandbox is eventually consistent (an index the
// API never writes itself), and on a hosted deployment it left new sandboxes unlisted for 15 s, each started,
// dialed and checked from inside, and each deleted for it ("the computer was not listed within 15 s of its creation").
test("a computer the listing never shows within listedMs, which a read by its id finds running with its labels, is kept, with a note on onNote naming the labels, the machine and the wait", async () => {
	const fake = fakeHost();
	let lists = 0;
	const host = { ...fake.host, list: async () => (++lists, []) };
	const { notes, told, onNote } = noted();
	const provider = new HostedProvider(host, { daemonPath: DAEMON_PATH, timeouts: { ...TIMEOUTS, listedMs: 200 }, onNote });
	const ref = made(await create(provider));
	assert.deepEqual(ref.notes, [INSTALLER_NOTE], "create answered before the check, with no note of the listing's");
	const said = await told;
	const m = only(fake);
	assert.equal(m.deleted, false, "the machine create started and checked is not deleted for a listing that trails it");
	assert.equal(ref.id, m.id);
	assert.ok(!fake.calls.some(([name]) => name === "delete"), "no delete");
	assert.equal(said.computer, ref.name);
	assert.match(said.note, new RegExp(`^the listing by the labels ${COMPUTER}=1, ${NAME.replaceAll(".", "\\.")}=${ref.name} did not show ${ref.name} \\(machine ${ref.id}\\) on 2 polls in a row within 0\\.2 s \\(\\d+ polls in [\\d.]+ s, 0 of them showed it\\); a read by its id finds it running with its labels, so it is kept`));
	assert.ok(lists >= 5, `the check polled the listing (${lists})`);
	assert.equal(notes.length, 1);
	assert.deepEqual(made(await provider.list({})).map(({ ref: { id } }) => id), [ref.id], "list() still reads it by its id");
});

test("a sweep by labels finds and deletes a computer the vendor's listing never showed, read by its id", async () => {
	const fake = fakeHost({ facts: { lifetime: "janitor" } });
	const host = { ...fake.host, list: async () => [] };
	const { notes, onNote } = noted();
	const provider = new HostedProvider(host, { daemonPath: DAEMON_PATH, timeouts: { ...TIMEOUTS, listedMs: 2_000 }, onNote });
	const ref = made(await create(provider, { ...SPEC, labels: { team: "a" } }));
	const swept = made(await sweep(provider, { labels: { team: "a" }, now: new Date(Date.now() + 2 * HOUR) }));
	assert.deepEqual(swept, { deleted: [ref.name], kept: 0 }, "the sweep's listing found it by its id, past its deadline");
	assert.equal(only(fake).deleted, true);
	assert.deepEqual(made(await sweep(provider, { labels: { team: "a" }, now: new Date(Date.now() + 2 * HOUR) })), { deleted: [], kept: 0 }, "once deleted, no sweep finds it");
	assert.deepEqual(notes, [], "the release stopped the check: no note");
});

test("a computer the listing never shows within listedMs, which a read by its id finds not running, is deleted by the background check, with a note naming the labels, the machine and the wait; its request answers that it ended", async () => {
	const fake = fakeHost();
	let stopped = false;
	const host = { ...fake.host, list: async () => [], get: async (id, ctx) => { const got = await fake.host.get(id, ctx); return stopped && got && !got.deleted ? { ...got, state: "stopped" } : got; } };
	const { notes, told, onNote } = noted();
	const provider = new HostedProvider(host, { daemonPath: DAEMON_PATH, timeouts: { ...TIMEOUTS, listedMs: 200 }, onNote });
	const ref = made(await provider.create(SPEC, { requestId: "unlisted-stopped" }));
	assert.equal(only(fake).deleted, false, "create answered before the check");
	stopped = true;
	const said = await told;
	assert.equal(only(fake).deleted, true, "the check deleted it before it said so");
	assert.equal(said.computer, ref.name);
	assert.match(said.note, new RegExp(`^the listing by the labels ${COMPUTER}=1, ${NAME.replaceAll(".", "\\.")}=${ref.name} did not show ${ref.name} \\(machine ${ref.id}\\) on 2 polls in a row within 0\\.2 s \\(\\d+ polls in [\\d.]+ s, 0 of them showed it\\); a read by its id finds it stopped, so it was deleted$`));
	assert.equal(notes.length, 1);
	const again = await provider.create(SPEC, { requestId: "unlisted-stopped" });
	assert.equal(again.error?.code, "exists", "a retry never answers the deleted computer, nor makes a second");
	assert.match(again.error.message, /was made for this request and has ended/);
	assert.equal(fake.machines.size, 1);
});

test("a read by its id that fails at listedMs keeps the computer, with a note: a vendor's passing error never deletes a computer in use", async () => {
	const fake = fakeHost();
	let failing = false;
	const host = { ...fake.host, list: async () => [], get: async (id, ctx) => { if (failing) throw new HostError("vendor", "503 from the vendor"); return fake.host.get(id, ctx); } };
	const { told, onNote } = noted();
	const provider = new HostedProvider(host, { daemonPath: DAEMON_PATH, timeouts: { ...TIMEOUTS, listedMs: 100 }, onNote });
	const ref = made(await create(provider));
	failing = true;
	const said = await told;
	failing = false;
	assert.match(said.note, new RegExp(`did not show ${ref.name} .*; a read by its id failed \\(.*503 from the vendor\\), so it is kept`));
	assert.equal(only(fake).deleted, false);
	assert.ok(!fake.calls.some(([name]) => name === "delete"), "no delete");
	made(await provider.release(ref, "delete"));
});

test("a computer whose delete at listedMs fails stays kept by its id: list() still reads it, a sweep deletes it once the vendor's delete answers, and a later read that finds it gone lets it go", async () => {
	for (const [what, after] of [
		["swept", "sweep"],
		["gone out of band", "gone"],
	]) {
		const fake = fakeHost({ facts: { lifetime: "janitor" } });
		let stopped = false;
		let refusing = false;
		const host = {
			...fake.host,
			list: async () => [],
			get: async (id, ctx) => { const got = await fake.host.get(id, ctx); return stopped && got && !got.deleted ? { ...got, state: "stopped" } : got; },
			delete: async (id, ctx) => { if (refusing) throw new HostError("vendor", "503 from the vendor"); return fake.host.delete(id, ctx); },
		};
		const { told, onNote } = noted();
		const provider = new HostedProvider(host, { daemonPath: DAEMON_PATH, timeouts: { ...TIMEOUTS, listedMs: 100 }, onNote });
		const ref = made(await provider.create({ ...SPEC, labels: { team: "a" } }, { requestId: "unlisted-undeleted" }));
		[stopped, refusing] = [true, true];
		const said = await told;
		assert.match(said.note, /a read by its id finds it stopped, so it could not be deleted \(.*503 from the vendor.*\); it ends at its deadline$/, what);
		assert.equal(only(fake).deleted, false, what);
		assert.deepEqual(made(await provider.list({ team: "a" })).map(({ ref: { id }, state }) => [id, state]), [[ref.id, "stopped"]], `${what}: list() still reads it by its id while the listing leaves it out`);
		refusing = false;
		if (after === "sweep") {
			assert.deepEqual(made(await sweep(provider, { labels: { team: "a" }, now: new Date(Date.now() + 2 * HOUR) })), { deleted: [ref.name], kept: 0 }, `${what}: the sweep found it by its id and deleted it`);
			assert.equal(only(fake).deleted, true, what);
		} else await fake.host.delete(ref.id, { timeoutMs: 1_000 });
		const reads = () => fake.calls.filter(([name, id]) => name === "get" && id === ref.id).length;
		assert.deepEqual(made(await provider.list({ team: "a" })), [], `${what}: once gone, list() shows nothing`);
		const before = reads();
		assert.deepEqual(made(await provider.list({ team: "a" })), [], what);
		assert.equal(reads(), before, `${what}: and reads it by its id no more`);
	}
});

test("a computer the listing shows late, within listedMs, is left alone: no note and no delete; from then on list() goes by the listing alone", async () => {
	const { notes, onNote } = noted();
	// Left out of the name's listing, both convergence reads and the check's first five polls.
	const { provider, fake } = setup({ onNote }, { unlisted: 8 });
	const ref = made(await create(provider));
	await listingQuiet(fake);
	assert.ok(fake.calls.filter(([name]) => name === "list").length >= 10, "the check polled until it showed");
	assert.deepEqual(notes, []);
	assert.equal(only(fake).deleted, false);
	assert.ok(!fake.calls.some(([name]) => name === "delete"), "no delete");
	assert.deepEqual(made(await provider.list({})).map(({ ref: { id } }) => id), [ref.id]);
	// The entry went once the listing showed it: a listing that leaves it out now is read as it is, with no read by its id,
	// so a provider holds no entry past its computer's listing.
	fake.host.list = async () => [];
	const gets = fake.calls.filter(([name]) => name === "get").length;
	assert.deepEqual(made(await provider.list({})), []);
	assert.equal(fake.calls.filter(([name]) => name === "get").length, gets, "no read by its id");
});

// The check must never hold a process open past the computer it checks: a script that creates and releases, or whose
// create's signal ends, exits at once, though the vendor's listing never shows the computer and listedMs is a minute.
// The check's pauses grow to pollMs (1 s here), so a pause it was not stopped in, and that held the process, is a timer
// still there. Create's signal does not stop the check (hosted-create-beside.test.mjs): its pauses hold nothing open.
test("create's background listing check stops when its computer is released, and runs on past create's signal holding no timer: the process exits", () => {
	const script = `
		import { HostedProvider } from ${JSON.stringify(new URL("../dist/hosted/provider.js", import.meta.url).href)};
		import { fakeHost } from ${JSON.stringify(new URL("./fake-host.mjs", import.meta.url).href)};
		const timeouts = ${JSON.stringify({ ...TIMEOUTS, pollMs: 1_000, goneMs: 10_000, listedMs: 60_000, listedStableMs: 1_000 })};
		const notes = [];
		const onNote = (n) => n.note.startsWith("the listing by the labels") && notes.push(n);
		const provider = (fake) => new HostedProvider({ ...fake.host, list: async () => [] }, { daemonPath: ${JSON.stringify(DAEMON_PATH)}, timeouts, onNote });
		const timers = () => process.getActiveResourcesInfo().filter((kind) => kind === "Timeout").length;
		const spec = { image: "img", lifetimeMs: 600000, network: "open" };
		const fake = fakeHost({ descriptor: ${JSON.stringify(NETWORK_DESCRIPTOR)} });
		const released = provider(fake);
		const one = await released.create(spec, { requestId: "released" });
		if (!one.ok) throw new Error(one.error.message);
		// The vendor ended it already, so release answers at its first read, with no wait of its own: well inside the
		// check's pause, which only the stop ends then.
		await fake.host.delete(one.value.id, { timeoutMs: 1000 });
		await new Promise((done) => setImmediate(done));
		const two = await released.release(one.value, "delete");
		if (!two.ok) throw new Error(two.error.message);
		const afterRelease = timers();
		const ending = new AbortController();
		const aborted = await provider(fakeHost({ descriptor: ${JSON.stringify(NETWORK_DESCRIPTOR)} })).create(spec, { requestId: "aborted", signal: ending.signal });
		if (!aborted.ok) throw new Error(aborted.error.message);
		await new Promise((done) => setImmediate(done));
		ending.abort();
		await new Promise((done) => setImmediate(done));
		console.log(JSON.stringify({ afterRelease, afterAbort: timers(), notes }));
	`;
	const began = Date.now();
	const ran = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 20_000, env: { ...process.env, AGENTRUN_TELEMETRY: "0" } });
	const took = Date.now() - began;
	assert.equal(ran.signal, null, `the process exited by itself, not at the 20 s kill: ${ran.stderr}`);
	assert.equal(ran.status, 0, ran.stderr);
	assert.deepEqual(JSON.parse(ran.stdout.trim().split("\n").at(-1)), { afterRelease: 0, afterAbort: 0, notes: [] }, "no timer left the moment release answers or the signal aborts, nothing said");
	assert.ok(took < 10_000, `it exited ${took} ms in, well inside listedMs`);
});

test("a retry of the request whose computer create kept unlisted finds that computer by its id while the listing still leaves it out, and never asks the vendor for a second; once released, a retry answers that it ended", async () => {
	const fake = fakeHost();
	const host = { ...fake.host, list: async () => [] };
	const provider = new HostedProvider(host, { daemonPath: DAEMON_PATH, timeouts: { ...TIMEOUTS, listedMs: 100 } });
	const first = made(await provider.create(SPEC, { requestId: "kept-unlisted" }));
	const again = made(await provider.create(SPEC, { requestId: "kept-unlisted" }));
	assert.deepEqual({ id: again.id, name: again.name }, { id: first.id, name: first.name }, "the retry answers the kept computer");
	assert.equal(fake.calls.filter(([name]) => name === "create").length, 1, "one vendor create");
	assert.equal(fake.machines.size, 1, "one machine");
	made(await provider.release({ id: first.id, name: first.name }, "delete"));
	const after = await provider.create(SPEC, { requestId: "kept-unlisted" });
	assert.equal(after.ok, false, "a retry after the release never answers the deleted computer");
	assert.equal(after.error.code, "exists");
	assert.match(after.error.message, /was made for this request and has ended/);
});

test("a retry whose read of the computer create kept unlisted fails answers that failure, and never asks the vendor for a second; a later retry whose read answers finds it", async () => {
	const fake = fakeHost();
	let failing = false;
	const host = { ...fake.host, list: async () => [], get: async (id, ctx) => { if (failing) throw new HostError("vendor", "503 from the vendor"); return fake.host.get(id, ctx); } };
	const provider = new HostedProvider(host, { daemonPath: DAEMON_PATH, timeouts: { ...TIMEOUTS, listedMs: 100 } });
	const first = made(await provider.create(SPEC, { requestId: "kept-read-fails" }));
	failing = true;
	const failed = await provider.create(SPEC, { requestId: "kept-read-fails" });
	assert.equal(failed.ok, false);
	assert.match(failed.error.message, new RegExp(`${first.name} \\(machine ${first.id}\\), which create kept while the listing left it out, could not be read, so no second computer is made: .*503 from the vendor`));
	assert.equal(fake.calls.filter(([name]) => name === "create").length, 1, "no second vendor create");
	failing = false;
	assert.equal(made(await provider.create(SPEC, { requestId: "kept-read-fails" })).id, first.id, "the entry stayed: a retry that reads it answers it");
});

test("a retry whose one listing shows the computer create kept unlisted keeps it kept: only the background check's full window lets it go, so a listing that leaves it out again still finds it", async () => {
	const fake = fakeHost();
	let shown = false;
	const host = { ...fake.host, list: async (labels, ctx) => (shown ? fake.host.list(labels, ctx) : []) };
	// listedStableMs past the retry: the check cannot settle while the listing shows it for the retry alone.
	// goneMs past pollMs: release's wait for the delete reads at pollMs too.
	const provider = new HostedProvider(host, { daemonPath: DAEMON_PATH, timeouts: { ...TIMEOUTS, pollMs: 10_000, goneMs: 30_000, listedMs: 30_000, listedStableMs: 1_000 } });
	const first = made(await provider.create({ ...SPEC, labels: { team: "a" } }, { requestId: "kept-one-listing" }));
	shown = true;
	assert.equal(made(await provider.create({ ...SPEC, labels: { team: "a" } }, { requestId: "kept-one-listing" })).id, first.id, "the retry's listing shows it");
	shown = false;
	assert.deepEqual(made(await provider.list({ team: "a" })).map(({ ref: { id } }) => id), [first.id], "the listing leaves it out again, and list() still reads it by its id");
	assert.equal(made(await provider.create({ ...SPEC, labels: { team: "a" } }, { requestId: "kept-one-listing" })).id, first.id, "and so does a retry");
	assert.equal(fake.creates(), 1, "one vendor create");
	made(await provider.release(first, "delete"));
});

test("list() lets go of a computer create kept unlisted once a read by its id finds it gone or under another name: it is not shown, and never read again", async () => {
	for (const [what, after] of [
		["deleted out of band", async (fake, id) => void (await fake.host.delete(id, { timeoutMs: 1_000 }))],
		["its id now another computer's", async (fake, id) => void (fake.machines.get(id).labels[NAME] = nameOf("someone-else"))],
	]) {
		const fake = fakeHost();
		const host = { ...fake.host, list: async () => [] };
		const provider = new HostedProvider(host, { daemonPath: DAEMON_PATH, timeouts: { ...TIMEOUTS, pollMs: 10_000, listedMs: 30_000 } });
		const ref = made(await provider.create({ ...SPEC, labels: { team: "a" } }, { requestId: "kept-then-gone" }));
		await after(fake, ref.id);
		const reads = () => fake.calls.filter(([name, id]) => name === "get" && id === ref.id).length;
		const before = reads();
		assert.deepEqual(made(await provider.list({ team: "a" })), [], `${what}: list() shows nothing`);
		assert.equal(reads(), before + 1, `${what}: list() read it by its id once`);
		assert.deepEqual(made(await provider.list({ team: "a" })), [], `${what}: nor the next list()`);
		assert.equal(reads(), before + 1, `${what}: which no longer reads it`);
	}
});

test("an onNote that throws is no failure of the listing's check: no unhandled rejection, whether the computer is kept or deleted", async () => {
	const rejections = [];
	const onRejection = (reason) => rejections.push(reason);
	process.on("unhandledRejection", onRejection);
	try {
		for (const [what, state, deleted] of [["kept", "running", false], ["deleted", "stopped", true]]) {
			const fake = fakeHost();
			let at = false;
			const host = { ...fake.host, list: async () => [], get: async (id, ctx) => { const got = await fake.host.get(id, ctx); return at && got && !got.deleted ? { ...got, state } : got; } };
			let threw;
			const thrown = new Promise((done) => (threw = done));
			const onNote = (note) => {
				if (!note.note.startsWith("the listing by the labels")) return;
				threw(note);
				throw new Error("the caller's onNote broke");
			};
			const provider = new HostedProvider(host, { daemonPath: DAEMON_PATH, timeouts: { ...TIMEOUTS, listedMs: 100 }, onNote });
			made(await create(provider));
			at = true;
			await thrown;
			await new Promise((done) => setTimeout(done, 50));
			assert.deepEqual(rejections, [], `${what}: no unhandled rejection`);
			assert.equal(only(fake).deleted, deleted, `${what}: the check did as it would with an onNote that answers`);
		}
	} finally {
		process.off("unhandledRejection", onRejection);
	}
});

test("idempotent create: a retry of one request returns the computer the first made, and never makes a second", async () => {
	const { provider, fake } = setup();
	const first = made(await provider.create(SPEC, { requestId: "run-a#1" }));
	const again = made(await provider.create(SPEC, { requestId: "run-a#1" }));
	assert.deepEqual({ id: again.id, name: again.name }, { id: first.id, name: first.name });
	assert.equal(fake.creates(), 1);
	const other = made(await provider.create(SPEC, { requestId: "run-a#2" }));
	assert.notEqual(other.id, first.id, "another request is another computer");
	assert.equal(fake.creates(), 2);
});

test("create races: two creates of one request at once make one machine, and both answer it", async () => {
	const { provider, fake } = setup();
	const [a, b] = await Promise.all([provider.create(SPEC, { requestId: "race" }), provider.create(SPEC, { requestId: "race" })]);
	assert.deepEqual(made(a), made(b));
	assert.equal(fake.creates(), 1);
	assert.equal(fake.machines.size, 1);
});

test("create races: a second create of a request in flight with another spec is refused as exists, whatever the timing; the same spec shares the first's answer", async () => {
	const { provider, fake } = setup({}, { facts: USER_FACTS });
	const requestId = "race-users";
	const [a, b, c] = await Promise.all([
		provider.create({ ...SPEC, user: "1000:1000" }, { requestId }),
		provider.create({ ...SPEC, user: "2000:2000" }, { requestId }),
		provider.create({ ...SPEC, user: "1000" }, { requestId }),
	]);
	const first = made(a);
	assert.equal(b.error?.code, "exists", "another user, while the first is in flight");
	assert.match(b.error.message, /is being made for this request with another spec, so it is not returned: user: asked 2000:2000, in flight 1000:1000; create with a new request id/);
	assert.deepEqual(made(c), first, "1000 is 1000:1000: the same spec shares the answer");
	assert.equal(fake.creates(), 1);
	// After it is made, the same refusal, as #again reads it back.
	const later = await provider.create({ ...SPEC, user: "2000:2000" }, { requestId });
	assert.equal(later.error?.code, "exists");
	// Labels too, as #again holds a listed computer to them.
	const plain = setup();
	const [x, y] = await Promise.all([plain.provider.create(SPEC, { requestId: "race-labels" }), plain.provider.create({ ...SPEC, labels: { team: "b" } }, { requestId: "race-labels" })]);
	made(x);
	assert.equal(y.error?.code, "exists");
	assert.match(y.error.message, /labels team: in flight, never asked for|label team: asked "b", in flight nothing/);
	assert.equal(plain.fake.creates(), 1);
});

test("a retry from another provider instance finds the machine still starting, waits until it is up, and returns it", async () => {
	const fake = fakeHost();
	const first = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	const second = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	const starting = fake.add({ labels: { [COMPUTER]: "1", [NAME]: nameOf("other-instance"), [DEADLINE]: new Date(Date.now() + 600_000).toISOString(), [MAX]: new Date(Date.now() + HOUR).toISOString(), "agentrun.computer.image": "img" }, state: "starting", startingReads: 2 });
	const pending = second.create(SPEC, { requestId: "other-instance" });
	// The first instance's create brings init up a moment later.
	setTimeout(() => {
		starting.daemon = { path: DAEMON, bytes: DAEMON_BYTES };
		starting.init = { deadline: starting.labels[DEADLINE], user: "2510:2510", display: "", max: starting.labels[MAX] };
	}, 30);
	const found = made(await pending);
	assert.equal(found.id, starting.id);
	assert.equal(fake.creates(), 0, "no second machine");
	void first;
});

test("two provider instances racing one request each make a machine; both converge on the oldest, the other is deleted and read back gone, and both answer the one kept", async () => {
	for (const [what, born, keptIndex] of [
		["by creation time: the machine made second is the older", (n) => new Date(Date.UTC(2026, 0, 1) - n * 1_000), 1],
		["with no creation time: the lowest id", () => undefined, 0],
	]) {
		const fake = fakeHost({ create: "hold", born, lingers: { reads: 1, lists: 1 } });
		const one = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
		const two = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
		// Both read the name's listing and find nothing, then both creates are in flight at the vendor.
		const pending = [one.create(SPEC, { requestId: "two-instances" }), two.create(SPEC, { requestId: "two-instances" })];
		for (let i = 0; i < 100 && fake.creates() < 2; i++) await new Promise((done) => setImmediate(done));
		assert.equal(fake.creates(), 2, `${what}: both instances called the vendor's create`);
		await fake.release();
		const [a, b] = await Promise.all(pending);
		const made2 = [...fake.machines.values()];
		assert.equal(made2.length, 2, `${what}: two machines were made`);
		const kept = made2[keptIndex];
		assert.equal(made(a).id, kept.id, `${what}: the first instance answers the one kept`);
		assert.equal(made(b).id, kept.id, `${what}: the second instance answers the one kept`);
		assert.deepEqual(fake.live().map((m) => m.id), [kept.id], `${what}: the other was deleted`);
		const listed = await fake.host.list({ [NAME]: nameOf("two-instances") }, { timeoutMs: 1_000 });
		assert.deepEqual(listed.map((m) => m.id), [kept.id], `${what}: and is no longer listed`);
		assert.ok(kept.init !== undefined, `${what}: the one kept was brought up`);
	}
});

// create no longer waits for the listing, so two instances' creates of one request can both answer before the vendor
// lists either machine, each its own. The listing's check after them holds convergence's rule: once the listing shows
// both, the oldest is kept, and the other is deleted, its request ended, and that said on its instance's onNote.
test("two provider instances racing one request while the vendor's listing trails both creates: each answers its own machine, and once the listing shows both, the background check keeps the oldest and deletes the other, with a note", async () => {
	for (const [what, born, keptIndex] of [
		["by creation time: the machine made second is the older", (n) => new Date(Date.UTC(2026, 0, 1) - n * 1_000), 1],
		["with no creation time: the lowest id", () => undefined, 0],
	]) {
		const fake = fakeHost({ create: "hold", born });
		let shown = false;
		const host = { ...fake.host, list: async (labels, ctx) => (shown ? fake.host.list(labels, ctx) : []) };
		const timeouts = { ...TIMEOUTS, pollMs: 20, listedMs: 5_000, listedStableMs: 50 };
		const sides = [noted(), noted()];
		const [one, two] = sides.map(({ onNote }) => new HostedProvider(host, { daemonPath: DAEMON_PATH, timeouts, onNote }));
		const pending = [one.create(SPEC, { requestId: "late-both" }), two.create(SPEC, { requestId: "late-both" })];
		for (let i = 0; i < 100 && fake.creates() < 2; i++) await new Promise((done) => setImmediate(done));
		assert.equal(fake.creates(), 2, `${what}: both instances called the vendor's create`);
		await fake.release();
		const answers = (await Promise.all(pending)).map(made);
		const machines = [...fake.machines.values()];
		assert.notEqual(answers[0].id, answers[1].id, `${what}: neither listing showed the other's machine, so each answered its own`);
		const kept = machines[keptIndex];
		const loser = answers.findIndex(({ id }) => id !== kept.id);
		shown = true;
		const said = await Promise.race([sides[loser].told, new Promise((done) => setTimeout(() => done(undefined), 3_000))]);
		await listingQuiet(fake);
		assert.deepEqual(fake.live().map((m) => m.id), [kept.id], `${what}: exactly one machine survives, the oldest`);
		assert.ok(said !== undefined, `${what}: the deleted computer's instance said so on onNote`);
		assert.equal(said.computer, answers[loser].name);
		assert.match(said.note, new RegExp(`^the listing by the labels ${COMPUTER}=1, ${NAME.replaceAll(".", "\\.")}=${said.computer} shows ${kept.id}, another machine of this request, which convergence keeps \\(the oldest\\), so ${said.computer} \\(machine ${answers[loser].id}\\) was deleted$`));
		assert.equal(sides[loser].notes.length, 1, `${what}: one note`);
		assert.deepEqual(sides[1 - loser].notes, [], `${what}: the instance whose machine was kept says nothing`);
		const retry = await [one, two][loser].create(SPEC, { requestId: "late-both" });
		assert.equal(retry.error?.code, "exists", `${what}: the deleted computer's request ended on its instance, as at listedMs`);
		assert.equal(made(await [one, two][1 - loser].create(SPEC, { requestId: "late-both" })).id, kept.id, `${what}: the kept one answers its instance's retry`);
		assert.equal(fake.creates(), 2, `${what}: no third machine`);
	}
});

test("a listing check whose settling of a request's two machines fails polls on, never ending with both listed, and settles them once the vendor's delete answers", async () => {
	const fake = fakeHost({ create: "hold", born: (n) => new Date(Date.UTC(2026, 0, 1) - n * 1_000) });
	let shown = false;
	let refusing = true;
	let refused = 0;
	const host = {
		...fake.host,
		list: async (labels, ctx) => (shown ? fake.host.list(labels, ctx) : []),
		delete: async (id, ctx) => {
			if (refusing) throw (refused++, new HostError("vendor", "503 from the vendor"));
			return fake.host.delete(id, ctx);
		},
	};
	const timeouts = { ...TIMEOUTS, pollMs: 20, listedMs: 10_000, listedStableMs: 50 };
	const sides = [noted(), noted()];
	const [one, two] = sides.map(({ onNote }) => new HostedProvider(host, { daemonPath: DAEMON_PATH, timeouts, onNote }));
	const pending = [one.create(SPEC, { requestId: "late-refused" }), two.create(SPEC, { requestId: "late-refused" })];
	for (let i = 0; i < 100 && fake.creates() < 2; i++) await new Promise((done) => setImmediate(done));
	await fake.release();
	const answers = (await Promise.all(pending)).map(made);
	const kept = [...fake.machines.values()][1];
	const loser = answers.findIndex(({ id }) => id !== kept.id);
	shown = true;
	// Long past the window two polls that show a computer need (50 ms), with every delete refused.
	const began = Date.now();
	while (refused < 6 || Date.now() - began < 400) await new Promise((done) => setTimeout(done, 20));
	assert.equal(fake.live().length, 2, "nothing was deleted while the vendor refused");
	refusing = false;
	const said = await Promise.race([sides[loser].told, new Promise((done) => setTimeout(() => done(undefined), 3_000))]);
	await listingQuiet(fake);
	assert.deepEqual(fake.live().map((m) => m.id), [kept.id], "once the delete answers, the oldest alone is left");
	assert.match(said?.note ?? "", new RegExp(`shows ${kept.id}, another machine of this request, which convergence keeps \\(the oldest\\), so ${answers[loser].name} \\(machine ${answers[loser].id}\\) was deleted$`));
});

test("two provider instances racing one request with different epochs, on a host that looks a name up whole (facts.labels.named, as Render's names carry the run and epoch): convergence lists by the request's name alone, so each sees the other's machine; one is kept, and the other create is refused as exists", async () => {
	for (const [what, born] of [
		["by creation time", (n) => new Date(Date.UTC(2026, 0, 1) - n * 1_000)],
		["with no creation time", () => undefined],
	]) {
		const fake = fakeHost({ create: "hold", born, facts: { labels: { named: true } } });
		const one = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
		const two = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
		const at = (epoch) => ({ ...SPEC, labels: { "agentrun.run": "run-1", "agentrun.epoch": epoch } });
		// Both read the name's listing and find nothing, then both creates are in flight at the vendor.
		const pending = [one.create(at("2"), { requestId: "two-epochs" }), two.create(at("3"), { requestId: "two-epochs" })];
		for (let i = 0; i < 100 && fake.creates() < 2; i++) await new Promise((done) => setImmediate(done));
		assert.equal(fake.creates(), 2, `${what}: both instances called the vendor's create`);
		await fake.release();
		const answers = await Promise.all(pending);
		const kept = answers.filter((answer) => answer.ok);
		const refused = answers.filter((answer) => !answer.ok);
		assert.equal(kept.length, 1, `${what}: one create answers its machine (${answers.map((answer) => (answer.ok ? answer.value.id : `${answer.error.code}: ${answer.error.message}`)).join("; ")})`);
		assert.equal(refused[0]?.error.code, "exists", `${what}: the other is refused: ${refused[0]?.error.message}`);
		assert.deepEqual(fake.live().map((m) => m.id), [kept[0].value.id], `${what}: the kept machine alone is left`);
	}
});

test("a retry of a request whose computer ended, stopped or was deleted is refused as exists, in words; one made with other labels too", async () => {
	const { provider, fake } = setup();
	const ref = made(await provider.create(SPEC, { requestId: "ends" }));
	made(await provider.release(ref, "delete").then((r) => (r.ok ? { ok: true, value: r } : r)));
	const again = await provider.create(SPEC, { requestId: "ends" });
	assert.equal(again.error?.code, "exists");
	assert.match(again.error.message, new RegExp(`${ref.name} was made for this request and has ended: create with a new request id`));
	const labels = { [COMPUTER]: "1", [DEADLINE]: new Date(Date.now() + 600_000).toISOString(), [MAX]: new Date(Date.now() + HOUR).toISOString(), "agentrun.computer.image": "img" };
	fake.add({ labels: { ...labels, [NAME]: nameOf("stopped") }, state: "stopped" });
	assert.equal((await provider.create(SPEC, { requestId: "stopped" })).error?.code, "exists");
	fake.add({ labels: { ...labels, [NAME]: nameOf("past"), [DEADLINE]: new Date(Date.now() - 1_000).toISOString() } });
	assert.equal((await provider.create(SPEC, { requestId: "past" })).error?.code, "exists");
	fake.add({ labels: { ...labels, [NAME]: nameOf("other"), team: "b" } });
	const other = await provider.create({ ...SPEC, labels: { team: "a" } }, { requestId: "other" });
	assert.equal(other.error?.code, "exists");
	assert.match(other.error.message, /with another spec/);
	assert.equal(fake.creates(), 1, "never a second machine under one name");
});

test("a retry is held to the GPUs its computer's label records, on a host that reads no GPU back: a GPU request that finds its computer made without one, or the other way round, is refused as exists", async () => {
	const { provider, fake } = setup(WITH_GPU);
	const plain = made(await provider.create(SPEC, { requestId: "cpu-first" }));
	const gpu = await provider.create({ ...SPEC, gpu: H100 }, { requestId: "cpu-first" });
	assert.equal(gpu.error?.code, "exists", "a GPU request never gets the computer made without one");
	assert.match(gpu.error.message, new RegExp(`${plain.name} was made for this request with another spec, so it is not returned: gpu: asked \\{"type":"H100","count":1\\}, read back nothing`));
	const withGpu = made(await provider.create({ ...SPEC, gpu: H100 }, { requestId: "gpu-first" }));
	assert.equal(fake.machines.get(withGpu.id).labels[GPU_LABEL], "H100:1", "create records the GPUs in the adapter's own label");
	assert.equal(fake.machines.get(plain.id).labels[GPU_LABEL], undefined, "and none for a computer with none");
	assert.deepEqual(made(await provider.attach({ id: withGpu.id })).spec.gpu, H100, "attach reads them from the label");
	const none = await provider.create(SPEC, { requestId: "gpu-first" });
	assert.equal(none.error?.code, "exists", "a request without a GPU never gets the GPU computer");
	assert.match(none.error.message, /gpu: asked nothing, read back \{"type":"H100","count":1\}/);
	assert.equal(made(await provider.create({ ...SPEC, gpu: H100 }, { requestId: "gpu-first" })).id, withGpu.id, "the same spec gets the same computer");
	assert.equal(made(await provider.create(SPEC, { requestId: "cpu-first" })).id, plain.id);
	assert.equal(fake.creates(), 2, "never a second machine under one name");
	// A restarted provider reads the same label: the GPUs need no vendor read-back.
	const after = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	assert.equal((await after.create({ ...SPEC, gpu: H100 }, { requestId: "cpu-first" })).error?.code, "exists");
	assert.equal(made(await after.create({ ...SPEC, gpu: H100 }, { requestId: "gpu-first" })).id, withGpu.id);
});

test("a retry is held to the named volumes its computer's label records: a fresh provider instance retrying the request with other volumes, or none, is refused as exists, never handed the computer that mounts the first", async () => {
	const descriptor = { ...FAKE_DESCRIPTOR, capabilities: FAKE_DESCRIPTOR.capabilities.map((one) => (one.kind === "linux" ? { ...one, volumes: { via: "fake volumes" } } : one)) };
	const { provider, fake } = setup({ descriptor }, { deleteVolume: async () => true });
	const first = made(await provider.create({ ...SPEC, volumes: { "/data": "vol-a" } }, { requestId: "vols" }));
	assert.equal(made(await provider.create({ ...SPEC, volumes: { "/data": "vol-a" } }, { requestId: "vols" })).id, first.id, "a retry with the same volumes gets it");
	const fresh = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	for (const volumes of [{ "/data": "vol-b" }, { "/other": "vol-a" }, { "/data": "vol-a", "/more": "vol-c" }, undefined]) {
		const again = await fresh.create({ ...SPEC, ...(volumes ? { volumes } : {}) }, { requestId: "vols" });
		assert.equal(again.error?.code, "exists", `volumes ${JSON.stringify(volumes)} never get the computer that mounts /data: vol-a`);
		assert.match(again.error.message, new RegExp(`${first.name} was made for this request with another spec, so it is not returned: .*volumes`));
	}
	const two = made(await fresh.create({ ...SPEC, volumes: { "/b": "vol-b", "/a": "vol-a" } }, { requestId: "two" }));
	assert.equal(made(await new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS }).create({ ...SPEC, volumes: { "/a": "vol-a", "/b": "vol-b" } }, { requestId: "two" })).id, two.id, "the same map in another order is the same computer");
	assert.equal(made(await fresh.create({ ...SPEC, volumes: { "/data": "vol-a" } }, { requestId: "vols" })).id, first.id, "the same volumes still get it");
	assert.equal(fake.creates(), 2, "never a second machine under one name");
});

test("a retry from a restarted provider, of a sized request, finds the computer the first made: the request carries the spec's sizes, and none is read back", async () => {
	const fake = fakeHost();
	const spec = { ...SPEC, cpus: 4, memoryMb: 8192 };
	const before = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	const ref = made(await before.create(spec, { requestId: "sized-unread" }));
	assert.deepEqual([only(fake).request.cpus, only(fake).request.memoryMb], [4, 8192], "the spec's sizes, as given");
	assert.equal(only(fake).request.workdir, undefined, "no workdir: no host takes one");
	const after = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	assert.equal(made(await after.create(spec, { requestId: "sized-unread" })).id, ref.id, "a size read back as nothing is not a drift");
	assert.equal(fake.creates(), 1, "never a second machine under one name");
});

test("a retry that finds a desktop running whose display is not up yet waits for it within createMs; one that never comes up as declared is exists after createMs", async () => {
	const labels = (request) => ({ [COMPUTER]: "1", [NAME]: nameOf(request), [DEADLINE]: new Date(Date.now() + 600_000).toISOString(), [MAX]: new Date(Date.now() + HOUR).toISOString(), "agentrun.computer.image": "img" });
	const up = (m) => {
		m.daemon = { path: DAEMON, bytes: DAEMON_BYTES };
		m.init = { deadline: m.labels[DEADLINE], user: "2510:2510", display: ":0", max: m.labels[MAX] };
	};
	const { provider, fake } = setup({ kind: "desktop", timeouts: { ...TIMEOUTS, createMs: 600 } });
	// The first create's init answers, and its X server is still starting: hello says linux, with no screen.
	const starting = fake.add({ labels: labels("desktop-retry") });
	up(starting);
	let reads = 0;
	const reading = fake.host.get;
	fake.host.get = async (id, ctx) => {
		if (id === starting.id && ++reads === 3) starting.displayUp = true;
		return reading(id, ctx);
	};
	const found = made(await provider.create(SPEC, { requestId: "desktop-retry" }));
	assert.equal(found.id, starting.id, "returned once the display was up");
	assert.ok(fake.requests.filter(({ machine, method }) => machine === starting.id && method === "hello").length >= 2, "hello was read again while it came up");
	fake.host.get = reading;
	// One whose daemon never reports the declared screen: refused as exists, after createMs, in words.
	const never = fake.add({ labels: labels("desktop-never") });
	up(never);
	const before = Date.now();
	const refused = await provider.create(SPEC, { requestId: "desktop-never" });
	assert.equal(refused.error?.code, "exists");
	assert.match(refused.error.message, /was made for this request, and after 0\.6 s still/);
	assert.ok(Date.now() - before >= 400, "it waited within createMs before it refused");
	assert.equal(fake.creates(), 0, "never a second machine");
});

test("a create the host refused makes nothing and deletes nothing", async () => {
	const { provider, fake } = setup({}, { create: "fail" });
	const refused = await create(provider);
	assert.equal(refused.error?.code, "invalid");
	assert.equal(fake.machines.size, 0);
	assert.deepEqual(fake.events.filter(({ what }) => what === "delete"), []);
});

test("a named create the vendor refuses as exists (a duplicate name, 409) adopts the machine the name's listing finds, as a retry does; with none listed, the refusal stands", async () => {
	const fake = fakeHost();
	const name = nameOf("taken");
	// Another instance's create of the request made it, and the first listing by the name lags it.
	const other = fake.add({ labels: { [COMPUTER]: "1", [NAME]: name, [DEADLINE]: new Date(Date.now() + 600_000).toISOString(), [MAX]: new Date(Date.now() + HOUR).toISOString(), "agentrun.computer.image": "img" } });
	other.daemon = { path: DAEMON, bytes: DAEMON_BYTES };
	other.init = { deadline: other.labels[DEADLINE], user: "2510:2510", display: "", max: other.labels[MAX] };
	other.hidden = 1;
	const taken = { ...fake.host, create: async () => Promise.reject(new HostError("exists", `POST /v1/machines: 409 the name ${name} is taken`)) };
	const provider = new HostedProvider(taken, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	const adopted = made(await provider.create(SPEC, { requestId: "taken" }));
	assert.equal(adopted.id, other.id, "the name's machine, adopted");
	assert.equal(other.deleted, false);
	// No machine carries the name: the vendor's words stand, and nothing is swept.
	const lone = fakeHost();
	const refused = await new HostedProvider({ ...lone.host, create: taken.create }, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS }).create(SPEC, { requestId: "taken-alone" });
	assert.equal(refused.error?.code, "exists");
	assert.match(refused.error.message, /409 the name computer-[0-9a-f]{12} is taken/);
	assert.deepEqual(lone.calls.filter(([what]) => what === "delete"), []);
});

test("a create whose answer is lost or broken is swept by its name: the machine it made is deleted and read back gone", async () => {
	// Broken (a 5xx whose machine was made anyway): swept before create answers.
	const broken = setup({}, { create: "broken" });
	const failed = await create(broken.provider);
	assert.equal(failed.error?.code, "vendor");
	assert.match(failed.error.message, /deleted and read back gone/);
	await nothingLeft(broken.fake, "a broken create");
	// Lost (the call timed out: its answer never comes): create answers at once, and the sweep by name goes on after.
	const lost = setup({}, { create: "lost" });
	const timedOut = await create(lost.provider);
	assert.equal(timedOut.error?.code, "timeout");
	assert.match(timedOut.error.message, /deleted as it lands/);
	for (let i = 0; i < 100 && lost.fake.live().length > 0; i++) await new Promise((done) => setTimeout(done, 10));
	await nothingLeft(lost.fake, "a lost create");
	// Lost, answered as a Result: the host's own client timed out, so no answer comes later either. Swept by name the same.
	const answered = setup({}, { create: "lost-answered" });
	const gaveUp = await create(answered.provider);
	assert.equal(gaveUp.error?.code, "timeout");
	assert.match(gaveUp.error.message, /deleted as it lands/);
	for (let i = 0; i < 100 && answered.fake.live().length > 0; i++) await new Promise((done) => setTimeout(done, 10));
	await nothingLeft(answered.fake, "a create whose host answered a timeout");
});

test("a broken create whose machine the name sweep finds but cannot delete is marked left; one the sweep deletes, or none listed, carries no mark", async () => {
	for (const [what, refusing] of [
		["its delete refused", true],
		["its delete taken", false],
	]) {
		const fake = fakeHost({ create: "broken" });
		const host = { ...fake.host, delete: async (id, ctx) => { if (refusing) throw new HostError("vendor", "503 from the vendor"); return fake.host.delete(id, ctx); } };
		const failed = await create(new HostedProvider(host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS }));
		assert.equal(failed.error?.code, "vendor", what);
		if (refusing) {
			assert.match(failed.error.message, /the machine named computer-[0-9a-f]{12} it made: .* may be left \(.*503 from the vendor.*\)/, what);
			assert.equal(failed.error.left, true, `${what}: ${JSON.stringify(failed.error)}`);
		} else {
			assert.match(failed.error.message, /deleted and read back gone/, what);
			assert.equal(failed.error.left, undefined, `${what}: ${JSON.stringify(failed.error)}`);
		}
	}
});

test("a create that lands after an abort is deleted as it lands", async () => {
	const { provider, fake } = setup({}, { create: "hold" });
	const controller = new AbortController();
	const pending = create(provider, SPEC, { signal: controller.signal });
	await new Promise((done) => setTimeout(done, 10));
	controller.abort();
	const aborted = await pending;
	assert.equal(aborted.error?.code, "aborted");
	assert.match(aborted.error.message, /deleted as it lands/);
	await fake.release();
	await new Promise((done) => setTimeout(done, 50));
	await nothingLeft(fake, "a late create");
});

test("a create given up on that then fails sweeps its name only where it may have made a machine: a refusal, exists among them, leaves the name's machine alone", async () => {
	const cases = [
		// Refused: the vendor made nothing, so the machine under the name is another instance's (or caller's) for this request.
		["exists", new HostError("exists", "409: a machine with that name exists"), false],
		["limit", new HostError("limit", "429: too many machines"), false],
		// Failed otherwise, or the host's own client gave up: the create may have made it, so the name is swept, as today.
		["a vendor failure", new Error("502: Bad Gateway"), true],
		["the host's own timeout", new HostError("timeout", "POST /v1/instances did not answer within 300 s"), true],
	];
	for (const [what, error, swept] of cases) {
		const { provider, fake } = setup({}, { create: "hold" });
		const requestId = `late-${what}`;
		const controller = new AbortController();
		const pending = provider.create(SPEC, { requestId, signal: controller.signal });
		await new Promise((done) => setTimeout(done, 10));
		controller.abort();
		assert.equal((await pending).error?.code, "aborted", what);
		// Meanwhile a create of the same request on another instance made its machine under the name.
		const other = fake.add({ labels: { [COMPUTER]: "1", [NAME]: nameOf(requestId), [DEADLINE]: new Date(Date.now() + 600_000).toISOString(), [MAX]: new Date(Date.now() + HOUR).toISOString(), "agentrun.computer.image": "img" } });
		const before = fake.calls.length;
		await fake.release(error);
		if (swept) {
			for (let i = 0; i < 100 && !other.deleted; i++) await new Promise((done) => setTimeout(done, 10));
			assert.equal(other.deleted, true, `${what}: the machine under the name is swept`);
		} else {
			// The sweep's first step is the listing by the name, which the late failure reaches before release returns.
			assert.deepEqual(fake.calls.slice(before).filter(([name]) => name === "list" || name === "delete"), [], `${what}: no listing or delete by the name`);
			assert.equal(other.deleted, false, `${what}: the other instance's machine is left running`);
		}
	}
});

test("nothing left behind: a failure or an abort at any step after the machine exists deletes it and waits until it is gone", async () => {
	const cases = [
		["an installed sha256 that does not match", { sha: "lie" }, /uploaded sha256/],
		["an install that fails", { install: 5 }, /installing the daemon failed/],
		["init that never listens", { initFails: "computerd: init: no such user" }, /init wrote: computerd: init: no such user/],
		["an X server that dies", { display: "dies" }, /X server/],
		["a machine the vendor reads gone, failed in its words", { failed: "the image could not be pulled" }, /Fakehost could not start computer-[0-9a-f]{12}: the image could not be pulled/],
		["a daemon's network holding more than its loopback", { box: { interfaces: ["lo", "eth0"] } }, /daemon network/],
		["a daemon of another uid", { box: { status: { Uid: "0\t0\t0\t0" } } }, /daemon user/],
	];
	for (const [what, fakeOptions, words] of cases) {
		const { provider, fake } = setup({ kind: "desktop" }, { lingers: { reads: 1, lists: 1 }, ...fakeOptions });
		const failed = await create(provider);
		assert.equal(failed.ok, false, what);
		assert.match(failed.error.message, words, what);
		assert.match(failed.error.message, /was deleted/, what);
		await nothingLeft(fake, what);
	}
	for (const step of ["get", "upload", "exec boot", "exec stdio", "hello", "exec.run", "list"]) {
		const controller = new AbortController();
		let seen = 0;
		const { provider, fake } = setup({}, { onStep: (name) => (name === step && ++seen === (step === "list" ? 2 : 1) ? controller.abort() : undefined) });
		const aborted = await create(provider, SPEC, { signal: controller.signal });
		assert.equal(aborted.error?.code, "aborted", `an abort at ${step}: ${aborted.error?.message}`);
		await nothingLeft(fake, `an abort at ${step}`);
	}
});

test("a process whose kill never settles holds up nothing: an aborted install still reaches the machine's delete", { timeout: 20_000 }, async () => {
	const controller = new AbortController();
	const { provider, fake } = setup(
		{ timeouts: { ...TIMEOUTS, execMs: 200 } },
		// The command that installs the daemon never ends, and its kill never answers (a vendor's remote kill that
		// stalls); the abort comes once it is running.
		{ hang: "boot", killHangs: true, onStep: (name) => (name === "exec boot" ? setImmediate(() => controller.abort()) : undefined) },
	);
	const aborted = await create(provider, SPEC, { signal: controller.signal });
	assert.equal(aborted.error?.code, "aborted", aborted.error?.message);
	const m = only(fake);
	assert.ok(runsOf(fake, m.id).includes("kill boot"), "the install was killed");
	assert.equal(m.deleted, true, "and the machine deleted all the same");
});

test("create tries the bridge again while init is not yet listening", async () => {
	const { provider, fake } = setup({}, { notListening: 2 });
	made(await create(provider));
	assert.ok(fake.bridges >= 3);
});

test("a hello that never answers after bridges tried again is said in the whole wait's words, never the last try's remainder", async () => {
	const { provider } = setup({ timeouts: { ...TIMEOUTS, helloMs: 600 } }, { notListening: 2, onStep: (step) => (step === "hello" ? new Promise(() => {}) : undefined) });
	const failed = await create(provider);
	assert.equal(failed.ok, false);
	assert.equal(failed.error.code, "timeout", failed.error.message);
	assert.match(failed.error.message, /did not answer hello within 0\.6 s \(3 bridges tried\)/);
});

// --- the deadline ---

test("a lifetime past the cap is refused before any host call; extend asks the host's extend for the new end, reads the deadline back, then moves init's, never earlier, never past the cap", async () => {
	const { provider, fake } = setup({ maxLifetimeMs: HOUR });
	const refused = await create(provider, { ...SPEC, lifetimeMs: HOUR + 1 });
	assert.equal(refused.error?.code, "refused");
	assert.deepEqual(fake.calls, []);
	const ref = made(await create(provider));
	const m = only(fake);
	const before = Date.parse(m.init.deadline);
	const asked = Date.now() + 20 * 60_000;
	const longer = made(await provider.extend(ref, 20 * 60_000));
	assert.ok(longer.deadline.getTime() > before);
	assert.ok(Math.abs(longer.deadline.getTime() - asked) < 1_000, "the end asked: now plus the ttl");
	assert.equal(m.init.deadline, longer.deadline.toISOString(), "init took the deadline the host read back");
	assert.equal(m.endsAt.toISOString(), longer.deadline.toISOString());
	assert.equal(m.labels[DEADLINE], longer.deadline.toISOString(), "the one deadline label, as the host's extend wrote it");
	const timers = () => fake.calls.filter(([name]) => name === "extend").length;
	const timersBefore = timers();
	const shorter = await provider.extend(ref, 60_000);
	assert.equal(shorter.error?.code, "refused", "an extend to an earlier deadline is refused");
	assert.match(shorter.error.message, /earlier/);
	assert.equal(timers(), timersBefore, "the host's extend was never called");
	assert.equal(m.init.deadline, longer.deadline.toISOString(), "the deadline did not move");
	const past = await provider.extend(ref, 2 * HOUR);
	assert.equal(past.error?.code, "limit");
	assert.match(past.error.message, /the most this computer may live/);
	assert.equal(m.init.deadline, longer.deadline.toISOString(), "nothing moved");
	const listed = made(await provider.list({}));
	assert.equal(listed[0].deadline.toISOString(), longer.deadline.toISOString(), "list reads the moved timer as the deadline");
});

test("two extends of one computer run one after the other; a timer the vendor refuses moves nothing", async () => {
	const { provider, fake } = setup();
	const ref = made(await create(provider));
	const order = [];
	const [a, b] = await Promise.all([provider.extend(ref, 30 * 60_000).then((r) => (order.push("a"), r)), provider.extend(ref, 20 * 60_000).then((r) => (order.push("b"), r))]);
	assert.deepEqual(order, ["a", "b"]);
	assert.equal(b.error?.code, "refused", "the shorter, after the longer, is refused");
	assert.ok(made(a).deadline.getTime() > Date.now() + 25 * 60_000, "the longer moved the deadline");
	const refusing = setup({}, { timer: "limit" });
	const ref2 = made(await create(refusing.provider));
	const m = only(refusing.fake);
	const at = m.init.deadline;
	const refused = await refusing.provider.extend(ref2, 30 * 60_000);
	assert.equal(refused.error?.code, "limit");
	assert.equal(m.init.deadline, at);
	void fake;
});

test("a janitor host's extend moves its deadline label, and init takes the deadline the host reads back, not the one asked", async () => {
	const { provider, fake } = setup({}, { facts: { lifetime: "janitor" } });
	const ref = made(await create(provider));
	const m = only(fake);
	const asked = Date.now() + 20 * 60_000;
	const moved = made(await provider.extend(ref, 20 * 60_000));
	// The fake writes the label rounded up to a whole second, as a vendor may: the read-back is what counts.
	assert.equal(moved.deadline.getTime() % 1000, 0, "the deadline returned is the label read back, a whole second");
	assert.ok(moved.deadline.getTime() >= asked);
	assert.equal(m.labels[DEADLINE], moved.deadline.toISOString(), "the host moved its deadline label");
	assert.equal(m.init.deadline, moved.deadline.toISOString(), "init took the deadline read back");
	assert.deepEqual(
		fake.calls.filter(([name]) => name === "extend" || name === "get").slice(-2).map(([name]) => name),
		["extend", "get"],
		"the end is read back by get after the host's extend",
	);
	assert.equal(made(await provider.list({}))[0].deadline.toISOString(), moved.deadline.toISOString(), "list reads the label");
});

test("the listing finds and get answers: a listing that keeps a deleted machine and shows create's end after an extend changes nothing list, release or a create answers", async () => {
	const { provider, fake } = setup({}, { stale: true });
	const ref = made(await create(provider, SPEC, { requestId: "stale" }));
	const moved = made(await provider.extend(ref, 30 * 60_000));
	const listed = made(await provider.list({}));
	assert.deepEqual(listed.map((info) => info.ref.id), [ref.id]);
	assert.equal(listed[0].deadline.toISOString(), moved.deadline.toISOString(), "list reads the moved end by get, not create's from the listing");
	const gets = fake.calls.filter(([name]) => name === "get").length;
	made(await provider.list({}));
	assert.equal(fake.calls.filter(([name]) => name === "get").length, gets + 1, "one get per listed computer of ours");
	const released = await provider.release(ref, "delete");
	assert.equal(released.ok, true, `the wait after a delete reads get, not a listing that keeps the machine: ${released.error?.message}`);
	assert.deepEqual(made(await provider.list({})), [], "a deleted machine the listing still shows is not listed");
	// Another instance's create of the request: the listing still names the deleted machine, and get says it is gone.
	const other = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	const again = made(await other.create(SPEC, { requestId: "stale" }));
	assert.notEqual(again.id, ref.id, "a machine get reads gone is not the request's: a new one is made");
	assert.deepEqual(made(await other.list({})).map((info) => info.ref.id), [again.id]);
});

test("a janitor host's extend writes its own deadline label: the adapter reads it back and moves init's deadline to it", async () => {
	const fake = fakeHost({ facts: { lifetime: "janitor" } });
	const written = [];
	fake.host.extend = async (id, endsAt) => {
		written.push(endsAt.toISOString());
		fake.machines.get(id).labels[DEADLINE] = endsAt.toISOString();
	};
	const provider = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	assert.equal(provider.capabilities().lifetime, "janitor");
	const ref = made(await create(provider));
	assert.equal(only(fake).request.lifetimeMs, 600_000, "every request carries the lifetime: a janitor's host may ignore it");
	const moved = made(await provider.extend(ref, 30 * 60_000));
	assert.deepEqual(written, [moved.deadline.toISOString()]);
	assert.equal(only(fake).init.deadline, moved.deadline.toISOString());
	// One whose label does not read back as an ISO time moved nothing it can say: init's deadline stays.
	fake.host.extend = async () => {};
	const before = only(fake).init.deadline;
	fake.machines.get(ref.id).labels[DEADLINE] = "soon";
	const unread = await provider.extend(ref, 40 * 60_000);
	assert.equal(unread.ok, false);
	assert.match(unread.error.message, /reads back no deadline/);
	assert.equal(only(fake).init.deadline, before);
});

// --- release ---

test("release delete deletes the machine and waits until get reads it gone; a listing that still shows it neither holds the wait nor shows in list", async () => {
	const { provider, fake } = setup({}, { lingers: { reads: 2, lists: 2 } });
	const ref = made(await create(provider));
	made(await provider.release(ref, "delete").then((r) => (r.ok ? { ok: true, value: true } : r)));
	assert.deepEqual((await fake.host.list({ [COMPUTER]: "1" }, { timeoutMs: 1_000 })).map((m) => m.id), [ref.id], "the vendor's listing still shows it");
	assert.deepEqual(made(await provider.list({})), [], "list reads it by get: gone");
	await nothingLeft(fake, "release");
	assert.equal((await provider.release(ref, "delete")).ok, true, "idempotent: a machine gone is ok");
});

test("release is bounded by goneMs and the caller's signal while it waits, saying what it last read", async () => {
	const { provider } = setup({}, { lingers: { reads: 10_000, lists: 0 } });
	const ref = made(await create(provider));
	const slow = await provider.release(ref, "delete");
	assert.equal(slow.error?.code, "timeout");
	assert.match(slow.error.message, /read it running/);
});

test("release waits until get answers none: a machine the vendor still reads gone after its delete (being destroyed) holds the wait", async () => {
	const { provider, fake } = setup({}, { lingers: { reads: 3, lists: 0, state: "gone" } });
	const ref = made(await create(provider));
	assert.deepEqual(await provider.release(ref, "delete"), { ok: true, value: undefined });
	assert.equal(only(fake).lingering.reads, 0, "release did not end while the vendor still read the machine gone");
	await nothingLeft(fake, "release");
	const slow = setup({}, { lingers: { reads: 10_000, lists: 0, state: "gone" } });
	const stuck = await slow.provider.release(made(await create(slow.provider)), "delete");
	assert.equal(stuck.error?.code, "timeout", "a machine read gone and never none is still there at goneMs");
	assert.match(stuck.error.message, /read it gone/);
});

test("a vendor's record of a deleted machine (a tombstone: Hyperbrowser's closed, Blaxel's TERMINATED) is undefined from get and left out of list, so release ends at once; read gone, it holds release to goneMs", async () => {
	// The vendor keeps the record for longer than goneMs. A host that reads it gone (lingers, state gone):
	const kept = setup({}, { lingers: { reads: 10_000, lists: 10_000, state: "gone" } });
	const waited = await kept.provider.release(made(await create(kept.provider)), "delete");
	assert.equal(waited.error?.code, "timeout", "a tombstone read gone waits out goneMs on every delete");
	// A host that reads it as the vendor no longer having the machine (the fake's get and list after a delete):
	const { provider, fake } = setup();
	const ref = made(await create(provider));
	assert.deepEqual(await provider.release(ref, "delete"), { ok: true, value: undefined });
	const gets = fake.calls.slice(fake.calls.findIndex(([name]) => name === "delete")).filter(([name]) => name === "get");
	assert.equal(gets.length, 2, "two reads of none, twice running, end the wait");
	assert.deepEqual(made(await provider.list({})), []);
});

test("release never touches a machine that is not this provider's, and refuses stop and detach in words", async () => {
	const { provider, fake } = setup();
	const stranger = fake.add({ labels: { team: "x" } });
	const left = await provider.release({ id: stranger.id, name: "computer-0123456789ab" }, "delete");
	assert.equal(left.error?.code, "not_found");
	assert.equal(stranger.deleted, false, "left as it is");
	const ref = made(await create(provider));
	assert.equal((await provider.release(ref, "stop")).error?.code, "unsupported");
	assert.equal((await provider.release(ref, "detach")).error?.code, "unsupported");
	assert.equal(fake.live().length, 2);
	assert.equal((await provider.connect({ id: stranger.id, name: "computer-0123456789ab" })).error?.code, "not_found");
});

test("release stop is refused for every hosted computer, in words, and nothing is asked of the host: a computer here is deleted, never stopped and kept", async () => {
	const { provider, fake } = setup({ descriptor: gpuDescriptor({ types: ["H100"], max: 1, stopDeletes: true }) });
	assert.deepEqual(provider.capabilities().release, ["delete"]);
	assert.equal(provider.capabilities().stopDeletes, undefined, "no stop, so no stop that deletes");
	for (const spec of [SPEC, { ...SPEC, gpu: { type: "H100", count: 1 } }]) {
		const ref = made(await create(provider, spec));
		const before = fake.calls.length;
		const refused = await provider.release(ref, "stop");
		assert.equal(refused.error?.code, "unsupported");
		assert.match(refused.error.message, /computer is deleted, never stopped and kept: release it with delete/);
		assert.deepEqual(fake.calls.slice(before), [], "no host call");
		assert.equal(fake.machines.get(ref.id).deleted, false, "left running");
	}
});

// --- connect, list, attach, network ---

test("connect checks hello against the provider: one that drifted is refused; a stopped machine is refused without a bridge", async () => {
	const { provider, fake } = setup();
	const ref = made(await create(provider));
	const connected = made(await provider.connect(ref));
	assert.equal(connected.hello.version, VERSION);
	await connected.close();
	const m = only(fake);
	// A daemon of another version, older or newer, a daemon one protocol major ahead, and a 0.1 daemon (before 0.2
	// replaced apps.ui_tree with ui) are each refused.
	m.box.helloPatch = { version: "0.0.0-other" };
	const older = await provider.connect(ref);
	assert.equal(older.error?.code, "refused");
	assert.match(older.error.message, new RegExp(`hello: the daemon reports version "?0\\.0\\.0-other"?, expected ${VERSION.replaceAll(".", "\\.")}`));
	for (const protocol of ["1.0", "0.1"]) {
		m.box.helloPatch = { protocol };
		const other = await provider.connect(ref);
		assert.equal(other.error?.code, "refused", protocol);
		assert.match(other.error.message, new RegExp(`hello: the daemon speaks protocol ${protocol.replace(".", "\\.")}, and this provider 0\\.2`));
	}
	m.state = "stopped";
	assert.equal((await provider.connect(ref)).error?.code, "refused");
});

/** A file of three chunks and some, each byte its offset mod 251, so a chunk out of place reads wrong. */
const CHUNK = 512 * 1024;
const BIG = Buffer.alloc(3 * CHUNK + 7);
for (let i = 0; i < BIG.length; i++) BIG[i] = i % 251;
/** The offsets of the files.read calls the daemon in m was sent for path since request n. */
const daemonReads = (fake, path, n) => fake.requests.slice(n).filter((r) => r.method === "files.read" && r.params.path === path).map((r) => r.params.offset);
/** The copies read-stage left in m, once its removal (which never holds up the read) has had a moment to run. */
async function copiesLeft(m) {
	const left = () => [...m.files.keys()].filter((path) => path.startsWith("/run/agentrun-read/"));
	for (let i = 0; i < 100 && left().length > 0; i++) await new Promise((done) => setTimeout(done, 5));
	return left();
}

test("a read past one chunk on a host with download: the first chunk through the daemon, the rest from one copy made as the daemon's user, downloaded and removed; a file of one chunk is the daemon's alone", async () => {
	const { provider, fake } = setup({}, { download: true });
	const ref = made(await create(provider));
	const m = only(fake);
	m.files.set("/work/big.bin", BIG);
	m.files.set("/work/small.txt", Buffer.from("small\n"));
	const connection = made(await provider.connect(ref));
	const before = fake.requests.length;
	const read = made(await readFile(connection.client, "/work/big.bin"));
	assert.equal(Buffer.compare(Buffer.from(read), BIG), 0, "every byte, in order");
	assert.deepEqual(daemonReads(fake, "/work/big.bin", before), [0], "one chunk through the bridge");
	assert.equal(fake.stages.length, 1, "one copy");
	const [staged] = fake.stages;
	assert.deepEqual([staged.uid, staged.gid, staged.path], ["2510", "2510", "/work/big.bin"], "copied as the daemon's user, read from its /proc/self/status");
	assert.match(staged.copy, /^\/run\/agentrun-read\/[0-9a-f]{32}$/);
	assert.equal(staged.max, BIG.length + 1, "the copy is held to the size the daemon read and one byte, so a file that grew shows");
	assert.deepEqual(fake.downloads.map(({ path, maxBytes }) => [path, maxBytes]), [[staged.copy, BIG.length]], "the copy came through download, held to the size the daemon read");
	assert.deepEqual(await copiesLeft(m), [], "the copy is removed");
	const small = made(await readFile(connection.client, "/work/small.txt"));
	assert.equal(Buffer.from(small).toString(), "small\n");
	assert.equal(fake.stages.length, 1, "a file of one chunk is never copied");
	assert.equal(fake.downloads.length, 1);
	// A second read of the file copies it again: nothing of the first is kept past its end.
	const again = made(await readFile(connection.client, "/work/big.bin"));
	assert.equal(Buffer.compare(Buffer.from(again), BIG), 0);
	assert.equal(fake.stages.length, 2);
	await connection.close();
});

test("a ping between two chunks leaves the copy they are answered from; a call that may change the file lets it go", async () => {
	for (const [what, call, chunks] of [
		["a ping", ["ping", {}], [0]],
		["a listing of the programs", ["process.list", {}], [0, CHUNK * 2]],
	]) {
		const { provider, fake } = setup({}, { download: true });
		const ref = made(await create(provider));
		only(fake).files.set("/work/big.bin", BIG);
		const connection = made(await provider.connect(ref));
		const before = fake.requests.length;
		const read = async (offset) => Buffer.from(made(await connection.client.call("files.read", { path: "/work/big.bin", offset, length: CHUNK })).data, "base64");
		const got = [await read(0), await read(CHUNK)];
		await connection.client.call(...call);
		got.push(await read(CHUNK * 2));
		assert.deepEqual(daemonReads(fake, "/work/big.bin", before), chunks, `${what}: the chunks read through the bridge`);
		assert.equal(Buffer.compare(Buffer.concat(got), BIG.subarray(0, CHUNK * 3)), 0, `${what}: every byte, in order`);
		await connection.close();
	}
});

test("a read past one chunk stays the daemon's, chunk by chunk, where the host has no download, the copy fails, or the copy is not the size the daemon read; no copy is left behind", async () => {
	for (const [what, fakeOptions, stages, downloads] of [
		["no download", {}, 0, 0],
		["the copy fails", { download: true, stage: "fail" }, 1, 0],
		["the copy is short", { download: true, stage: "short" }, 1, 1],
		// The file grew after the daemon read its size: the copy stops one byte past it, and its download is refused.
		["the file grew", { download: true, stage: "long" }, 1, 0],
	]) {
		const { provider, fake } = setup({}, fakeOptions);
		const ref = made(await create(provider));
		const m = only(fake);
		m.files.set("/work/big.bin", BIG);
		const connection = made(await provider.connect(ref));
		const before = fake.requests.length;
		const read = made(await readFile(connection.client, "/work/big.bin"));
		assert.equal(Buffer.compare(Buffer.from(read), BIG), 0, `${what}: every byte, in order`);
		assert.deepEqual(daemonReads(fake, "/work/big.bin", before), [0, CHUNK, 2 * CHUNK, 3 * CHUNK], `${what}: every chunk through the bridge`);
		assert.equal(fake.stages.length, stages, `${what}: copies`);
		assert.equal(fake.downloads.length, downloads, `${what}: downloads`);
		assert.deepEqual(await copiesLeft(m), [], `${what}: no copy left`);
		await connection.close();
	}
});

test('a read past one chunk through a symlinked directory and ".." copies the file the daemon read: the path cleaned as computerd cleans it', async () => {
	const { provider, fake } = setup({}, { download: true });
	const ref = made(await create(provider));
	const m = only(fake);
	// /work/link/../big.bin is /work/big.bin to computerd, which cleans the path before it opens it, and /other/big.bin
	// to an open of the path as given, where /work/link leads to /other/sub. The two files are the same size.
	m.files.set("/work/big.bin", BIG);
	m.files.set("/other/big.bin", Buffer.from(BIG).reverse());
	m.links = new Map([["/work/link", "/other/sub"]]);
	const connection = made(await provider.connect(ref));
	const read = made(await readFile(connection.client, "/work/link/../big.bin"));
	assert.equal(Buffer.compare(Buffer.from(read), BIG), 0, "every byte is the file the daemon read");
	assert.deepEqual(fake.stages.map(({ path }) => path), ["/work/big.bin"], "the copy is of the cleaned path");
	await connection.close();
});

test("a file past the surface's read limit never takes the download: its first chunk starts no copy and every chunk is the daemon's; one at the limit does", async () => {
	const { provider, fake } = setup({}, { download: true });
	const ref = made(await create(provider));
	const m = only(fake);
	m.files.set("/work/at.bin", Buffer.alloc(MAX_READ_BYTES, 1));
	m.files.set("/work/past.bin", Buffer.alloc(MAX_READ_BYTES + 1, 2));
	const connection = made(await provider.connect(ref));
	const before = fake.requests.length;
	const first = made(await connection.client.call("files.read", { path: "/work/past.bin", offset: 0, length: CHUNK }));
	assert.equal(first.size, MAX_READ_BYTES + 1);
	const second = made(await connection.client.call("files.read", { path: "/work/past.bin", offset: CHUNK, length: CHUNK }));
	assert.equal(Buffer.from(second.data, "base64").length, CHUNK);
	assert.deepEqual(daemonReads(fake, "/work/past.bin", before), [0, CHUNK], "both chunks through the bridge");
	assert.deepEqual(fake.stages, [], "no copy of a file past the limit");
	assert.deepEqual(fake.downloads, []);
	const at = made(await readFile(connection.client, "/work/at.bin"));
	assert.equal(Buffer.compare(Buffer.from(at), m.files.get("/work/at.bin")), 0);
	assert.deepEqual(fake.stages.map(({ path }) => path), ["/work/at.bin"], "a file at the limit is copied");
	await connection.close();
});

test("a connection closed, or its client closed, after a copy was downloaded refuses the reads after it: the copy goes with it", async () => {
	for (const how of ["connection", "client"]) {
		const { provider, fake } = setup({}, { download: true });
		const ref = made(await create(provider));
		only(fake).files.set("/work/big.bin", BIG);
		const connection = made(await provider.connect(ref));
		made(await connection.client.call("files.read", { path: "/work/big.bin", offset: 0, length: CHUNK }));
		made(await connection.client.call("files.read", { path: "/work/big.bin", offset: CHUNK, length: CHUNK }));
		assert.equal(fake.downloads.length, 1, `${how}: the copy was downloaded`);
		if (how === "connection") await connection.close();
		else connection.client.close();
		const after = await connection.client.call("files.read", { path: "/work/big.bin", offset: 2 * CHUNK, length: CHUNK });
		assert.equal(after.ok, false, `${how}: a read after close is refused, not answered from the copy`);
		assert.equal(after.error.code, "gone", `${how}: ${after.error.message}`);
		await connection.close();
	}
});

test("reads answered from a copy leave no abort listener on the signal they were given", async () => {
	const { provider, fake } = setup({}, { download: true });
	const ref = made(await create(provider));
	only(fake).files.set("/work/big.bin", BIG);
	const connection = made(await provider.connect(ref));
	const { signal } = new AbortController();
	const read = made(await readFile(connection.client, "/work/big.bin", { signal }));
	assert.equal(Buffer.compare(Buffer.from(read), BIG), 0);
	assert.equal(fake.downloads.length, 1, "three chunks came from the copy");
	assert.equal(getEventListeners(signal, "abort").length, 0);
	await connection.close();
});

test("first chunks of many files copy nothing, and the copies held across paths stay within twice the read limit, the oldest let go first", async () => {
	const { provider, fake } = setup({}, { download: true });
	const ref = made(await create(provider));
	const m = only(fake);
	// Four files of 12 MiB, each under the read limit: two fit in twice the limit, three do not.
	const SIZE = 12 * 1024 * 1024;
	const paths = [1, 2, 3, 4].map((n) => `/work/part-${n}.bin`);
	for (const [i, path] of paths.entries()) m.files.set(path, Buffer.alloc(SIZE, i + 1));
	const connection = made(await provider.connect(ref));
	const chunk = async (path, n) => Buffer.from(made(await connection.client.call("files.read", { path, offset: n * CHUNK, length: CHUNK })).data, "base64");
	for (const path of paths) await chunk(path, 0);
	await new Promise((done) => setTimeout(done, 50));
	assert.deepEqual(fake.stages, [], "a preview of one chunk copies nothing");
	assert.deepEqual(fake.downloads, []);
	for (const path of paths) await chunk(path, 1);
	const before = fake.requests.length;
	for (const [i, path] of paths.entries()) assert.equal(Buffer.compare(await chunk(path, 2), Buffer.alloc(CHUNK, i + 1)), 0, `${path}: its third chunk`);
	const fromCopies = paths.filter((path) => daemonReads(fake, path, before).length === 0);
	assert.ok(fromCopies.length * SIZE <= 2 * MAX_READ_BYTES, `copies held at once: ${fromCopies.join(", ")}`);
	assert.deepEqual(fromCopies, paths.slice(-2), "the newest two are held, the oldest let go");
	assert.deepEqual(await copiesLeft(m), [], "no copy left in the machine");
	await connection.close();
});

/** Waits for ready() to hold, up to 10 s: a loaded test machine can take far longer than a step should. */
const until = async (ready) => {
	for (const end = Date.now() + 10_000; !ready() && Date.now() < end; ) await new Promise((done) => setTimeout(done, 5));
};
/** The tar.pull.read calls the daemon in m was sent since request n. */
const daemonPullReads = (fake, n) => fake.requests.slice(n).filter((r) => r.method === "tar.pull.read").length;
/** A tree of a file of three chunks and some, and a small one a directory down. */
const treeIn = (m) => {
	m.files.set("/work/tree/big.bin", BIG);
	m.files.set("/work/tree/sub/small.txt", Buffer.from("small\n"));
};

test("a tar.pull on a host with download: begun by the daemon, its tar made as the daemon's user, downloaded and removed, every read answered from the copy, and the daemon's own pull ended", async () => {
	const { provider, fake } = setup({}, { download: true });
	const ref = made(await create(provider));
	const m = only(fake);
	treeIn(m);
	const connection = made(await provider.connect(ref));
	const before = fake.requests.length;
	const tar = made(await pullTar(connection.client, "/work/tree"));
	assert.equal(Buffer.compare(Buffer.from(tar), tarOfPath(m, "/work/tree")), 0, "the daemon's tar, every byte, in order");
	assert.equal(daemonPullReads(fake, before), 0, "no read through the bridge");
	assert.equal(fake.trees.length, 1, "one tar");
	const [tree] = fake.trees;
	assert.deepEqual([tree.uid, tree.gid, tree.path, tree.bytes, tree.asked], ["2510", "2510", "/work/tree", TREE_PIECE_BYTES, [1]], "made as the daemon's user, a tar of one piece in one command");
	assert.match(tree.dir, /^\/run\/agentrun-read\/[0-9a-f]{32}$/);
	assert.deepEqual(fake.downloads.map(({ path, maxBytes }) => [path, maxBytes]), [[`${tree.dir}/1`, TREE_PIECE_BYTES]], "it came through download, held to a piece's bound");
	assert.deepEqual(await copiesLeft(m), [], "the copy is removed");
	const begun = fake.requests.slice(before).find((r) => r.method === "tar.pull.begin");
	assert.ok(fake.requests.slice(before).some((r) => r.method === "tar.pull.end" && r.params.id === "pull-1"), "the daemon's pull is ended");
	assert.equal(begun.params.path, "/work/tree");
	assert.equal(m.pulls.size, 0, "no pull left open in the daemon");
	// A file's pull takes the same way, and a second pull copies again: nothing of the first is kept past its end.
	const one = made(await pullTar(connection.client, "/work/tree/big.bin"));
	assert.equal(Buffer.compare(Buffer.from(one), tarOfPath(m, "/work/tree/big.bin")), 0);
	assert.equal(fake.trees.length, 2);
	assert.equal(daemonPullReads(fake, before), 0);
	await connection.close();
});

test("a tar.pull's daemon pull ends as soon as its copy is held, before the caller ends it; a read after the caller's end is the daemon's, never the copy's", async () => {
	const { provider, fake } = setup({}, { download: true });
	const ref = made(await create(provider));
	const m = only(fake);
	treeIn(m);
	const connection = made(await provider.connect(ref));
	const begun = made(await connection.client.call("tar.pull.begin", { path: "/work/tree" }));
	const first = made(await connection.client.call("tar.pull.read", { id: begun.id }));
	assert.equal(first.eof, false, "the tar is more than one chunk");
	assert.equal(m.pulls.size, 0, "the daemon's pull is ended mid-read: its slot is free while the copy is read");
	made(await connection.client.call("tar.pull.end", { id: begun.id }));
	const after = await connection.client.call("tar.pull.read", { id: begun.id });
	assert.equal(after.error?.code, "not_found", "the ended pull's copy is let go: the daemon answers, and it has no such pull");
	assert.equal(fake.trees.length, 1);
	assert.deepEqual(await copiesLeft(m), [], "no copy left in the machine");
	await connection.close();
});

test("a tar.pull stays the daemon's, from its first byte, where the host has no download or the tar fails to be made; no copy is left behind", async () => {
	for (const [what, fakeOptions, stages] of [
		["no download", {}, 0],
		["the tar fails", { download: true, treePieces: "fail" }, 1],
		["the tar fails before its first piece", { download: true, treePieces: { failsAt: 1 } }, 1],
	]) {
		const { provider, fake } = setup({}, fakeOptions);
		const ref = made(await create(provider));
		const m = only(fake);
		treeIn(m);
		const connection = made(await provider.connect(ref));
		const before = fake.requests.length;
		const tar = made(await pullTar(connection.client, "/work/tree"));
		assert.equal(Buffer.compare(Buffer.from(tar), tarOfPath(m, "/work/tree")), 0, `${what}: the daemon's tar, whole`);
		assert.ok(daemonPullReads(fake, before) > 1, `${what}: read through the bridge, chunk by chunk`);
		assert.equal(fake.trees.length, stages, `${what}: copies tried`);
		assert.deepEqual(fake.downloads, [], `${what}: nothing downloaded`);
		assert.deepEqual(await copiesLeft(m), [], `${what}: no copy left`);
		await connection.close();
	}
});

test("a pull's read answered from a downloaded copy is noted as one; what the daemon answered is not, nor is a file's read", async () => {
	for (const [what, fakeOptions, copied] of [["a copy", { download: true }, true], ["no download", {}, false], ["the copies fail", { download: true, stage: "fail", treePieces: "fail" }, false]]) {
		const { provider, fake } = setup({}, fakeOptions);
		const ref = made(await create(provider));
		treeIn(only(fake));
		const connection = made(await provider.connect(ref));
		const { client } = connection;
		const file = "/work/tree/big.bin";
		// The mark is on the whole answer, so each is looked at as it came, and is one that holds.
		const asked = async (method, params) => {
			const answer = await client.call(method, params);
			made(answer);
			return answer;
		};
		const first = await asked("files.read", { path: file });
		assert.equal(readFromCopy(first), false, `${what}: the first chunk is the daemon's`);
		assert.equal(readFromCopy(await asked("files.read", { path: file, offset: Buffer.byteLength(first.value.data, "base64") })), false, `${what}: the file's next`);
		const { id } = made(await client.call("tar.pull.begin", { path: "/work/tree" }));
		assert.equal(readFromCopy(await asked("tar.pull.read", { id })), copied, `${what}: the pull's`);
		made(await client.call("tar.pull.end", { id }));
		await connection.close();
	}
});

/** onNote, and the notes it is told of a copy that failed (download.ts's). */
function copyNoted() {
	const notes = [];
	return { notes, onNote: (note) => (/not a downloaded copy/.test(note.note) ? notes.push(note) : undefined) };
}

test("a copy whose download the vendor refuses (Daytona's 403 on a copy its toolbox's user can't open) is said on onNote with the vendor's status and no path, a reason once a minute per connection, and every read and pull is still answered through the daemon", async () => {
	const { notes, onNote } = copyNoted();
	const fake = fakeHost({ download: true });
	const refusal = (path) => `{"message":"open ${path}: 500 permission denied","source":"DAYTONA_DAEMON","code":"FILE_ACCESS_DENIED"}`;
	const host = {
		...fake.host,
		download: async (id, path, ctx, maxBytes) => {
			if (path.startsWith("/run/agentrun-read/")) throw new HostError("vendor", refusal(path), 403);
			return fake.host.download(id, path, ctx, maxBytes);
		},
	};
	const provider = new HostedProvider(host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS, onNote });
	const ref = made(await create(provider));
	const m = only(fake);
	m.files.set("/work/big.bin", BIG);
	treeIn(m);
	const connection = made(await provider.connect(ref));
	const before = fake.requests.length;
	for (const time of ["first", "second"]) {
		const read = made(await readFile(connection.client, "/work/big.bin"));
		assert.equal(Buffer.compare(Buffer.from(read), BIG), 0, `${time} read: every byte, in order`);
	}
	assert.deepEqual(daemonReads(fake, "/work/big.bin", before), [0, CHUNK, 2 * CHUNK, 3 * CHUNK, 0, CHUNK, 2 * CHUNK, 3 * CHUNK], "every chunk through the bridge");
	const tar = made(await pullTar(connection.client, "/work/tree"));
	assert.equal(Buffer.compare(Buffer.from(tar), tarOfPath(m, "/work/tree")), 0, "the daemon's tar, whole");
	assert.equal(fake.stages.length, 2, "each read tried its copy");
	assert.equal(fake.trees.length, 1, "the pull tried its copy");
	assert.deepEqual(notes, [
		{ computer: ref.name, note: "a file is read through the daemon, not a downloaded copy: the download failed: vendor 403" },
		{ computer: ref.name, note: "a pull is read through the daemon, not a downloaded copy: the download failed: vendor 403" },
	], "each reason once, no file's name in it");
	assert.deepEqual(await copiesLeft(m), [], "no copy left");
	await connection.close();
	// Another connection says it again.
	const next = made(await provider.connect(ref));
	made(await readFile(next.client, "/work/big.bin"));
	made(await readFile(next.client, "/work/big.bin"));
	assert.equal(notes.length, 3, "once a minute per connection");
	await next.close();
});

test("a copy the stage refuses, or whose download is not the size the daemon read, is said on onNote with its reason and no path; a copy that comes whole says nothing", async () => {
	for (const [what, fakeOptions, words] of [
		["the copy fails", { stage: "fail" }, "a file is read through the daemon, not a downloaded copy: a part of it may not be read or copied"],
		["the copy is short", { stage: "short" }, "a file is read through the daemon, not a downloaded copy: its copy came short"],
		["the tar fails", { treePieces: "fail" }, `a pull is read through the daemon, not a downloaded copy: a part of it may not be read or copied`],
		["it works", {}, undefined],
	]) {
		const { notes, onNote } = copyNoted();
		const { provider, fake } = setup({ onNote }, { download: true, ...fakeOptions });
		const ref = made(await create(provider));
		const m = only(fake);
		m.files.set("/work/big.bin", BIG);
		treeIn(m);
		const connection = made(await provider.connect(ref));
		assert.equal(Buffer.compare(Buffer.from(made(await readFile(connection.client, "/work/big.bin"))), BIG), 0, `${what}: the read`);
		assert.equal(Buffer.compare(Buffer.from(made(await pullTar(connection.client, "/work/tree"))), tarOfPath(m, "/work/tree")), 0, `${what}: the pull`);
		if (words === undefined) assert.deepEqual(notes, [], `${what}: nothing said`);
		else {
			assert.equal(notes.length, 1, `${what}: said once: ${JSON.stringify(notes)}`);
			assert.equal(notes[0].note, words, what);
		}
		await connection.close();
	}
});

for (const [how, oneShot] of [["", false], [", on a host that joins a command's two outputs", "joined"]])
test(`a pull whose files change while they are copied says so, again a minute later with how many more did${how}`, async (t) => {
	const { notes, onNote } = copyNoted();
	let stage = "changed";
	const { provider, fake } = setup({ onNote }, { download: true, oneShot, treePieces: () => stage });
	const ref = made(await create(provider));
	const m = only(fake);
	treeIn(m);
	const connection = made(await provider.connect(ref));
	const pull = async () => assert.equal(Buffer.compare(Buffer.from(made(await pullTar(connection.client, "/work/tree"))), tarOfPath(m, "/work/tree")), 0);
	let now = Date.now();
	t.mock.method(Date, "now", () => now);
	const changed = `a pull is read through the daemon, not a downloaded copy: it changed while it was copied`;
	await pull();
	await pull();
	await pull();
	assert.deepEqual(notes.map(({ note }) => note), [changed]);
	now += 60_000;
	await pull();
	assert.deepEqual(notes.map(({ note }) => note), [changed, `${changed}; 2 more since this was last said`]);
	await connection.close();
});

test("a tar.pull the daemon refuses, or of a path under /proc, is never copied", async () => {
	const { provider, fake } = setup({}, { download: true });
	const ref = made(await create(provider));
	const m = only(fake);
	m.files.set("/proc/1/environ", Buffer.from("SECRET=1\0"));
	const connection = made(await provider.connect(ref));
	assert.equal((await pullTar(connection.client, "/work/missing")).error?.code, "not_found");
	const proc = made(await pullTar(connection.client, "/proc/1/environ"));
	assert.equal(Buffer.compare(Buffer.from(proc), tarOfPath(m, "/proc/1/environ")), 0, "the daemon's own tar");
	assert.deepEqual(fake.trees, []);
	assert.deepEqual(fake.downloads, []);
	await connection.close();
});

test("a tar.pull ended before its first read, or the connection closed while its copy downloads, leaves nothing open and no copy behind", async () => {
	const held = deferred();
	const { notes, onNote } = copyNoted();
	const { provider, fake } = setup({ onNote }, { download: true, onStep: (step) => (step === "download" ? held.promise : undefined) });
	const ref = made(await create(provider));
	const m = only(fake);
	treeIn(m);
	const connection = made(await provider.connect(ref));
	const begun = made(await connection.client.call("tar.pull.begin", { path: "/work/tree" }));
	made(await connection.client.call("tar.pull.end", { id: begun.id }));
	assert.deepEqual(fake.trees, [], "an ended pull is never copied");
	const second = made(await connection.client.call("tar.pull.begin", { path: "/work/tree" }));
	const reading = connection.client.call("tar.pull.read", { id: second.id });
	await until(() => fake.calls.some(([name]) => name === "download"));
	await connection.close();
	held.resolve();
	assert.equal((await reading).ok, false, "the read waiting on the copy is the closed client's");
	assert.deepEqual(await copiesLeft(m), [], "no copy left in the machine");
	assert.deepEqual(notes, [], "a copy let go did not fail: nothing is said");
});

test("connect to a machine the vendor reads as gone (past its deadline or released, still being deleted) answers gone, not refused; releasing it again stays ok", async () => {
	const { provider, fake } = setup();
	const ref = made(await create(provider));
	// The first connect takes create's own connection (hosted-first-connect.test.mjs); the one after reads the machine.
	await made(await provider.connect(ref)).close();
	only(fake).state = "gone";
	const connected = await provider.connect(ref);
	assert.equal(connected.error?.code, "gone");
	assert.match(connected.error?.message ?? "", /going/);
	assert.deepEqual(await provider.release(ref, "delete"), { ok: true, value: undefined });
});

// --- a computer deleted out from under a connection (by the vendor's own API, mid-run) ---

/** The client's slack for the daemon's answer to a call's own timeout (client.test.mjs holds it to 5 s). */
const ANSWER_SLACK_MS = (await import("../dist/client.js")).ANSWER_SLACK_MS ?? 5_000;
/** The adapter's words for a computer that was deleted, never the stream's. */
const DELETED = /^the computer computer-[0-9a-f]{12} \(m\d{8}\) was deleted/;
/** Every setImmediate turn up to n: the stream's end, the fake's replies and the read-back, without a clock. */
const turns = async (n = 50) => {
	for (let i = 0; i < n; i++) await new Promise((done) => setImmediate(done));
};

test("a computer deleted while its connection is idle answers confirmed gone under either vendor wording", async () => {
	for (const words of ["machine not found", "the instance has been withdrawn"]) {
		const { provider, fake } = setup({}, { onStep(step, machine) {
			if (step === "get" && machine?.deleted) throw new HostError("not_found", words);
		} });
		const ref = made(await create(provider));
		const connected = made(await provider.connect(ref));
		fake.vanish(ref.id, "end");
		await turns();
		const gets = () => fake.calls.filter(([name, id]) => name === "get" && id === ref.id).length;
		const before = gets();
		const shot = await connected.client.call("exec.run", { argv: ["true"], timeoutMs: 5_000 });
		assert.equal(shot.error?.code, "gone", JSON.stringify(shot));
		assert.equal(shot.error.goneReason, "provider_deleted");
		assert.match(shot.error.message, DELETED);
		assert.doesNotMatch(shot.error.message, /stream/);
		const again = await connected.client.call("files.stat", { path: "/proc/self/cwd" });
		assert.deepEqual(again, shot);
		assert.equal(gets() - before, 1, "the machine is read once");
		await connected.close();
	}
});

test("a connect or an attach that fails says in a field what the machine is: failed, stopped, paused, starting, or not this computer's", async () => {
	const { provider: maker, fake } = setup();
	// Another instance than the one that made it, which may still hold the connection its create opened.
	const provider = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	const { get } = fake.host;
	let parked = false;
	fake.host.get = async (...asked) => {
		const read = await get(...asked);
		return read && parked ? { ...read, parked: true } : read;
	};
	for (const [standing, change] of [
		["failed", (m) => (m.why = "the vendor's words")],
		["stopped", (m) => (m.state = "stopped")],
		["paused", (m) => { m.state = "stopped"; parked = true; }],
		["starting", (m) => { m.state = "starting"; m.startingReads = 100; }],
		["other", (m) => (m.labels = {})],
	]) {
		const ref = made(await create(maker));
		change(fake.machines.get(ref.id));
		const connected = await provider.connect(ref);
		assert.equal(connected.error?.standing, standing, `connect: ${JSON.stringify(connected)}`);
		if (standing === "other") {
			const attached = await provider.attach({ id: ref.id });
			assert.equal(attached.error?.standing, standing, `attach: ${JSON.stringify(attached)}`);
		}
		parked = false;
	}
	const ref = made(await create(maker));
	fake.machines.get(ref.id).state = "gone";
	const going = (await provider.connect(ref)).error;
	assert.deepEqual([going.code, going.goneReason, going.standing], ["gone", "provider_deleted", undefined], "one that is gone with no why is being deleted: no caller waits for it");
});

test("passing up a confirmed deletion in new words keeps its reason while the code is gone", () => {
	const gone = { code: "gone", goneReason: "provider_deleted", message: "original" };
	assert.deepEqual(failAs(gone, "reworded").error, { ...gone, message: "reworded" });
	assert.deepEqual(failAs(gone, "different failure", "not_found").error, { code: "not_found", message: "different failure" });
});

test("a computer deleted during a call in flight settles every call with confirmed gone before their timeouts", async () => {
	const { provider, fake } = setup();
	const ref = made(await create(provider));
	const connected = made(await provider.connect(ref));
	const running = [connected.client.call("exec.run", { argv: ["sleep", "600"], timeoutMs: 600_000 }), connected.client.call("exec.run", { argv: ["sleep", "60"], timeoutMs: 60_000 })];
	await turns();
	fake.vanish(ref.id, "end");
	const settled = await Promise.all(running);
	for (const one of settled) {
		assert.equal(one.error?.code, "gone", JSON.stringify(one));
		assert.equal(one.error.goneReason, "provider_deleted");
		assert.match(one.error.message, DELETED);
	}
	assert.deepEqual(settled[0], settled[1], "one answer for every call in flight");
	await connected.close();
});

test("a hung call times out at its own deadline; confirmed deletion then ends the other calls as gone", async (t) => {
	for (const deleted of [true, false]) {
		const { provider, fake } = setup();
		const ref = made(await create(provider));
		const connected = made(await provider.connect(ref));
		t.mock.timers.enable({ apis: ["setTimeout"] });
		let answer;
		let other;
		connected.client.call("exec.run", { argv: ["sleep", "120"], timeoutMs: 70_000 }).then((result) => (answer = result));
		await turns();
		if (deleted) fake.vanish(ref.id, "hang");
		else only(fake).hung = true;
		// A call with no timeoutMs of its own, sent once the transport hangs: nothing bounds it but the connection.
		connected.client.call("files.stat", { path: "/proc/self/cwd" }).then((result) => (other = result));
		t.mock.timers.tick(70_000 + ANSWER_SLACK_MS - 1);
		await turns();
		assert.equal(answer, undefined, "still waiting just short of its bound");
		t.mock.timers.tick(1);
		await turns();
		assert.ok(answer, "settled at its bound, while the transport still hangs");
		assert.equal(answer.error?.code, "timeout", JSON.stringify(answer));
		assert.match(answer.error.message, /exec\.run had no answer within 75 s \(its own timeout of 70 s, and 5 s for the answer to come\)/);
		if (deleted) {
			assert.equal(other?.error?.code, "gone", `the other call waiting: ${JSON.stringify(other)}`);
			assert.equal(other.error.goneReason, "provider_deleted");
			assert.match(other.error.message, DELETED);
			const later = await connected.client.call("exec.run", { argv: ["true"], timeoutMs: 1_000 });
			assert.deepEqual(later, other, "a later call says the same");
		} else {
			assert.equal(other, undefined, "a computer still there: the other call waits on its connection");
		}
		t.mock.timers.reset();
		await connected.close();
		if (!deleted) assert.equal(other?.error?.code, "gone", "and the close ends it");
	}
});

test("a computer the vendor reads as going once its stream ended is confirmed gone", async () => {
	const { provider, fake } = setup();
	const ref = made(await create(provider));
	const connected = made(await provider.connect(ref));
	const m = only(fake);
	m.state = "gone";
	for (const bridge of m.bridges) bridge.exit(255);
	await turns();
	const after = await connected.client.call("exec.run", { argv: ["true"], timeoutMs: 1_000 });
	assert.equal(after.error?.code, "gone", JSON.stringify(after));
	assert.equal(after.error.goneReason, "provider_deleted");
	assert.match(after.error.message, DELETED);
	await connected.close();
});

test("a computer the vendor reads failed once its stream ended (gone with a why) was not deleted: the stream's words", async () => {
	const { provider, fake } = setup();
	const ref = made(await create(provider));
	const connected = made(await provider.connect(ref));
	const m = only(fake);
	m.why = "out of memory";
	for (const bridge of m.bridges) bridge.exit(255);
	await turns();
	const after = await connected.client.call("exec.run", { argv: ["true"], timeoutMs: 1_000 });
	assert.equal(after.error?.code, "gone", JSON.stringify(after));
	assert.equal(after.error.goneReason, "not_connected", "the stream had ended, so this call was never sent");
	assert.match(after.error.message, /the daemon's stream (ended|closed)/);
	await connected.close();
});

/** A request bound far past any test's own, so only an abort or a close can end a read the vendor holds. */
const SLOW_READS = { timeouts: { ...TIMEOUTS, requestMs: 3_600_000 } };

test("a caller that aborts while the machine is read back stops waiting on the read: the client's own words, at once", async () => {
	const held = deferred();
	let holdGets = false;
	const { provider, fake } = setup(SLOW_READS, { onStep: (step) => (holdGets && step === "get" ? held.promise : undefined) });
	const ref = made(await create(provider));
	const connected = made(await provider.connect(ref));
	const controller = new AbortController();
	holdGets = true;
	const running = connected.client.call("exec.run", { argv: ["sleep", "60"], timeoutMs: 60_000 }, { signal: controller.signal });
	await turns();
	const gets = () => fake.calls.filter(([name, id]) => name === "get" && id === ref.id).length;
	const before = gets();
	fake.vanish(ref.id, "end");
	await turns();
	assert.equal(gets(), before + 1, "the read-back started, and the vendor holds it");
	controller.abort();
	const answer = await running;
	assert.equal(answer.error?.code, "gone", JSON.stringify(answer));
	held.resolve();
	await connected.close();
});

test("a close while the machine is read back releases every call waiting on the read: the client's own words, at once", async () => {
	const held = deferred();
	let holdGets = false;
	const { provider, fake } = setup(SLOW_READS, { onStep: (step) => (holdGets && step === "get" ? held.promise : undefined) });
	const ref = made(await create(provider));
	const connected = made(await provider.connect(ref));
	holdGets = true;
	const running = connected.client.call("exec.run", { argv: ["sleep", "60"], timeoutMs: 60_000 });
	await turns();
	fake.vanish(ref.id, "end");
	await turns();
	await connected.close();
	const answer = await running;
	assert.equal(answer.error?.code, "gone", JSON.stringify(answer));
	assert.match(answer.error.message, /the daemon's stream (ended|closed)/);
	held.resolve();
});

test("a connection closed by its caller is not a deleted computer: no read-back, the client's own words", async () => {
	const { provider, fake } = setup();
	const ref = made(await create(provider));
	const connected = made(await provider.connect(ref));
	await connected.close();
	const gets = fake.calls.filter(([name]) => name === "get").length;
	const after = await connected.client.call("exec.run", { argv: ["true"], timeoutMs: 1_000 });
	assert.equal(after.error?.code, "gone");
	assert.match(after.error.message, /the connection was closed/);
	assert.equal(fake.calls.filter(([name]) => name === "get").length, gets, "no read of the machine");
});

test("a stream that ends on a computer still running keeps the stream's words", async () => {
	const { provider, fake } = setup();
	const ref = made(await create(provider));
	const connected = made(await provider.connect(ref));
	for (const bridge of only(fake).bridges) bridge.exit(255);
	await turns();
	const after = await connected.client.call("exec.run", { argv: ["true"], timeoutMs: 1_000 });
	assert.equal(after.error?.code, "gone");
	assert.match(after.error.message, /the daemon's stream (ended|closed)/);
	await connected.close();
});

test("list finds this provider's machines by labels; attach by id or labels reads the spec back; one that drifted is refused and left running", async () => {
	const { provider, fake } = setup();
	const a = made(await create(provider, { ...SPEC, labels: { team: "a" } }));
	made(await create(provider, { ...SPEC, labels: { team: "b" } }));
	fake.add({ labels: { team: "a" } });
	const listed = made(await provider.list({ team: "a" }));
	assert.deepEqual(listed.map((info) => info.ref), [{ id: a.id, name: a.name }]);
	assert.equal(listed[0].network, "none");
	assert.equal(listed[0].state, "running");
	const byId = made(await provider.attach({ id: a.id }));
	assert.deepEqual({ image: byId.spec.image, user: byId.spec.user, network: byId.spec.network, kind: byId.spec.kind }, { image: "img", user: "2510:2510", network: "none", kind: "linux" });
	assert.deepEqual([byId.spec.snapshot, byId.spec.cpus, byId.spec.memoryMb], [undefined, undefined, undefined], "the image is the one create asked for (its label); no vendor size or snapshot is read back");
	assert.equal(made(await provider.attach({ labels: { team: "a" } })).id, a.id);
	assert.equal((await provider.attach({ labels: { team: "c" } })).error?.code, "not_found");
	fake.machines.get(a.id).box.interfaces = ["lo", "eth0"];
	const drifted = await provider.attach({ id: a.id });
	assert.equal(drifted.error?.code, "refused");
	assert.equal(fake.machines.get(a.id).deleted, false);
});

test("network() reads the network from inside (the probe) and refuses any change: it is fixed at create", async () => {
	const { provider, fake } = setup();
	const ref = made(await create(provider));
	const probes = () => fake.requests.filter(({ method, params }) => method === "exec.run" && params.argv[1] === "probe").length;
	const before = probes();
	assert.equal(made(await provider.network(ref)), "none");
	assert.ok(probes() > before, "the probe from inside is the network's truth, with no vendor read-back");
	only(fake).box.reached = ["1.1.1.1:443"];
	assert.match(made(await provider.network(ref)).other, /created none, yet from inside: .*an answer from 1\.1\.1\.1:443/, "a probe that reaches out is no network none");
	only(fake).box.reached = [];
	assert.equal(made(await provider.network(ref, "none")), "none", "the network it already has answers ok");
	for (const policy of ["open", { allow: ["example.com"] }]) {
		const refused = await provider.network(ref, policy);
		assert.equal(refused.error?.code, "refused");
		assert.match(refused.error.message, /fixed at create/);
	}
});

// --- network open and a list: init's egress proxy ---

const NETWORK_LABEL = "agentrun.computer.network";
const POLICY = "/opt/agentrun/egress/policy";
const RELAY = "127.0.0.1:3128";
/** The fake with every network form declared, as Agent37, E2B, Modal and Daytona declare them. */
const OPEN = { descriptor: NETWORK_DESCRIPTOR };
const LIST = { allow: ["Example.com", "93.184.215.0/24"] };
const policyReads = (fake) => fake.requests.filter(({ method, params }) => method === "files.read" && params.path === POLICY).length;

test("a descriptor's network forms are what the adapter declares and takes; a form it does not declare is refused at check() in words naming the provider and the choices, never widened or narrowed", () => {
	const open = setup(OPEN).provider;
	assert.deepEqual(open.capabilities().network, ["none", "open", "allow"]);
	assert.deepEqual(open.capabilities().allow, { domains: { max: 256, ports: [80, 443] }, cidrs: { max: 256, ports: [80, 443] }, mixed: true }, "a list's bounds: Docker's, ports 80 and 443");
	for (const network of ["none", "open", LIST]) assert.deepEqual(open.check({ ...SPEC, network }), [], JSON.stringify(network));
	const bad = open.check({ ...SPEC, network: { allow: ["*.com.", "example.com"] } });
	assert.deepEqual(bad.map(({ field }) => field), ["network"], "a malformed list is refused, in the list's own words");
	assert.match(bad[0].message, /Fakehost's allowlist|not a name|wildcard|entry/i);
	const words = (descriptor, network) => setup({ descriptor }).provider.check({ ...SPEC, network }).map(({ field, message }) => `${field}: ${message}`);
	assert.deepEqual(words(FAKE_DESCRIPTOR, "open"), ["network: Fakehost can't open the network; choose none"]);
	assert.deepEqual(words(FAKE_DESCRIPTOR, LIST), ["network: Fakehost can't limit the network to a list; choose none"]);
	const noList = { ...FAKE_DESCRIPTOR, network: ["none", "open"] };
	assert.deepEqual(words(noList, LIST), ["network: Fakehost can't limit the network to a list; choose none or open"], "the lead's words");
	assert.equal(setup({ descriptor: noList }).provider.capabilities().allow, undefined, "no list's bounds where no list is declared");
	assert.deepEqual(words(noList, "open"), []);
	assert.deepEqual(words(NETWORK_DESCRIPTOR, "wide"), ["network: network is required: none, open or a list ({ allow: [names or CIDRs] })"]);
	// The proxy runs as nobody, so the programs' user may not be nobody where it runs: then they could signal it.
	const users = setup(OPEN, { facts: USER_FACTS }).provider;
	for (const user of ["65534", "1000:65534"]) {
		assert.deepEqual(users.check({ ...SPEC, network: "open", user }).map(({ field }) => field), ["user"], user);
		assert.deepEqual(users.check({ ...SPEC, user }), [], `${user} under none: no proxy`);
	}
});

test("create under open: the machine is asked for egress, carries the form in a label, init is given --network open; the read-back finds init's relay answering, nothing answering directly, and the proxy's policy; list, attach and network() read open back", async () => {
	const { provider, fake } = setup(OPEN);
	const ref = made(await create(provider, { ...SPEC, network: "open" }));
	const m = only(fake);
	assert.equal(m.request.egress, true, "the machine gets the vendor's egress, for the proxy");
	assert.equal(m.request.labels[NETWORK_LABEL], "open");
	assert.equal(m.init.network, "open", "init starts the proxy for open");
	const start = fake.events.find(({ machine, what }) => machine === m.id && what === "run boot");
	assert.ok(start, "a child host's start");
	assert.ok(policyReads(fake) >= 1, "the policy beside the proxy's socket is read back");
	const probe = fake.requests.find(({ method, params }) => method === "exec.run" && params.argv[1] === "probe" && params.argv.includes("--connect"));
	assert.ok(probe.params.argv.includes(RELAY), "the probe tries init's relay too");
	assert.deepEqual(ref.notes, [INSTALLER_NOTE]);
	const [info] = made(await provider.list({}));
	assert.equal(info.network, "open");
	assert.equal(made(await provider.attach({ id: ref.id })).spec.network, "open");
	assert.equal(made(await provider.network(ref)), "open");
	assert.equal(made(await provider.network(ref, "open")), "open", "the network it has answers ok");
	for (const policy of ["none", LIST]) {
		const refused = await provider.network(ref, policy);
		assert.equal(refused.error?.code, "refused");
		assert.match(refused.error.message, /fixed at create/);
	}
	// From inside, against what the label records: each is drift, and network() says so.
	m.box.reached = ["1.1.1.1:443"];
	assert.match(made(await provider.network(ref)).other, /created open, yet from inside: .*direct answer from 1\.1\.1\.1:443/);
	m.box.reached = [];
	m.box.relay = "down";
	assert.match(made(await provider.network(ref)).other, /relay at 127\.0\.0\.1:3128 did not answer/);
	delete m.box.relay;
	m.box.policy = "allow:example.com";
	assert.match(made(await provider.network(ref)).other, /the egress proxy serves "allow:example\.com"/);
	delete m.box.policy;
	m.box.interfaces = ["lo", "eth0"];
	assert.match(made(await provider.network(ref)).other, /eth0/, "the netns is lo alone under open too");
});

test("create under a list: the form, normalized, goes to the label and to init; list, attach and network() read the list back; a retry with another list is refused as exists", async () => {
	const { provider, fake } = setup(OPEN);
	const spec = { ...SPEC, network: LIST };
	const ref = made(await provider.create(spec, { requestId: "listed" }));
	const m = only(fake);
	assert.equal(m.request.egress, true);
	assert.equal(m.request.labels[NETWORK_LABEL], "allow:example.com,93.184.215.0/24");
	assert.equal(m.init.network, "allow:example.com,93.184.215.0/24");
	const read = { allow: ["example.com", "93.184.215.0/24"] };
	assert.deepEqual(made(await provider.list({})).map((info) => info.network), [read]);
	assert.deepEqual(made(await provider.attach({ id: ref.id })).spec.network, read);
	assert.deepEqual(made(await provider.network(ref)), read);
	assert.deepEqual(made(await provider.network(ref, LIST)), read, "the same list, as given, answers ok");
	assert.equal((await provider.network(ref, { allow: ["example.org"] })).error?.code, "refused");
	assert.equal(made(await provider.create(spec, { requestId: "listed" })).id, ref.id, "a retry of the same list finds it");
	const other = await provider.create({ ...SPEC, network: { allow: ["example.org"] } }, { requestId: "listed" });
	assert.equal(other.error?.code, "exists", other.error?.message);
	assert.equal(fake.machines.size, 1);
});

test("a computer whose network does not read back as created is refused at create and deleted: a direct answer, init's relay down, the proxy serving another form", async () => {
	for (const [box, words] of [
		[{ reached: ["1.1.1.1:443"] }, /declared open through the egress proxy alone, read back a direct answer from 1\.1\.1\.1:443/],
		[{ relay: "down" }, /init's relay at 127\.0\.0\.1:3128 did not answer from inside/],
		[{ policy: "allow:example.com" }, /declared open, the egress proxy serves "allow:example\.com"/],
	]) {
		const { provider, fake } = setup(OPEN, { box });
		const refused = await create(provider, { ...SPEC, network: "open" });
		assert.equal(refused.error?.code, "refused", JSON.stringify(box));
		assert.match(refused.error.message, words);
		await nothingLeft(fake, JSON.stringify(box));
	}
});

test("create under none, with every form declared, is as before: no egress, no network label, no --network for init, no proxy policy read", async () => {
	const { provider, fake } = setup(OPEN);
	const ref = made(await create(provider));
	const m = only(fake);
	assert.equal(m.request.egress, false);
	assert.equal(m.request.labels[NETWORK_LABEL], undefined);
	assert.equal(m.init.network, "", "no proxy");
	assert.equal(policyReads(fake), 0);
	const probe = fake.requests.find(({ method, params }) => method === "exec.run" && params.argv[1] === "probe" && params.argv.includes("--connect"));
	assert.ok(!probe.params.argv.includes(RELAY), "the tripwire's probe tries the configured targets alone");
	assert.deepEqual(ref.notes, [INSTALLER_NOTE]);
	assert.deepEqual(await ref.tripwire, { ok: true, value: undefined });
	assert.equal(made(await provider.network(ref)), "none");
});

test("pid1 under open: the entrypoint gives init --network open after its other flags, and the read-back holds", async () => {
	const { provider, fake } = setup(OPEN, { facts: { daemon: "pid1" } });
	made(await create(provider, { ...SPEC, network: "open" }));
	const m = only(fake);
	assert.equal(m.request.egress, true);
	assert.deepEqual(m.request.command.slice(-2), ["--network", "open"]);
	assert.equal(m.init.network, "open");
	const plain = setup(OPEN, { facts: { daemon: "pid1" } });
	made(await create(plain.provider));
	assert.ok(!only(plain.fake).request.command.includes("--network"), "none: no --network");
});

/** The operator's public egress in these tests: an address in the documentation range. */
const PUBLIC_EGRESS = "192.0.2.40:8443";

test("publicEgress: init's egress proxy is given it under open and a list, on a child and a pid1 host alike; under none, with no proxy, init is given none; unset or empty, none", async () => {
	for (const facts of [{}, { daemon: "pid1" }]) {
		const what = facts.daemon ?? "child";
		for (const [network, form] of [
			["open", "open"],
			[LIST, "allow:example.com,93.184.215.0/24"],
		]) {
			const { provider, fake } = setup({ ...OPEN, publicEgress: PUBLIC_EGRESS }, { facts });
			made(await create(provider, { ...SPEC, network }));
			const m = only(fake);
			assert.deepEqual({ network: m.init.network, publicEgress: m.init.publicEgress }, { network: form, publicEgress: PUBLIC_EGRESS }, `${what} ${form}`);
			if (facts.daemon === "pid1") assert.deepEqual(m.request.command.slice(-4), ["--network", form, "--public-egress", PUBLIC_EGRESS], "after the network form it goes with");
		}
		const none = setup({ ...OPEN, publicEgress: PUBLIC_EGRESS }, { facts });
		made(await create(none.provider));
		assert.deepEqual({ network: only(none.fake).init.network, publicEgress: only(none.fake).init.publicEgress }, { network: "", publicEgress: "" }, `${what} none: no proxy, so no public egress`);
		if (facts.daemon === "pid1") assert.ok(!only(none.fake).request.command.includes("--public-egress"), "computerd refuses --public-egress without --network");
		for (const publicEgress of [undefined, ""]) {
			const unset = setup({ ...OPEN, ...(publicEgress === undefined ? {} : { publicEgress }) }, { facts });
			made(await create(unset.provider, { ...SPEC, network: "open" }));
			assert.deepEqual({ network: only(unset.fake).init.network, publicEgress: only(unset.fake).init.publicEgress }, { network: "open", publicEgress: "" }, `${what} ${JSON.stringify(publicEgress)}: none`);
		}
	}
});

test("publicEgress is read at construction: a malformed one throws in words naming the shape, before any machine is made", () => {
	for (const publicEgress of ["gate.example:8443", "192.0.2.40", "192.0.2.40:0", "192.0.2.40:65536", "192.0.2.40:08443", "192.0.2.040:8443", "[2001:db8::1]:8443", "192.0.2.40:8443:1", " 192.0.2.40:8443", "192.0.2.40:8443\n"]) {
		assert.throws(() => setup({ ...OPEN, publicEgress }), /the public egress is <IPv4>:<port>, such as 192\.0\.2\.40:8443, a port from 1 to 65535; not "/, JSON.stringify(publicEgress));
	}
	assert.doesNotThrow(() => setup({ ...OPEN, publicEgress: PUBLIC_EGRESS }));
});

test("initFlags gives --public-egress after the network form it goes with, and never without one", () => {
	assert.deepEqual(initFlags({ deadline: "t", user: "2510:2510", network: "open", publicEgress: PUBLIC_EGRESS, windowManager: true }), ["--deadline", "t", "--user", "2510:2510", "--own-network", "--network", "open", "--public-egress", PUBLIC_EGRESS, "--window-manager"]);
	assert.deepEqual(initFlags({ deadline: "t", user: "2510:2510", publicEgress: PUBLIC_EGRESS }), ["--deadline", "t", "--user", "2510:2510", "--own-network"], "no network form, no proxy: computerd refuses one alone");
	assert.deepEqual(initFlags({ deadline: "t", user: "2510:2510", network: "open" }), ["--deadline", "t", "--user", "2510:2510", "--own-network", "--network", "open"], "unset: as before");
});

test("Archil under open and under none: the root still gets egress and mounts before init starts, and init gets the network form alone under open", async () => {
	for (const network of ["none", "open"]) {
		const { provider, fake } = setup(OPEN, { box: { reached: [] } });
		const ref = made(await create(provider, { ...ARCHIL_SPEC, network }));
		const m = only(fake);
		assert.equal(m.request.egress, true, `${network}: the root reaches Archil`);
		const runs = runsOf(fake, m.id);
		assert.ok(runs.indexOf("run mount") < runs.indexOf("run serve") && runs.indexOf("run serve") < runs.indexOf("run start"), runs.join(", "));
		assert.equal(m.init.network, network === "open" ? "open" : "");
		const [info] = made(await provider.list({ "agentrun.run": "r1" }));
		assert.equal(info.network, network);
		assert.equal(info.mount.kind, "archil");
		assert.equal(made(await provider.network(ref)), network);
	}
});

test("the pid1 entrypoint, run by sh, gives init --network and the form where one is given, and nothing where none is", () => {
	const root = mkdtempSync(join(tmpdir(), "computer-entrypoint-"));
	try {
		const home = join(root, "work");
		mkdirSync(home);
		const daemon = join(root, "computerd");
		writeFileSync(daemon, '#!/bin/sh\necho "args=$*"\n');
		chmodSync(daemon, 0o755);
		writeFileSync(`${daemon}.installed`, "n0nce\n");
		const run = (network) => {
			const words = [...hostedCommands({ deadline: "2030-01-01T00:00:00.000Z", atomic: true, waitS: 5, nonce: "n0nce", network }).entrypoint];
			words[4] = daemon;
			words[6] = home;
			return execFileSync(words[0], words.slice(1), { cwd: "/", env: { PATH: process.env.PATH }, encoding: "utf8" }).trim();
		};
		const base = "args=init --deadline 2030-01-01T00:00:00.000Z --user 2510:2510 --own-network";
		assert.equal(run("open"), `${base} --network open`);
		assert.equal(run("allow:example.com,93.184.215.0/24"), `${base} --network allow:example.com,93.184.215.0/24`);
		assert.equal(run(""), base);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("init's flags carry --window-manager last where asked, as the entrypoint and a dial machine's AGENTRUN_INIT_ARGS give them, and the child's start as its ninth word", () => {
	const deadline = "2030-01-01T00:00:00.000Z";
	assert.deepEqual(initFlags({ deadline, windowManager: true }), ["--deadline", deadline, "--user", "2510:2510", "--own-network", "--window-manager"]);
	assert.deepEqual(initFlags({ deadline, network: "open", windowManager: true }).slice(-3), ["--network", "open", "--window-manager"]);
	assert.ok(!initFlags({ deadline }).includes("--window-manager"));
	assert.deepEqual(hostedCommands({ deadline, display: ":0", windowManager: true }).entrypoint.slice(-1), ["--window-manager"]);
	const { start } = hostedCommands({ deadline, display: ":0", windowManager: true });
	assert.deepEqual(start.slice(start.indexOf(DAEMON) + 5), [":0", "", "", "1"]);
	const init = start.find((word) => word.startsWith("# agentrun-computer: init"));
	assert.match(init, /g=\$\{9-\}/);
	assert.match(init, /\$\{g:\+--window-manager\}/, "init takes it as --window-manager");
});

test("a child's start gives init the network form as its eighth word, after the display and the maximum, empty where not given", () => {
	const at = (options) => {
		const { start } = hostedCommands({ deadline: "2030-01-01T00:00:00.000Z", ...options });
		// start: [..., INIT, "sh", d, t, w, h, r, v?, m?, n?]: the words after the daemon's own, home and the socket's folder.
		return start.slice(start.indexOf(DAEMON) + 5);
	};
	assert.deepEqual(at({ network: "open" }), ["", "", "open"]);
	assert.deepEqual(at({ display: ":0", maxDeadline: "2030-01-02T00:00:00.000Z", network: "open" }), [":0", "2030-01-02T00:00:00.000Z", "open"]);
	assert.deepEqual(at({ display: ":0" }), [":0", ""], "no form, no eighth word");
	assert.deepEqual(at({}), []);
	const init = hostedCommands().start.find((word) => word.startsWith("# agentrun-computer: init"));
	assert.match(init, /n=\$\{8-\}/);
	assert.match(init, /\$\{n:\+--network "\$n"\}/, "init takes it as --network");
});

test("testConnection lists by the adapter's label and counts this provider's machines, making nothing", async () => {
	const { provider, fake } = setup();
	made(await create(provider));
	fake.add({ labels: { [COMPUTER]: "1", [NAME]: "someone-else" } });
	assert.match(made(await provider.testConnection()).detail, /^Fakehost answered: 1 computer of this provider$/);
});

test("a listing as the vendor reads it (more machines than carry the labels): list keeps those with the labels, each read by get; attach and a retry find theirs, and testConnection counts", async () => {
	const { provider, fake } = setup();
	const a = made(await provider.create({ ...SPEC, labels: { team: "a" } }, { requestId: "listing-a" }));
	const b = made(await create(provider, { ...SPEC, labels: { team: "b" } }));
	// The listing filters by the adapter's label alone: the adapter keeps those that carry the rest.
	const listing = fake.host.list;
	fake.host.list = async (labels, ctx) => listing({ [COMPUTER]: "1" }, ctx);
	const gets = () => fake.calls.filter(([name]) => name === "get").length;
	let before = gets();
	const listed = made(await provider.list({ team: "a" }));
	assert.deepEqual(listed.map((info) => [info.ref.id, info.network, info.state]), [[a.id, "none", "running"]]);
	assert.equal(gets(), before + 1, "one get, of the one listed machine that carries the labels: the listing finds, get answers");
	fake.machines.get(b.id).state = "stopped";
	assert.deepEqual(made(await provider.list({ team: "b" })).map((info) => [info.ref.id, info.state]), [[b.id, "stopped"]], "a stopped machine is listed, as the janitor needs");
	fake.machines.get(b.id).state = "gone";
	assert.deepEqual(made(await provider.list({ team: "b" })), [], "a gone one is not");
	fake.machines.get(b.id).state = "running";
	assert.equal(made(await provider.attach({ labels: { team: "a" } })).id, a.id);
	assert.equal(made(await provider.create({ ...SPEC, labels: { team: "a" } }, { requestId: "listing-a" })).id, a.id, "a retry reads its computer by get");
	before = gets();
	assert.match(made(await provider.testConnection()).detail, /^Fakehost answered: 2 computers of this provider$/);
	assert.equal(gets(), before, "Settings' test reads the listing alone");
	assert.equal(fake.creates(), 2);
});

// --- Archil ---

const TOKEN = "tok-hosted-archil-0123456789abcdef";
const MOUNT = { kind: "archil", disk: "dsk-00000000000baf76", region: "aws-us-east-1", folder: "agents/a1/runs/r1/work", token: TOKEN };
const ARCHIL_SPEC = { image: "agentrun-archil", lifetimeMs: 600_000, network: "none", labels: { "agentrun.run": "r1", "agentrun.epoch": "3" }, mount: MOUNT };
const noToken = (value, what) => assert.ok(!JSON.stringify(value ?? null).includes(TOKEN), `${what} holds the token`);

test("Archil: install, then preflight, mount with the token on stdin alone, and serve, as root, before init starts; the mount read back; list reports it; the install marked on its own", async () => {
	const { provider, fake } = setup({}, { box: { reached: [] } });
	const marks = [];
	const ref = made(await create(provider, ARCHIL_SPEC, { mark: (step) => marks.push(step) }));
	const m = only(fake);
	assert.equal(m.request.egress, true, "egress: the vendor's network is root's, to reach Archil");
	const runs = runsOf(fake, m.id);
	const at = (what) => runs.indexOf(what);
	for (const what of ["run install", "run preflight", "run mount", "run serve", "run start"]) assert.ok(runs.includes(what), `${what}: ${runs.join(", ")}`);
	assert.ok(!runs.includes("run boot"), "the install stays a command of its own: the folder is mounted between it and init's start");
	assert.ok(at("run install") < at("run preflight") && at("run preflight") < at("run mount") && at("run mount") < at("run serve") && at("run serve") < at("run start"), runs.join(", "));
	const step = (name) => marks.indexOf(name);
	assert.ok(step("upload") >= 0 && step("upload") < step("install") && step("install") < step("mount") && step("mount") < step("init"), `computer.vendor.install, then the mount, then init: ${marks.join(", ")}`);
	const mount = fake.rootRuns.find(({ verb }) => verb === "mount");
	assert.equal(mount.stdin.trim(), TOKEN, "the token on stdin");
	noToken(mount.argv, "the mount's argv");
	noToken(m.request, "the machine's request");
	noToken(ref, "the create's answer");
	const [info] = made(await provider.list({ "agentrun.run": "r1" }));
	assert.equal(info.network, "none", "the tools' network is init's own");
	assert.equal(info.mount.kind, "archil");
	noToken(info, "the listing");
});

test("Archil: the mount's label records the folder's agent alone, since agentrun.run holds its run; list and attach read the whole folder back", async () => {
	const { provider, fake } = setup({}, { box: { reached: [] } });
	const ref = made(await create(provider, ARCHIL_SPEC));
	const m = only(fake);
	assert.equal(m.labels["agentrun.mount"], JSON.stringify({ kind: "archil", disk: MOUNT.disk, region: MOUNT.region, agent: "a1" }));
	const [info] = made(await provider.list({ "agentrun.run": "r1" }));
	assert.deepEqual({ ...info.mount, exclusive: undefined, epoch: undefined }, { kind: "archil", disk: MOUNT.disk, region: MOUNT.region, folder: MOUNT.folder, exclusive: undefined, epoch: undefined });
	const attached = made(await provider.attach({ id: ref.id }));
	assert.equal(attached.spec.mount.folder, MOUNT.folder);
	noToken(attached.spec.mount, "the attached spec's mount");
});

test("an attach that finds everything but the run's folder as it was made says so in a field; one that finds anything else amiss does not", async () => {
	for (const [change, folderOnly] of [
		[(m) => (m.box.mounted = undefined), true],
		[(m) => (m.box.mounted = { ...m.box.mounted, folder: "agents/a1/runs/r2/work" }), true],
		[(m) => { m.box.mounted = undefined; m.box.uid = 0; }, undefined],
		[(m) => (m.labels = {}), undefined],
	]) {
		const { provider, fake } = setup({}, { box: { reached: [] } });
		const ref = made(await create(provider, ARCHIL_SPEC));
		change(only(fake));
		const { error } = await provider.attach({ id: ref.id });
		assert.deepEqual([error?.standing, error?.folderOnly], ["other", folderOnly], JSON.stringify(error));
	}
});

test("a stopped machine holding a run's folder, on a host that does not park by pause, is refused by attach, never gone: stopped can be paused or asleep there", async () => {
	const { provider, fake } = setup({}, { box: { reached: [] } });
	const ref = made(await create(provider, ARCHIL_SPEC));
	only(fake).state = "stopped";
	const read = await provider.attach({ id: ref.id });
	assert.equal(read.ok, false);
	assert.equal(read.error.code, "refused");
	assert.match(read.error.message, /is stopped, so its mount cannot be read back from inside/);
});

/** The adapter's own labels at their longest: a name of its making, and a deadline and its cap as ISO times. */
const ownLongest = (image, more = {}) => ({ [COMPUTER]: "1", [NAME]: "computer-000000000000", [DEADLINE]: new Date(0).toISOString(), "agentrun.computer.image": image, [MAX]: new Date(0).toISOString(), ...more });
const pairBytes = (labels) => Object.entries(labels).reduce((sum, [key, value]) => sum + Buffer.byteLength(key) + Buffer.byteLength(value), 0);

test("facts.labels.count: the adapter counts the caller's labels with its own as create gives them, at check() with no host call, and create refuses the same words before any host call", async () => {
	const own = Object.keys(ownLongest(SPEC.image)).length;
	const { provider, fake } = setup({}, { facts: { labels: { count: own + 2 } } });
	assert.deepEqual(provider.check({ ...SPEC, labels: { a: "1", b: "2" } }), [], "at the bound");
	const spec = { ...SPEC, labels: { a: "1", b: "2", c: "3" } };
	const over = provider.check(spec);
	assert.deepEqual(over, [{ field: "labels", message: `a Fakehost computer carries at most ${own + 2} labels, the adapter's own among them, and this one's would carry ${own + 3}, ${own} of them the adapter's: give at most 2 labels` }]);
	assert.deepEqual(fake.calls, [], "check made no host call");
	const refused = await create(provider, spec);
	assert.equal(refused.error?.code, "refused");
	assert.equal(refused.error.message, `labels: ${over[0].message}`);
	assert.deepEqual(fake.calls, [], "create made no host call");
	// An Archil mount's label and a GPU's count as create gives them; a count past the bound is the labels' to fix, even on an Archil computer.
	const archil = setup({}, { facts: { labels: { count: own + 1 + Object.keys(ARCHIL_SPEC.labels).length } } });
	assert.deepEqual(archil.provider.check(ARCHIL_SPEC), []);
	const more = archil.provider.check({ ...ARCHIL_SPEC, labels: { ...ARCHIL_SPEC.labels, a: "1" } });
	assert.deepEqual(more.map(({ field }) => field), ["labels"]);
	assert.match(more[0].message, new RegExp(`, ${own + 1} of them the adapter's`));
	const gpu = setup({ ...WITH_GPU }, { facts: { labels: { count: own + 1 } } });
	assert.deepEqual(gpu.provider.check({ ...SPEC, gpu: H100 }), []);
	assert.match(gpu.provider.check({ ...SPEC, gpu: H100, labels: { a: "1" } })[0]?.message ?? "", new RegExp(`, ${own + 1} of them the adapter's: give at most 0 labels`));
});

test("facts.labels.bytes: the adapter prices the caller's labels with its own at their longest, names and values, at check() and at create, before any host call", async () => {
	const own = pairBytes(ownLongest(SPEC.image));
	const pairs = setup({}, { facts: { labels: { bytes: own + 10 } } });
	assert.deepEqual(pairs.provider.check({ ...SPEC, labels: { a: "123456789" } }), [], "10 bytes fit");
	const over = pairs.provider.check({ ...SPEC, labels: { a: "1234567890" } });
	assert.deepEqual(over.map(({ field }) => field), ["labels"]);
	assert.match(over[0].message, new RegExp(`a Fakehost computer's labels come to at most ${own + 10} bytes, names and values together, and this computer's would come to ${own + 11} \\(.*\\ba 11\\b.*\\): give a shorter image, mount folder or labels`));
	assert.deepEqual(pairs.provider.check({ ...SPEC, image: "img2", labels: { a: "123456789" } }).map(({ field }) => field), ["labels"], "the image is one of the adapter's own labels");
	const refused = await create(pairs.provider, { ...SPEC, labels: { a: "1234567890" } });
	assert.equal(refused.error?.code, "refused");
	assert.match(refused.error.message, /labels: .*come to at most/);
	assert.deepEqual(pairs.fake.calls, [], "no host call");
	// Archil: the mount's own label is priced too, and the mount is the field.
	const archilOwn = pairBytes(ownLongest(ARCHIL_SPEC.image, { "agentrun.mount": JSON.stringify({ kind: "archil", disk: MOUNT.disk, region: MOUNT.region, agent: "a1" }) })) + pairBytes(ARCHIL_SPEC.labels);
	const archil = setup({}, { facts: { labels: { bytes: archilOwn } } });
	assert.deepEqual(archil.provider.check(ARCHIL_SPEC), [], "an Archil computer's labels at the bound fit");
	const long = archil.provider.check({ ...ARCHIL_SPEC, mount: { ...MOUNT, folder: "agents/a12/runs/r1/work" } });
	assert.deepEqual(long.map(({ field }) => field), ["mount"]);
	assert.match(long[0].message, /agentrun\.mount \d+/);
	noToken(long, "the refusal of the labels' size");
	// A GPU computer's label is priced too.
	const gpuOwn = pairBytes(ownLongest(SPEC.image, { [GPU_LABEL]: "H100:1" }));
	const gpu = setup({ ...WITH_GPU }, { facts: { labels: { bytes: gpuOwn } } });
	assert.deepEqual(gpu.provider.check({ ...SPEC, gpu: H100 }), [], "at the bound");
	assert.match(gpu.provider.check({ ...SPEC, gpu: H100, labels: { a: "" } })[0].message, new RegExp(`${GPU_LABEL} 27`));
});

/**
 * A vendor whose labels are tight (a cap on their count, short values), its host declaring facts.labels.packed and
 * storing, reading and listing labels as the adapter gives them: it never packs. Its create refuses labels past the
 * room, as the vendor would.
 */
function packedHost(fake, room) {
	return {
		...fake.host,
		facts: { ...fake.host.facts, labels: room },
		/** Each create's request, as the adapter gave it. */
		requests: [],
		async create(req, ctx) {
			this.requests.push(req);
			const entries = Object.entries(req.labels);
			if (room.count !== undefined && entries.length > room.count) throw new Error(`400: a machine takes at most ${room.count} tags, not ${entries.length}`);
			const long = entries.find(([, value]) => Buffer.byteLength(value) > (room.packed.valueBytes ?? Number.POSITIVE_INFINITY));
			if (long) throw new Error(`400: the tag ${long[0]} is longer than ${room.packed.valueBytes} bytes`);
			return fake.host.create(req, ctx);
		},
	};
}

test("facts.labels.packed is the adapter's to keep: a host that declares it and never packs (it stores and lists labels as given) passes the provider's Core cases in 5 tags of 256 bytes, and leaves nothing behind", async () => {
	const { conformanceCases, runConformance } = await import("../dist/conformance/index.js");
	const cases = conformanceCases.filter((one) => one.group === "provider" && one.level === "core" && one.id !== "provider.deadline");
	const host = packedHost(fakeHost(), { count: 5, packed: { valueBytes: 256 } });
	const report = await runConformance(new HostedProvider(host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS }), { image: "img", cases, caseTimeoutMs: 20_000, cleanupTimeoutMs: 5_000 });
	assert.ok(report.results.length >= 3, report.results.map(({ id }) => id).join(" "));
	assert.deepEqual(
		report.results.filter(({ status }) => status !== "pass").map(({ id, status, reason }) => `${id} ${status}: ${reason}`),
		[],
	);
	assert.ok(host.requests.length > 0 && host.requests.every((req) => Object.keys(req.labels).length <= 5), "every create gave the host labels that fit its 5 tags");
	assert.deepEqual(report.cleanup.sweep.stillThere, [], "the end-of-run sweep finds the run's label in the packed tags");
});

test("facts.labels.packed: the adapter's real labels (a deadline, an image ref, a list, an Archil mount) round-trip exactly under a 5-tag cap, Kubernetes' rules, Cloudflare's names and a string list; a map that can't fit is refused in words", async () => {
	const { packLabels, unpackLabels } = VALUES;
	const image = "ghcr.io/parcha-ai/agentrun-box@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
	const spec = { ...ARCHIL_SPEC, image, network: { allow: ["api.github.com", "registry.npmjs.org", "93.184.215.0/24"] } };
	const { fake } = setup(OPEN, { box: { reached: [] } });
	const host = packedHost(fake, { count: 5, packed: { valueBytes: 256 } });
	// Made whole on a packed host: every label the adapter reads back by get came back exactly.
	made(await create(new HostedProvider(host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS }), spec));
	assert.ok(Object.keys(only(fake).labels).length <= 5, "stored in 5 tags");
	const [{ name }] = host.requests;
	const labels = unpackLabels(host.requests[0].labels);
	assert.ok(labels[DEADLINE] && labels["agentrun.computer.image"] === image && labels[NETWORK_LABEL].startsWith("allow:") && labels["agentrun.mount"], JSON.stringify(labels));
	const DNS = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
	const K8S_VALUE = /^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$/;
	const shapes = [
		// Vercel: 5 tags, values of 256.
		["a 5-tag cap", { count: 5, packed: { valueBytes: 256 } }, (stored) => assert.ok(Object.keys(stored).length <= 5)],
		// Kubernetes: names and values of [A-Za-z0-9._-], letters or digits at both ends, at most 63.
		["Kubernetes", { packed: { valueBytes: 63 } }, (stored) => Object.entries(stored).forEach(([key, value]) => assert.ok(DNS.test(key) && key.length <= 63 && K8S_VALUE.test(value) && value.length <= 63, `${key}=${value}`))],
		// Cloudflare: 10 labels, names of 16 bytes, values of 64.
		["Cloudflare", { count: 10, packed: { valueBytes: 64 } }, (stored) => Object.entries(stored).forEach(([key, value]) => assert.ok(key.length <= 16 && value.length <= 64))],
	];
	for (const [what, room, holds] of shapes) {
		const packed = packLabels(labels, name, room);
		assert.equal(packed.problem, undefined, what);
		holds(packed.labels);
		assert.deepEqual(unpackLabels(packed.labels), labels, `${what}: read back exactly`);
	}
	// Fly: a list of strings of at most 64, each name=value; read back in any order.
	const list = Object.entries(packLabels(labels, name, { packed: { valueBytes: 52 } }).labels).map(([key, value]) => `${key}=${value}`);
	assert.ok(list.every((entry) => entry.length <= 64), list.join(" "));
	const fromList = Object.fromEntries(list.reverse().map((entry) => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)]));
	assert.deepEqual(unpackLabels(fromList), labels, "a string list: read back exactly");
	assert.equal(unpackLabels({ [NAME]: name, run: "r1" }), undefined, "labels not packed are no packed map");
	// Too little room: refused in words at check(), and at create before any host call; an Archil computer's mount is the field.
	const tight = packedHost(fakeHost(OPEN), { count: 3, packed: { valueBytes: 63 } });
	const refused = new HostedProvider(tight, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS }).check(spec);
	assert.deepEqual(refused.map(({ field }) => field), ["mount"]);
	assert.match(refused[0].message, /^a Fakehost computer keeps its labels packed, and its labels pack into \d+ labels of \d+ bytes in all, past the 3 labels it keeps: give a shorter image, mount folder, network list or labels$/);
	assert.match(packLabels(labels, name, { packed: { valueBytes: 10 } }).problem, /values hold at most 10 bytes, too few for the name computer-[0-9a-f]{12}/);
	const small = setup({}, { facts: { labels: { bytes: 100, packed: {} } } });
	// A digest's hex, which deflate barely shrinks.
	const none = await create(small.provider, { ...SPEC, labels: { note: createHash("sha512").update("note").digest("hex") } });
	assert.equal(none.error?.code, "refused");
	assert.match(none.error.message, /^labels: a Fakehost computer keeps its labels packed, and its labels pack into 2 labels of \d+ bytes in all, past the 100 bytes it keeps/);
	assert.deepEqual(small.fake.calls, [], "no host call");
	// A map past what unpackLabels inflates (1 MiB of JSON) is refused, though it deflates to almost nothing.
	assert.match(packLabels({ a: "x".repeat(1 << 20) }, name).problem, /as JSON, past the 1048576 a packed map holds/);
	const most = { a: "x".repeat((1 << 20) - 8) };
	assert.deepEqual(unpackLabels(packLabels(most, name).labels), most, "at the bound: read back");
});

test("facts.labels.packed at the edge: check() answers a spec the same every time, a computer made attaches, and create never gives the host labels that don't fit; one whose own deadlines pack a part longer is refused before any host call", async () => {
	const spec = { ...SPEC, image: "ghcr.io/parcha-ai/agentrun-box@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" };
	// The real map's one part, from a create on a packed host with room.
	const roomy = packedHost(fakeHost(), { packed: {} });
	made(await create(new HostedProvider(roomy, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS }), spec));
	const part = roomy.requests[0].labels["agentrun-0"].length;
	// The same map's one part against the dictionary, which a part too short for it plain falls back to.
	const dictionary = VALUES.packLabels(VALUES.unpackLabels(roomy.requests[0].labels), roomy.requests[0].name, { count: 2, packed: { valueBytes: part - 1 } }).labels["agentrun-0"].length;
	assert.ok(dictionary < part, `${dictionary} < ${part}`);
	// One name and one part: the part's room steps from below the dictionary's length to past the plain one, so some creates
	// land on each edge.
	const sizes = [];
	for (let valueBytes = dictionary - 10; valueBytes <= part + 10; valueBytes++) {
		const fake = fakeHost();
		const host = packedHost(fake, { count: 2, packed: { valueBytes } });
		const provider = new HostedProvider(host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
		// check() answers a spec the same every time: attach and a retry check it again.
		assert.equal(new Set(Array.from({ length: 10 }, () => JSON.stringify(provider.check(spec)))).size, 1, `${valueBytes}: one answer`);
		const result = await create(provider, spec);
		if (result.ok) {
			sizes.push(["made", valueBytes]);
			made(await provider.attach({ id: result.value.id }));
		} else {
			assert.equal(result.error.code, "refused", result.error.message);
			assert.match(result.error.message, /keeps its labels packed, and its labels pack into 3 labels/);
			assert.equal(host.requests.length, 0, `${valueBytes}: no labels that don't fit reach the host`);
			sizes.push(["refused", valueBytes]);
		}
	}
	assert.ok(sizes.some(([what]) => what === "made") && sizes.some(([what]) => what === "refused"), JSON.stringify(sizes));
});

test("Archil: a higher epoch fences the create: nothing mounted, init never starts, and the machine is deleted", async () => {
	const { provider, fake } = setup({}, { box: { reached: [] } });
	made(await create(provider, { ...ARCHIL_SPEC, labels: { "agentrun.run": "r1", "agentrun.epoch": "5" } }));
	const fenced = await create(provider, ARCHIL_SPEC);
	assert.equal(fenced.ok, false);
	noToken(fenced, "the refusal");
	const newest = [...fake.machines.values()].at(-1);
	assert.equal(newest.init, undefined, "init never started");
	assert.equal(newest.deleted, true);
});

test("a run's second computer of an earlier claim, its delete failing, does not stop the run's own from mounting the folder; it is still listed and let go when asked again", async () => {
	const { provider, fake } = setup({}, { box: { reached: [] } });
	const role = { "agentrun.run.role": "offload" };
	const second = made(await create(provider, { ...SPEC, labels: { "agentrun.run": "r1", "agentrun.epoch": "2", ...role } }));
	const del = fake.host.delete;
	let down = true;
	fake.host.delete = (id, ctx) => (down && id === second.id ? Promise.reject(new Error("down")) : del.call(fake.host, id, ctx));
	const own = made(await create(provider, ARCHIL_SPEC));
	assert.ok(runsOf(fake, own.id).includes("run mount"), "the folder is mounted");
	assert.deepEqual(fake.live().map((m) => m.id).sort(), [second.id, own.id].sort());
	assert.deepEqual(made(await provider.list({ "agentrun.run": "r1", ...role })).map((one) => one.ref.id), [second.id]);
	assert.equal((await provider.release(second, "delete")).ok, false);
	down = false;
	made(await provider.release(second, "delete"));
	assert.deepEqual(fake.live().map((m) => m.id), [own.id]);
});

const second = { "agentrun.run": "r1", "agentrun.run.role": "offload", "agentrun.run.server": "0123456789ab" };

test("releaseById deletes the computer whose own labels are the expected ones, and no other: not the run's own, not another run's or server's", async () => {
	const { provider, fake } = setup();
	const of = async (labels) => made(await create(provider, { ...SPEC, labels: { "agentrun.epoch": "1", ...labels } }));
	const { "agentrun.run.role": _role, ...bare } = second;
	const own = await of(bare);
	const others = await of({ ...second, "agentrun.run": "r2" });
	const elsewhere = await of({ ...second, "agentrun.run.server": "ba9876543210" });
	const right = await of(second);
	for (const { id } of [own, others, elsewhere]) assert.equal((await provider.releaseById(id, second)).error.code, "refused");
	assert.equal(fake.live().length, 4, "each left alone");
	for (const labels of [{}, { "agentrun.run.role": "offload" }]) assert.equal((await provider.releaseById(right.id, labels)).error.code, "invalid", "a caller that names no run");
	made(await provider.releaseById(right.id, second));
	assert.deepEqual(fake.live().map((m) => m.id).sort(), [own.id, others.id, elsewhere.id].sort());
	assert.equal((await provider.release({ id: own.id, name: own.id }, "delete")).error.code, "invalid", "release takes no id for a name");
	assert.equal((await provider.release({ id: own.id, name: right.name }, "delete")).error.code, "not_found");
	assert.equal(fake.live().length, 3);
});

test("releaseById: none found twice running is gone; none once and then found, or none once behind the delete's first look, is no proof", async () => {
	const { provider, fake } = setup();
	const { id } = made(await create(provider, { ...SPEC, labels: { "agentrun.epoch": "1", ...second } }));
	const get = fake.host.get;
	let reads = 0;
	const wrong = new Set([1]);
	fake.host.get = (...args) => (wrong.has((reads += 1)) ? Promise.resolve(undefined) : get.apply(fake.host, args));
	assert.equal((await provider.releaseById(id, second)).error.code, "not_ready");
	assert.deepEqual([reads, fake.live().length], [2, 1]);
	// Found, then none once at the normal delete's own look: that delete says ok and sent nothing.
	reads = 0;
	wrong.clear();
	wrong.add(2);
	assert.equal((await provider.releaseById(id, second)).ok, false, "it is still there");
	assert.equal(fake.live().length, 1);
	wrong.clear();
	made(await provider.releaseById(id, second));
	assert.deepEqual(fake.live(), []);
	reads = 0;
	made(await provider.releaseById(id, second));
	assert.equal(reads, 2);
});

test("where a machine's id is its name, a delete and a delete by id each end, the second after one reading of its own", { timeout: 20_000 }, async () => {
	const { provider, fake } = setup();
	const make = async () => {
		const ref = made(await create(provider, { ...SPEC, labels: { "agentrun.epoch": "1", ...second } }));
		const machine = fake.machines.get(ref.id);
		fake.machines.delete(ref.id);
		machine.id = ref.name;
		fake.machines.set(ref.name, machine);
		return { id: ref.name, name: ref.name };
	};
	const calls = [];
	const { get, delete: del } = fake.host;
	fake.host.get = (...args) => (calls.push("get"), get.apply(fake.host, args));
	fake.host.delete = (...args) => (calls.push("delete"), del.apply(fake.host, args));
	const one = await make();
	calls.length = 0;
	made(await provider.release(one, "delete"));
	const alone = calls.indexOf("delete");
	const two = await make();
	calls.length = 0;
	made(await provider.releaseById(two.id, second));
	assert.equal(calls.indexOf("delete"), alone + 1);
	assert.deepEqual(fake.live(), []);
});

test("Archil: a failed root step refuses in words that never hold the token, init never starts, and the machine is deleted", async () => {
	const { provider, fake } = setup({}, { box: { reached: [] }, archil: { mount: { exitCode: 3, output: `mount failed for ${TOKEN.slice(0, 4)}` } } });
	const failed = await create(provider, ARCHIL_SPEC);
	assert.equal(failed.ok, false);
	noToken(failed, "the refusal");
	await nothingLeft(fake, "a failed mount");
	assert.equal([...fake.machines.values()][0].init, undefined);
});

test("Archil: release lets the folder go (the final sync, then checkin as root), then deletes; a failed checkin still deletes, and says so through onNote", async () => {
	const notes = [];
	// Nothing accepted: network none's tripwire says nothing on onNote either.
	const { provider, fake } = setup({ onNote: (note) => notes.push(note) }, { box: { reached: [], accepted: [] }, archil: { checkin: { exitCode: 1, output: "checkin refused" } } });
	const ref = made(await create(provider, ARCHIL_SPEC));
	assert.equal((await provider.release(ref, "delete")).ok, true);
	const verbs = fake.rootRuns.map(({ verb }) => verb);
	assert.ok(verbs.indexOf("checkin") > verbs.indexOf("serve"));
	assert.ok(fake.syncs.length > 0, "the final sync through the daemon");
	await nothingLeft(fake, "an Archil release");
	assert.equal(notes.length, 1);
	assert.match(notes[0].note, /was deleted, and/);
});

test("a mounted delete waits for its owner after checkin even when checkin failed", async () => {
	const { provider, fake } = setup({}, { box: { reached: [], accepted: [] }, archil: { checkin: { exitCode: 1, output: "checkin refused" } } });
	const ref = made(await create(provider, ARCHIL_SPEC));
	let checked = 0;
	const afterCheckin = async () => {
		assert.ok(fake.syncs.length);
		assert.equal(fake.rootRuns.at(-1).verb, "checkin");
		assert.deepEqual(fake.live().map(m => m.id), [ref.id]);
		checked++;
	};
	made(await provider.release(ref, "delete", { afterCheckin }));
	assert.equal(checked, 1);
	await nothingLeft(fake, "a mounted release");
});

test("Archil: archilEgress (a documentation address here, RFC 5737) goes to the helper's mount as its last word; unset, the mount names no gateway; a malformed one is refused at construction", async () => {
	const { provider, fake } = setup({ archilEgress: "192.0.2.40:18100:42050" }, { box: { reached: [] } });
	made(await create(provider, ARCHIL_SPEC));
	const mount = fake.rootRuns.find(({ verb }) => verb === "mount");
	assert.equal(mount.argv.at(-1), "egress=192.0.2.40:18100:42050");
	noToken(mount.argv, "the mount's argv");
	const plain = setup({}, { box: { reached: [] } });
	made(await create(plain.provider, ARCHIL_SPEC));
	assert.ok(!plain.fake.rootRuns.find(({ verb }) => verb === "mount").argv.some((word) => word.startsWith("egress=")));
	assert.throws(() => setup({ archilEgress: "192.0.2.40:8100:42050" }), /the Archil egress is <IPv4 gateway>:<mount lane>:<data lane>/);
});

test("Archil: connect gives a client that syncs after each call that may change the folder", async () => {
	const { provider, fake } = setup({}, { box: { reached: [] } });
	const ref = made(await create(provider, ARCHIL_SPEC));
	const before = fake.syncs.length;
	const connected = made(await provider.connect(ref));
	await connected.client.call("exec.run", { argv: ["true"] });
	await connected.close();
	assert.ok(fake.syncs.length > before);
});

test("exclusive connections observe refused saves even when the changing call itself failed", async () => {
	const { provider, fake } = setup({}, { box: { reached: [] } });
	const ref = made(await create(provider, ARCHIL_SPEC));
	for (let i = 0; i < 2; i++) {
		const connection = made(await provider.connect(ref));
		const saves = [];
		connection.watchMount(async look => saves.push(look ? "refused" : "saved"));
		only(fake).box.syncExit = 17;
		await connection.client.call("files.remove", { path: "/workspace/missing" });
		only(fake).box.syncExit = 0;
		await connection.client.call("exec.run", { argv: ["true"] });
		assert.deepEqual(saves, ["refused", "saved"]);
		await connection.close();
	}
});

// --- pid1 ---

test("pid1: the machine's command is the entrypoint; the daemon goes in beside its path and is moved into place, and init starts with no start step", async () => {
	const { provider, fake } = setup({}, { facts: { daemon: "pid1" } });
	made(await create(provider));
	const m = only(fake);
	assert.equal(m.request.command[0], "sh");
	assert.match(m.request.command[2], /^# agentrun-computer: entrypoint\n/);
	assert.ok(m.request.command.includes("--own-network"));
	assert.equal(m.daemon.atomic, true, "installed to .part, then moved");
	assert.equal(m.daemon.sha256, createHash("sha256").update(DAEMON_BYTES).digest("hex"), "and moved only once it reads the sha256 uploaded");
	assert.match(m.request.command[8], /^[0-9a-f]{32}$/, "the entrypoint waits for this create's nonce");
	assert.equal(m.daemon.marker, m.request.command[8], "which install writes to the marker beside the daemon");
	made(await create(provider));
	assert.notEqual([...fake.machines.values()][1].request.command[8], m.request.command[8], "each create its own");
	assert.ok(!runsOf(fake, m.id).includes("run start"));
	assert.equal(provider.capabilities().daemon, "pid1");
});

const processStarts = (fake, id) => fake.requests.filter(({ machine, method }) => machine === id && method === "process.start").map(({ params }) => params);

test("a desktop whose host's facts say windowManager has computerd start it (init --window-manager): create starts the X server alone and waits until hello says the manager runs; one that ended fails create in computerd's words, and nothing is left", async () => {
	for (const daemon of ["child", "pid1"]) {
		const managed = setup({ kind: "desktop" }, { facts: { windowManager: true, daemon } });
		made(await create(managed.provider));
		const m = only(managed.fake);
		assert.equal(m.init.windowManager, true, `${daemon}: init is asked for the window manager`);
		assert.deepEqual(processStarts(managed.fake, m.id).map(({ argv }) => argv[0]), ["Xvfb"], `${daemon}: the X server alone: computerd starts the manager`);
		assert.ok(managed.fake.requests.filter(({ machine, method }) => machine === m.id && method === "hello").length >= 3, "hello until the manager runs");
	}

	const bare = setup({ kind: "desktop" });
	made(await create(bare.provider));
	assert.equal(only(bare.fake).init.windowManager, false, "no --window-manager unless the host's facts say so");
	assert.deepEqual(processStarts(bare.fake, only(bare.fake).id).map(({ argv }) => argv[0]), ["Xvfb"]);
	const linux = setup({}, { facts: { windowManager: true } });
	made(await create(linux.provider));
	assert.equal(only(linux.fake).init.windowManager, false, "nor on a computer with no desktop");

	for (const display of ["manager missing", "manager dies"]) {
		const broken = setup({ kind: "desktop" }, { facts: { windowManager: true }, display, lingers: { reads: 1, lists: 1 } });
		const failed = await create(broken.provider);
		assert.equal(failed.error?.code, "vendor");
		assert.match(failed.error.message, /the window manager computerd started \(dbus-run-session -- xfwm4 [^)]*\) ended with exit code \d+ within 1 s of starting on :0: \S/);
		await nothingLeft(broken.fake, `a window manager computerd started that ended (${display})`);
	}
});

test("pid1 desktop: the entrypoint carries the display, and init starts with it", async () => {
	const { provider, fake } = setup({ kind: "desktop" }, { facts: { daemon: "pid1" } });
	made(await create(provider));
	const m = only(fake);
	assert.equal(m.request.command[7], ":0", "the display, after the daemon, the wait and the home");
	assert.equal(m.init.display, ":0");
});

test("the pid1 entrypoint, run by sh, starts init from its home with the display as DISPLAY, as start does a child's; none for no screen", () => {
	const root = mkdtempSync(join(tmpdir(), "computer-entrypoint-"));
	try {
		const home = join(root, "work");
		mkdirSync(home);
		const daemon = join(root, "computerd");
		// A stand-in for the daemon: it says where it runs, its HOME, its DISPLAY and its arguments.
		writeFileSync(daemon, '#!/bin/sh\necho "cwd=$(pwd) home=$HOME display=${DISPLAY-unset} args=$*"\n');
		chmodSync(daemon, 0o755);
		writeFileSync(`${daemon}.installed`, "n0nce\n");
		const run = (display) => {
			const argv = hostedCommands({ deadline: "2030-01-01T00:00:00.000Z", display, atomic: true, waitS: 5, nonce: "n0nce" }).entrypoint;
			// The daemon's path and init's home, here instead of /opt/agentrun and /work.
			const words = [...argv];
			words[4] = daemon;
			words[6] = home;
			return execFileSync(words[0], words.slice(1), { cwd: "/", env: { PATH: process.env.PATH, DISPLAY: ":99" }, encoding: "utf8" }).trim();
		};
		assert.equal(run(":0"), `cwd=${home} home=${home} display=:0 args=init --deadline 2030-01-01T00:00:00.000Z --user 2510:2510 --own-network`);
		assert.equal(run(""), `cwd=${home} home=${home} display=unset args=init --deadline 2030-01-01T00:00:00.000Z --user 2510:2510 --own-network`, "no screen: no DISPLAY, not even one inherited");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("the pid1 entrypoint, run by sh, never starts a daemon already at the path without this create's marker: an image's older one, or an earlier install's", () => {
	const root = mkdtempSync(join(tmpdir(), "computer-entrypoint-"));
	try {
		const daemon = join(root, "computerd");
		const ran = join(root, "ran");
		// The image's own daemon: executable, in place before the entrypoint starts. Run, it leaves a trace.
		writeFileSync(daemon, `#!/bin/sh\necho started > '${ran}'\n`);
		chmodSync(daemon, 0o755);
		const run = () => {
			const words = [...hostedCommands({ deadline: "2030-01-01T00:00:00.000Z", atomic: true, waitS: 0, nonce: "this-create" }).entrypoint];
			words[4] = daemon;
			words[6] = root;
			try {
				execFileSync(words[0], words.slice(1), { cwd: "/", env: { PATH: process.env.PATH }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
				return { code: 0, err: "" };
			} catch (error) {
				return { code: error.status, err: String(error.stderr) };
			}
		};
		const none = run();
		assert.equal(none.code, 3, "no marker: the wait ends, and the computer with it");
		assert.match(none.err, /the daemon did not arrive at .*computerd within 0 s/);
		assert.throws(() => readFileSync(ran), /ENOENT/, "the old daemon never ran");
		writeFileSync(`${daemon}.installed`, "an-earlier-create\n");
		assert.equal(run().code, 3, "another create's marker: the same");
		assert.throws(() => readFileSync(ran), /ENOENT/);
		writeFileSync(`${daemon}.installed`, "this-create\n");
		assert.equal(run().code, 0, "this create's marker: it starts");
		assert.equal(readFileSync(ran, "utf8"), "started\n");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("pid1 Archil: the entrypoint waits for the gate, which root makes once the folder is mounted", async () => {
	const { provider, fake } = setup({}, { facts: { daemon: "pid1" }, box: { reached: [] } });
	made(await create(provider, ARCHIL_SPEC));
	const m = only(fake);
	assert.ok(m.request.command.includes("--gate"));
	const runs = runsOf(fake, m.id);
	assert.ok(runs.indexOf("run serve") < runs.indexOf("run touch"), runs.join(", "));
	assert.ok(m.init !== undefined);
});

test("pid1: the gate is beside the daemon, in the directory install makes root's alone", async () => {
	const { ARCHIL_GATE } = await import("../dist/hosted/scripts.js");
	assert.equal(ARCHIL_GATE, "/opt/agentrun/archil-mounted");
	assert.equal(ARCHIL_GATE.slice(0, ARCHIL_GATE.lastIndexOf("/")), DAEMON.slice(0, DAEMON.lastIndexOf("/")));
	const { entrypoint } = hostedCommands({ deadline: "2026-11-06T12:00:00.000Z", user: "2510:2510", waitS: 9, gate: ARCHIL_GATE });
	assert.deepEqual(entrypoint.slice(3), ["sh", DAEMON, "9", "/work", "", "", "--gate", ARCHIL_GATE, "init", "--deadline", "2026-11-06T12:00:00.000Z", "--user", "2510:2510", "--own-network"]);
	const plain = hostedCommands({ deadline: "2026-11-06T12:00:00.000Z", user: "1000:1000", waitS: 9 });
	assert.deepEqual(plain.entrypoint.slice(3), ["sh", DAEMON, "9", "/work", "", "", "init", "--deadline", "2026-11-06T12:00:00.000Z", "--user", "1000:1000", "--own-network"], "no gate: the plain command");
});

test("the pid1 install, run by sh, moves the daemon into place only once it reads the sha256 given; one that reads another is removed, never moved", () => {
	const root = mkdtempSync(join(tmpdir(), "computer-install-"));
	try {
		// Stand-ins for what needs root here: id says root, ls says root's alone (0755, owner 0), install copies.
		const bin = join(root, "bin");
		mkdirSync(bin);
		const stub = (name, body) => {
			writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
			chmodSync(join(bin, name), 0o755);
		};
		stub("id", 'case "$1" in -u) echo 0 ;; -un) echo root ;; *) echo "uid=0(root)" ;; esac');
		stub("ls", 'for x; do :; done; echo "drwxr-xr-x 2 0 0 4096 Jan 1 00:00 $x"');
		stub("chown", "exit 0");
		const env = { PATH: `${bin}:${process.env.PATH}` };
		const daemon = join(root, "opt", "agentrun", "computerd");
		const run = (sha256) => {
			const staging = join(root, "staged");
			// The upload is the daemon's gzip: install unpacks it, then holds what it unpacked to the sha256.
			writeFileSync(staging, gzipSync(DAEMON_BYTES));
			const words = [...hostedCommands({ staging, atomic: true, sha256, nonce: "this-create" }).install];
			// The daemon's path, its home and socket directory, here instead of /opt/agentrun, /work and /run/agentrun.
			words[5] = daemon;
			words[6] = join(root, "work");
			words[7] = join(root, "run");
			try {
				return { code: 0, out: execFileSync(words[0], words.slice(1), { env, encoding: "utf8" }) };
			} catch (error) {
				return { code: error.status, out: String(error.stdout) };
			}
		};
		const right = createHash("sha256").update(DAEMON_BYTES).digest("hex");
		// An earlier install's marker, left behind: removed before anything is written.
		mkdirSync(join(root, "opt", "agentrun"), { recursive: true });
		writeFileSync(`${daemon}.installed`, "an-earlier-create\n");
		const wrong = run("0".repeat(64));
		assert.equal(wrong.code, 7, wrong.out);
		assert.match(wrong.out, new RegExp(`reads sha256 ${right}, not ${"0".repeat(64)}, so it is not moved into place`));
		assert.throws(() => readFileSync(daemon), /ENOENT/, "nothing at the daemon's path");
		assert.throws(() => readFileSync(`${daemon}.part`), /ENOENT/, "and the written one removed");
		assert.throws(() => readFileSync(`${daemon}.installed`), /ENOENT/, "and no marker: the entrypoint waits on");
		// The sha256 survives held(), which assigns x as it walks the path: the right one is moved into place.
		const good = run(right);
		assert.equal(good.code, 0, good.out);
		assert.match(good.out, new RegExp(`^sha256 ${right}$`, "m"));
		assert.deepEqual(readFileSync(daemon), DAEMON_BYTES);
		assert.throws(() => readFileSync(`${daemon}.part`), /ENOENT/);
		assert.equal(readFileSync(`${daemon}.installed`, "utf8"), "this-create\n", "the marker, this create's nonce, written once it is in place");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("pid1: a daemon that never answers reads no start log, which a pid1 machine has none of", async () => {
	const { provider, fake } = setup({}, { facts: { daemon: "pid1" }, initFails: "computerd: init refused" });
	const result = await create(provider);
	assert.equal(result.ok, false);
	const m = only(fake);
	assert.ok(!runsOf(fake, m.id).includes("run log"), runsOf(fake, m.id).join(", "));
	assert.equal(m.deleted, true, "the machine create gave up on is deleted");
});

// --- a host that takes a spec's user, and a host's runtime ---

test("a host that takes a spec's user: the daemon runs as the one the spec names (a uid alone is its own gid); root, a name and another user for an Archil computer are refused", async () => {
	const { provider, fake } = setup({}, { facts: USER_FACTS });
	const ref = made(await create(provider, { ...SPEC, user: "65534" }));
	const m = only(fake);
	assert.equal(m.init.user, "65534:65534", "init's --user");
	assert.equal(m.request.user, "65534:65534");
	assert.ok(ref.notes.includes(INSTALLER_NOTE));
	assert.deepEqual(provider.check({ ...SPEC, user: "1000:0" }), [], "root's group, without root, is not root");
	const refused = (spec) => provider.check(spec).map((r) => r.field);
	for (const user of ["0", "0:1000", "00", "root", "alice", "-1", "1000:", "4294967295"]) assert.deepEqual(refused({ ...SPEC, user }), ["user"], user);
	assert.match(provider.check({ ...SPEC, user: "0" })[0].message, /does not run as root: each connection is the vendor's exec of the daemon's stdio bridge/);
	assert.deepEqual(refused({ ...ARCHIL_SPEC, user: "1000:1000" }), ["user"]);
	assert.deepEqual(provider.check({ ...ARCHIL_SPEC, user: "2510" }), [], "the tool user, named");
	// A host that takes no user refuses the field in words, as before.
	assert.deepEqual(setup().provider.check({ ...SPEC, user: "65534" }).map((r) => r.field), ["user"]);
});

test("a host that takes a spec's user: attach reads the user back from inside, never root; a retry of the request with another user is refused", async () => {
	const { provider, fake } = setup({}, { facts: USER_FACTS });
	const requestId = "req-user-retry";
	const ref = made(await provider.create({ ...SPEC, user: "1000:1000" }, { requestId }));
	const attached = made(await provider.attach({ id: ref.id }));
	assert.equal(attached.spec.user, "1000:1000", "the user its programs run as, read back");
	const again = await provider.create({ ...SPEC, user: "1000:1000" }, { requestId });
	assert.equal(made(again).id, ref.id, "the same request finds the same computer");
	const other = await provider.create({ ...SPEC, user: "2000:2000" }, { requestId });
	assert.equal(other.error?.code, "exists");
	assert.match(other.error.message, /user: asked "2000:2000", read back "1000:1000"/);
	const m = only(fake);
	m.box.uid = 0;
	const root = await provider.attach({ id: ref.id });
	assert.equal(root.error?.code, "refused");
	assert.match(root.error.message, /daemon user: declared one uid that is not root, read back "0\\t0\\t0\\t0"/, "the four ids in words, as JSON gives a tab");
	assert.equal(m.deleted, false, "attach leaves a drifted computer as it is");
});

test("the declared isolation: the probe's kernel is held to it at create, gVisor exactly where capabilities (or a GPU computer's) say gvisor, with no runtime hook", async () => {
	const gvisor = setup({}, { facts: { ...USER_FACTS, isolation: "gvisor" } });
	assert.equal(gvisor.fake.host.facts.runtime, undefined);
	const refused = await create(gvisor.provider);
	assert.equal(refused.error?.code, "refused");
	assert.match(refused.error.message, /runtime: declared gVisor, read back another kernel \("6\.1\.102"\)/);
	await nothingLeft(gvisor.fake, "a computer of another runtime");
	const vm = setup({}, { facts: { ...USER_FACTS, isolation: "vm" }, box: { kernel: "4.19.0-gvisor" } });
	const other = await create(vm.provider);
	assert.match(other.error?.message ?? "", /runtime: declared vm, read back gVisor/);
	made(await create(setup({}, { facts: { ...USER_FACTS, isolation: "gvisor" }, box: { kernel: "4.19.0-gvisor" } }).provider));
	made(await create(setup({}, { box: { kernel: "4.19.0-gvisor" } }).provider), "a microvm is held to no kernel");
	// A GPU computer on a vm host whose GPUs run on gVisor (Modal's): gVisor for it alone.
	const gpu = setup({ descriptor: gpuDescriptor({ types: ["H100"], max: 1, isolation: "gvisor" }) }, { facts: { ...USER_FACTS, isolation: "vm" } });
	assert.match((await create(gpu.provider, { ...SPEC, gpu: H100 })).error?.message ?? "", /runtime: declared gVisor \(a GPU computer\), read back another kernel/);
	made(await create(gpu.provider));
});

test("a fence made inside a user namespace is said in create's notes", async () => {
	const { provider } = setup({}, { box: { helloPatch: { fence: "userns-netns" } } });
	const ref = made(await create(provider));
	assert.ok(ref.notes.some((note) => /^fence: userns-netns: init made its programs' network namespace inside a user namespace of its own/.test(note)), JSON.stringify(ref.notes));
	const plain = made(await create(setup().provider));
	assert.ok(!plain.notes.some((note) => note.startsWith("fence:")));
});

// --- the conformance runner's end-of-run sweep ---

test("a conformance run of a hosted provider sweeps its label through the host at the end: nothing left behind", async () => {
	const { runConformance } = await import("../dist/conformance/index.js");
	const { provider } = setup();
	const report = await runConformance(provider, {
		image: "img",
		cases: [{ id: "provider.fresh", group: "provider", level: "core", computer: "fresh", needs: [], run: async () => {} }],
		cleanupTimeoutMs: 2_000,
		caseTimeoutMs: 10_000,
	});
	assert.deepEqual(report.cleanup.sweep, { swept: 0, gone: 0, stillThere: [], leftAlone: 0 });
	assert.deepEqual(report.cleanup.errors, []);
	assert.deepEqual(report.cleanup.left, []);
});

test("two runners of a hosted provider given one --run, on one account: the first to end sweeps only its own machines through the host, and the second's runs on", async () => {
	const { runConformance } = await import("../dist/conformance/index.js");
	const fake = fakeHost();
	// One account, two processes: each its own provider over the same host.
	const providerOf = () => new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	const run = "0123456789ab";
	const up = deferred();
	const firstEnded = deferred();
	const second = runConformance(providerOf(), {
		image: "img",
		run,
		cleanupTimeoutMs: 2_000,
		caseTimeoutMs: 10_000,
		cases: [
			{
				id: "provider.outlives",
				group: "provider",
				level: "core",
				computer: "fresh",
				needs: [],
				run: async (t) => {
					up.resolve(t.ref.name);
					await firstEnded.promise;
					t.assert(
						fake.live().some((m) => m.labels[NAME] === t.ref.name),
						"the second runner's machine is still there after the first runner's end",
					);
				},
			},
		],
	});
	const name = await up.promise;
	const first = await runConformance(providerOf(), {
		image: "img",
		run,
		cleanupTimeoutMs: 2_000,
		caseTimeoutMs: 10_000,
		cases: [{ id: "provider.quick", group: "provider", level: "core", computer: "none", needs: [], run: async () => {} }],
	});
	firstEnded.resolve();
	const report = await second;
	assert.deepEqual(
		report.results.map(({ id, status, reason }) => `${id} ${status}${reason ? `: ${reason}` : ""}`),
		["provider.outlives pass"],
	);
	assert.deepEqual(first.cleanup.left, [], `the first runner lists only its own machines at its end, not ${name}`);
	assert.deepEqual(first.cleanup.sweep, { swept: 0, gone: 0, stillThere: [], leftAlone: 0 }, "the first runner's host sweep finds none of the second's");
	assert.deepEqual(first.cleanup.errors, []);
	await nothingLeft(fake, "after both runners' ends");
});

test("two runners of a hosted provider given one --run, each with a shared computer: each makes its own, and neither finds, uses or deletes the other's", async () => {
	const { runConformance } = await import("../dist/conformance/index.js");
	const fake = fakeHost();
	const providerOf = () => new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	const run = "0123456789ab";
	const up = deferred();
	const firstEnded = deferred();
	const results = (report) => report.results.map(({ id, status, reason }) => `${id} ${status}${reason ? `: ${reason}` : ""}`);
	// Both runners run a case on the run's shared computer (no computer named: "shared"), whose create request each names.
	const second = runConformance(providerOf(), {
		image: "img",
		run,
		cleanupTimeoutMs: 2_000,
		caseTimeoutMs: 10_000,
		cases: [
			{
				id: "provider.outlives",
				group: "provider",
				level: "core",
				needs: [],
				run: async (t) => {
					up.resolve(t.ref.name);
					await firstEnded.promise;
					t.assert(
						fake.live().some((m) => m.labels[NAME] === t.ref.name),
						"the second runner's shared computer is still there after the first runner's end",
					);
				},
			},
		],
	});
	const secondName = await up.promise;
	let firstName;
	const first = await runConformance(providerOf(), {
		image: "img",
		run,
		cleanupTimeoutMs: 2_000,
		caseTimeoutMs: 10_000,
		cases: [{ id: "provider.mine", group: "provider", level: "core", needs: [], run: async (t) => (firstName = t.ref.name) }],
	});
	firstEnded.resolve();
	const report = await second;
	assert.deepEqual(results(first), ["provider.mine pass"]);
	assert.notEqual(firstName, secondName, "each runner's shared computer is its own, not the other's found by its request");
	assert.deepEqual(results(report), ["provider.outlives pass"]);
	assert.deepEqual([first.cleanup.errors, report.cleanup.errors], [[], []]);
	await nothingLeft(fake, "after both runners' ends");
});

test("a host's get that answers no machine, or throws not_found (its errorCode's or a HostError's), is a machine that is gone", async () => {
	for (const style of ["throw", "HostError", "undefined"]) {
		const { provider, fake } = setup({}, { starting: 2 });
		const made = fake.host.create;
		fake.host.create = async (...args) => {
			const result = await made(...args);
			fake.host.get = async () => {
				if (style === "throw") throw new NotFound("no such machine");
				if (style === "HostError") throw new HostError("not_found", "no such machine");
				return undefined;
			};
			return result;
		};
		const result = await create(provider);
		assert.equal(result.error?.code, "gone", style);
		assert.match(result.error.message, /was gone before it ran/, style);
	}
});

test("a host's call answers its value or throws: a HostError is read as its own code, in its words, over the host's errorCode", async () => {
	const { provider, fake } = setup();
	fake.host.create = async () => {
		throw new HostError("limit", "the account's quota of 10 machines is reached");
	};
	const refused = await create(provider);
	assert.equal(refused.error?.code, "limit");
	assert.match(refused.error.message, /the account's quota of 10 machines is reached/);
	assert.equal(refused.error.vendor, undefined, "a code the host knows names no vendor");
	fake.host.create = async () => {
		throw new Error("502: Bad Gateway");
	};
	const broken = await create(provider);
	assert.equal(broken.error?.code, "vendor", "any other throw is the host's errorCode, vendor by default");
	assert.equal(broken.error.vendor, "fakehost");
});

test("exec takes no stdin flag: the adapter ends a process's stdin at once where it gives none, and after its bytes where it gives some", async () => {
	const { provider, fake } = setup({}, { fileApi: false });
	const ended = [];
	const exec = fake.host.exec;
	fake.host.exec = async (id, argv, ctx, ...rest) => {
		assert.deepEqual(rest, [], "three arguments: id, argv, ctx");
		assert.equal(typeof ctx?.timeoutMs, "number");
		const proc = await exec(id, argv, ctx);
		const kind = fake.events.at(-1).what;
		const written = [];
		return {
			...proc,
			write: async (bytes) => (written.push(bytes.length), proc.write(bytes)),
			end: async () => (ended.push([kind, written.length > 0]), proc.end()),
		};
	};
	made(await create(provider));
	assert.ok(ended.some(([kind, wrote]) => kind === "run upload" && wrote), "the upload's stdin ends after its bytes");
	assert.ok(ended.some(([kind, wrote]) => kind === "run boot" && !wrote), "the install and init's start, given no stdin, have it ended at once");
});

test("a command given no input never waits on its stdin's close: a vendor whose close never answers still creates", async () => {
	const { provider, fake } = setup();
	const exec = fake.host.exec;
	fake.host.exec = async (id, argv, ctx) => {
		const proc = await exec(id, argv, ctx);
		return { ...proc, end: () => new Promise(() => {}) };
	};
	made(await create(provider));
});

test("the adapter reads AbortError and TimeoutError by name; a host with no errorCode answers vendor for the rest", async () => {
	for (const [name, code] of [["TimeoutError", "timeout"], ["AbortError", "aborted"], ["Whatever", "vendor"]]) {
		const { provider, fake } = setup();
		const ref = made(await create(provider));
		// The first connect takes create's own connection (hosted-first-connect.test.mjs); the one after reads the machine.
		await made(await provider.connect(ref)).close();
		delete fake.host.errorCode;
		fake.host.get = async () => {
			throw Object.assign(new Error("boom"), { name });
		};
		const result = await provider.connect(ref);
		assert.equal(result.error?.code, code, name);
	}
});

test("facts.labels.packed.unpacked: a listing by name asks for the labels as given beside the packed name, and answers only the machines that carry every one of them, though the host answers more", async () => {
	const { listedBy } = await import("../dist/hosted/provider.js");
	const name = "computer-0123456789ab";
	const before = { id: "m-before", state: "running", labels: { "agentrun.computer": "1", "agentrun.computer.name": name } };
	const other = { id: "m-other", state: "running", labels: { "agentrun.computer": "1", "agentrun.computer.name": "computer-ba9876543210" } };
	const asked = [];
	const host = {
		descriptor: { id: "tight" },
		errorCode: () => "failed",
		facts: { labels: { count: 10, bytes: 512, packed: { unpacked: true } } },
		// A vendor's listing may answer more than it was asked for (MachineHost.list): this one answers every machine to a
		// listing by labels, and none to one by the packed name.
		// A listing by name asks both ways every time.
		async list(labels) {
			asked.push(labels);
			return "agentrun" in labels ? [] : [before, other];
		},
	};
	const listed = await listedBy(host, "the listing by name", { "agentrun.computer": "1", "agentrun.computer.name": name }, 5_000);
	assert.equal(listed.ok, true, JSON.stringify(listed));
	assert.deepEqual(listed.value.map(({ id }) => id), ["m-before"], "the machine of another name is left out");
	assert.deepEqual(listed.value[0].labels, before.labels, "its labels as they are stored");
	assert.deepEqual(asked, [{ agentrun: name }, { "agentrun.computer": "1", "agentrun.computer.name": name }]);
	asked.length = 0;
	const packedOnly = { ...host, facts: { labels: { count: 10, bytes: 512, packed: {} } } };
	const none = await listedBy(packedOnly, "the listing by name", { "agentrun.computer": "1", "agentrun.computer.name": name }, 5_000);
	assert.deepEqual(none, { ok: true, value: [] }, "a host whose machines are all packed is asked by the packed name alone");
	assert.deepEqual(asked, [{ agentrun: name }]);
});

test("facts.labels.packed.unpacked: a listing by name answers a name's packed machine and its machine made before packing together, as an upgrade can make one of each for one request, so convergence sees both", async () => {
	const { listedBy } = await import("../dist/hosted/provider.js");
	const name = "computer-0123456789ab";
	const labels = { "agentrun.computer": "1", "agentrun.computer.name": name };
	const packed = { id: "m-packed", state: "running", labels: VALUES.packLabels(labels, name).labels };
	const given = { id: "m-given", state: "running", labels: { ...labels } };
	const asked = [];
	const host = {
		descriptor: { id: "tight" },
		errorCode: () => "failed",
		facts: { labels: { count: 10, bytes: 512, packed: { unpacked: true } } },
		async list(filter) {
			asked.push(filter);
			return "agentrun" in filter ? [packed] : [given];
		},
	};
	const listed = await listedBy(host, "the listing by name", labels, 5_000);
	assert.equal(listed.ok, true, JSON.stringify(listed));
	assert.deepEqual(listed.value.map(({ id }) => id).sort(), ["m-given", "m-packed"], "both machines of the name");
	assert.deepEqual(listed.value.find(({ id }) => id === "m-packed").labels, labels, "the packed one's labels unpacked");
	assert.deepEqual(asked, [{ agentrun: name }, labels], "asked both ways, though the packed ask found one");
});

test("facts.labels.packed.unpacked: a listing by name asked both ways keeps to one bound for the two asks together", async () => {
	const { listedBy } = await import("../dist/hosted/provider.js");
	const name = "computer-0123456789ab";
	const ms = 600;
	const host = {
		descriptor: { id: "tight" },
		errorCode: (error) => error.code ?? "failed",
		facts: { labels: { count: 10, bytes: 512, packed: { unpacked: true } } },
		// A vendor's listing keeps to ctx.timeoutMs, the bound the adapter gives it. The packed ask answers after most of the
		// listing's bound; the ask for the labels as given never answers, so it ends at its own bound.
		budgets: [],
		async list(filter, ctx) {
			this.budgets.push(ctx.timeoutMs);
			if ("agentrun" in filter) return new Promise((resolve) => setTimeout(() => resolve([]), ms * 0.75));
			return new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error("the listing timed out"), { code: "timeout" })), ctx.timeoutMs));
		},
	};
	const began = Date.now();
	const listed = await listedBy(host, "the listing by name", { "agentrun.computer": "1", "agentrun.computer.name": name }, ms);
	const took = Date.now() - began;
	assert.equal(listed.ok, false);
	assert.equal(listed.error.code, "timeout", JSON.stringify(listed.error));
	assert.ok(took < ms + 150, `the listing took ${took} ms, past its bound of ${ms}`);
	// The bound starts before the first ask is made, so a clock tick or two may be gone from it already.
	assert.ok(host.budgets[0] <= ms && host.budgets[0] > ms - 100, `the first ask was given ${host.budgets[0]} ms, not the whole bound of ${ms}`);
	assert.ok(host.budgets[1] <= ms * 0.25 + 20, `the second ask was given ${host.budgets[1]} ms, more than what the first left of ${ms}`);
});

test("a machine create gives up on whose delete does not take is marked left: the caller is told one may still run, so it never starts another for the same request; one deleted carries no mark", async () => {
	for (const [what, refusing] of [
		["its delete refused", true],
		["its delete taken", false],
	]) {
		const fake = fakeHost({ failed: "the image could not be pulled" });
		const host = { ...fake.host, delete: async (id, ctx) => { if (refusing) throw new HostError("vendor", "503 from the vendor"); return fake.host.delete(id, ctx); } };
		const provider = new HostedProvider(host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
		const failed = await create(provider);
		assert.equal(failed.ok, false, what);
		assert.match(failed.error.message, /could not start computer-[0-9a-f]{12}: the image could not be pulled/, what);
		if (refusing) {
			assert.match(failed.error.message, /could not be deleted \(.*503 from the vendor.*\); it ends at its deadline/, what);
			assert.equal(failed.error.left, true, `${what}: ${JSON.stringify(failed.error)}`);
		} else {
			assert.match(failed.error.message, /was deleted/, what);
			assert.equal(failed.error.left, undefined, `${what}: ${JSON.stringify(failed.error)}`);
		}
	}
});

test("shared commands on both first and fresh connections check the disk, start in the agent folder and still sync", async () => {
	const { folder, ...base } = MOUNT;
	const spec = { ...ARCHIL_SPEC, mount: { ...base, shared: true, cwd: "agents/a1" } };
	let drop = false;
	const { provider, fake } = setup({ descriptor: { ...FAKE_DESCRIPTOR, sharedMount: true }, sharedMount: true }, {
		box: { reached: [] }, onStep(method, machine) { if (drop && method === "exec.run") machine.box.mounted = undefined; },
	});
	const ref = made(await create(provider, spec));
	const m = only(fake);
	noToken(m.labels, "shared label");
	const [info] = made(await provider.list(spec.labels));
	assert.equal(info.mount.shared, true);
	assert.equal(info.mount.exclusive, false);
	assert.deepEqual(made(await provider.attach({ id: ref.id })).spec.mount, info.mount);
	const original = m.box.mounted;
	m.box.mounted = undefined;
	assert.equal((await provider.attach({ id: ref.id })).error.code, "stale");
	m.box.mounted = original;
	for (const method of ["exec.run", "process.start"]) {
		const conn = made(await provider.connect(ref));
		assert.equal(conn.watchMount, undefined);
		const call = () => conn.client.call(method, { argv: ["pwd"] });
		const before = fake.syncs.length;
		made(await call());
		assert.ok(fake.syncs.length > before);
		const commands = () => fake.requests.filter(r => r.params.argv?.[0] === "pwd");
		assert.equal(commands().at(-1).params.cwd, "/workspace/agents/a1");
		const count = commands().length;
		for (const mounted of [undefined, { ...original, disk: "other" }]) {
			m.box.mounted = mounted;
			const answer = await call();
			assert.equal(answer.error.code, "stale");
			assert.match(answer.error.message, /folder is not mounted/);
			assert.equal(commands().length, count);
		}
		m.box.mounted = original;
		drop = true;
		const lost = await conn.client.call("exec.run", { argv: ["pwd"] });
		assert.match(lost.error.message, /may be missing/);
		drop = false;
		m.box.mounted = original;
		await conn.close();
	}
	made(await provider.release(ref, "delete"));
});

test("on a host that can sleep, shared delete and sleep end programs through the helper before the last sync, a busy sleep stays awake", async () => {
	const { folder, ...base } = MOUNT;
	const notes = [];
	let busy = true;
	const { provider, fake } = setup({ descriptor: { ...FAKE_DESCRIPTOR, sharedMount: true }, sharedMount: true, onNote: n => notes.push(n) }, {
		box: { reached: [] }, archil: { checkin: () => busy ? { exitCode: 4, output: "busy" } : { exitCode: 0, output: "" } },
	});
	const paused = [];
	fake.host.facts.parks = "pause";
	Object.assign(fake.host, { pause: async id => paused.push(id), resume: async () => {} });
	const createShared = () => create(provider, { ...ARCHIL_SPEC, mount: { ...base, shared: true, cwd: "agents/a1" } });
	const ref = made(await createShared());
	const before = fake.syncs.length;
	assert.match((await provider.release(ref, "stop")).error.message, /busy/);
	assert.ok(notes.some(n => n.note.includes("busy")));
	assert.deepEqual(paused, []);
	busy = false;
	made(await provider.release(ref, "stop"));
	assert.deepEqual(paused, [ref.id]);
	made(await provider.release(ref, "delete"));
	assert.equal(fake.syncs.length, before);
	assert.deepEqual(fake.rootRuns.filter(r => r.verb === "checkin").map(r => r.argv.slice(1)), Array(3).fill(["checkin", "end"]));
});

for (const programs of [1, 0]) test(`on a host that can sleep, sleep of a shared computer with ${programs ? "a background program" : "no background programs"} reports exactly what ended`, async () => {
	const { folder, ...base } = MOUNT;
	const notes = [];
	const { provider, fake } = setup({ descriptor: { ...FAKE_DESCRIPTOR, sharedMount: true }, sharedMount: true, onNote: n => notes.push(n) }, {
		box: { reached: [] }, archil: { checkin: () => ({ exitCode: 0, output: programs ? "Background programs were ended.\n" + TOKEN : "" }) },
	});
	fake.host.facts.parks = "pause";
	Object.assign(fake.host, { pause: async () => {}, resume: async () => {} });
	const ref = made(await create(provider, { ...ARCHIL_SPEC, mount: { ...base, shared: true, cwd: "agents/a1" } }));
	notes.length = 0; // Only notes after create and its network probe.
	made(await provider.release(ref, "stop"));
	assert.deepEqual(notes, programs ? [{ computer: ref.name, note: "Background programs were ended." }] : []);
	made(await provider.release(ref, "delete"));
});

test("on a host that can sleep, a shared computer too busy to sleep keeps its own deadline and tells the caller when it ends", async (t) => {
	const { folder, ...base } = MOUNT;
	const notes = [];
	const { provider, fake } = setup({ descriptor: { ...FAKE_DESCRIPTOR, sharedMount: true }, sharedMount: true, onNote: n => notes.push(n) }, {
		facts: { lifetime: "janitor" }, box: { reached: [] }, archil: { checkin: () => ({ exitCode: 4, output: "busy: a tool program is still running" }) },
	});
	fake.host.facts.parks = "pause";
	Object.assign(fake.host, { pause: async () => assert.fail("busy"), resume: async () => {} });
	const ref = made(await create(provider, { ...ARCHIL_SPEC, mount: { ...base, shared: true, cwd: "agents/a1" } }));
	notes.length = 0; // Only notes after create and its network probe.
	const deadline = only(fake).labels[DEADLINE];
	const missed = [];
	const result = await provider.release(ref, "stop", { onUnsaved: note => missed.push(note) });
	assert.deepEqual(missed, [{ code: "refused", left: true }]);
	assert.match(result.error.message, /busy/);
	assert.equal(only(fake).init.deadline, deadline);
	assert.deepEqual(made(await sweep(provider, { now: new Date(Date.parse(deadline) - 1) })), { deleted: [], kept: 1 });
	assert.equal(fake.live()[0].state, "running");
	t.mock.timers.enable({ apis: ["Date"], now: Date.parse(deadline) });
	assert.deepEqual(made(await sweep(provider, { now: new Date(deadline) })), { deleted: [ref.name], kept: 0 });
	t.mock.timers.reset();
	await nothingLeft(fake, "deadline");
	assert.ok(result.error.message.includes(`stays awake until its deadline at ${deadline}`), result.error.message);
	assert.deepEqual(notes[0], { computer: ref.name, note: result.error.message });
});

/** A computer on a shared disk, whose last save answers `save()`. */
async function onShared(save, more = {}) {
	const { folder, ...base } = MOUNT;
	const notes = [];
	const { provider, fake } = setup({ descriptor: { ...FAKE_DESCRIPTOR, sharedMount: true }, sharedMount: true, onNote: n => notes.push(n) }, { box: { reached: [] }, archil: { checkin: () => save() }, ...more });
	const again = () => provider.create({ ...ARCHIL_SPEC, mount: { ...base, shared: true, cwd: "agents/a1" } }, { requestId: "shared-delete" });
	const ref = made(await again());
	notes.length = 0;
	return { provider, fake, notes, again, ref };
}
const SAVED = { exitCode: 0, output: "" };
const NOT_SAVED = { exitCode: 5, output: "sync failed" };

test("a computer on a shared disk whose last save fails is not deleted: it stands with its request until its deadline, said in words, and the next delete saves first", async () => {
	let save = NOT_SAVED;
	const { provider, fake, notes, again, ref } = await onShared(() => save);
	const deadline = only(fake).labels[DEADLINE];
	for (let n = 0; n < 2; n++) {
		const missed = [];
		const { error } = await provider.release(ref, "delete", { onUnsaved: note => missed.push(note) });
		assert.deepEqual(missed, [{ code: "refused", left: true }]);
		assert.equal(error.code, "refused");
		assert.equal(error.left, true);
		assert.match(error.message, /was not deleted: files in it are not saved yet .*sync failed/);
		assert.ok(error.message.includes(`until its deadline at ${deadline}`), error.message);
		assert.deepEqual(notes.at(-1), { computer: ref.name, note: error.message });
		assert.deepEqual(fake.live().map(m => m.id), [ref.id]);
	}
	assert.equal(made(await again()).id, ref.id, "its request still answers it");
	assert.equal(made(await provider.attach({ id: ref.id })).id, ref.id);
	save = SAVED;
	made(await provider.release(ref, "delete"));
	await nothingLeft(fake, "saved");
	assert.equal(fake.rootRuns.filter(r => r.verb === "checkin").length, 3, "one save to a delete");
});

test("a computer on a shared disk whose last save fails is deleted once its deadline has passed", async (t) => {
	let saves = 0;
	const missed = [];
	const { provider, fake, notes, ref } = await onShared(() => (++saves, NOT_SAVED));
	t.mock.timers.enable({ apis: ["Date"], now: Date.parse(only(fake).labels[DEADLINE]) });
	made(await provider.release(ref, "delete", { onUnsaved: note => missed.push(note) }));
	t.mock.timers.reset();
	await nothingLeft(fake, "deadline");
	assert.equal(saves, 1);
	assert.deepEqual(missed, [{ code: "refused", left: false }]);
	assert.match(notes.at(-1).note, /was deleted, and .*sync failed/);
});

test("a computer on a shared disk that stopped running under its last save is deleted", async () => {
	let fake;
	const shared = await onShared(() => {
		only(fake).state = "stopped";
		return NOT_SAVED;
	});
	({ fake } = shared);
	made(await shared.provider.release(shared.ref, "delete"));
	await nothingLeft(fake, "stopped");
});

test("a delete of a computer on a shared disk under a signal that has aborted still saves first", async () => {
	const { provider, fake, ref } = await onShared(() => SAVED);
	await provider.release(ref, "delete", { signal: AbortSignal.abort() });
	assert.equal(fake.rootRuns.filter(r => r.verb === "checkin").length, 1);
	assert.deepEqual(fake.live(), []);
});

for (const operation of ["attach", "second create"]) {
	for (const [what, change, words] of [
		["sync exits nonzero", { syncExit: 17 }, /archil sync exited 17/i],
		["sync returns an error", { served: false }, /no Archil sync server/],
		["the disk is gone", { mounted: undefined, served: false }, /nothing is mounted/],
		["another folder is read back", { mounted: "another", served: false }, /./],
	]) test(`shared disk on ${operation} when ${what} leaves the computer and its files in place`, async () => {
		const { folder, ...base } = MOUNT;
		const spec = { ...ARCHIL_SPEC, mount: { ...base, shared: true, cwd: "agents/a1" } };
		const { provider, fake } = setup({ descriptor: { ...FAKE_DESCRIPTOR, sharedMount: true }, sharedMount: true }, { box: { reached: [] } });
		const again = () => provider.create(spec, { requestId: "shared-save" });
		const ref = made(await again());
		const box = only(fake).box;
		const original = box.mounted;
		Object.assign(box, change.mounted === "another" ? { ...change, mounted: { ...original, disk: "dsk-other" } } : change);
		const before = fake.syncs.length;
		const read = () => operation === "attach" ? provider.attach({ id: ref.id }) : again();
		const { error } = await read();
		const gone = "mounted" in change;
		assert.match(error.message, words);
		assert.equal(error.code, gone ? "stale" : "refused");
		assert.equal(error.left, gone ? undefined : true);
		// Neither says that the computer may be ended for its folder alone.
		assert.equal(error.folderOnly, undefined);
		assert.equal(fake.syncs.length - before, gone ? 0 : 1);
		assert.deepEqual(fake.live().map(m => m.id), [ref.id]);
		assert.deepEqual(fake.rootRuns.filter(r => r.verb === "checkin"), []);
		if (!gone) assert.equal(box.mounted, original);
		Object.assign(box, { mounted: original, served: true, syncExit: 0 });
		assert.equal(made(await read()).id, ref.id);
		made(await provider.release(ref, "delete"));
	});
}

for (const paused of [true, false]) test(`stopping at once skips the shared disk on a ${paused ? "paused" : "running"} computer`, async () => {
	const calls = [];
	const { provider, fake, ref } = await onShared(() => (calls.push("save"), SAVED));
	if (paused) Object.assign(only(fake), { state: "stopped", parked: true });
	made(await provider.release(ref, "delete", {
		withoutSave: true, onUnsaved: note => calls.push(note), afterCheckin: async () => { calls.push("checked"); },
	}));
	assert.deepEqual(calls, ["checked", { code: "stopped_at_once", left: false }]);
	await nothingLeft(fake, "stopped at once");
});

test("an exclusive folder still saves when stopped at once and a checkin error alone loses nothing", async () => {
	const { provider, fake } = setup({}, { box: { reached: [] }, archil: { checkin: { exitCode: 1, output: "busy" } } });
	const ref = made(await create(provider, ARCHIL_SPEC));
	const before = fake.syncs.length;
	made(await provider.release(ref, "delete", { withoutSave: true, onUnsaved: assert.fail }));
	assert.equal(fake.syncs.length, before + 1);
	await nothingLeft(fake, "exclusive");
});

test("a failed exclusive sync is reported once despite a successful delete", async () => {
	const { provider, fake } = setup({}, { box: { reached: [] } });
	const ref = made(await create(provider, ARCHIL_SPEC));
	only(fake).box.syncExit = 7;
	const missed = [];
	made(await provider.release(ref, "delete", { onUnsaved: note => missed.push(note) }));
	assert.deepEqual(missed, [{ code: "refused", left: false }]);
	await nothingLeft(fake, "exclusive failed");
});

test("a shared delete by id can bypass an in-flight save", async () => {
	const waiting = Promise.withResolvers(), save = Promise.withResolvers();
	const { provider, fake, ref } = await onShared(() => (waiting.resolve(), save.promise));
	const first = provider.release(ref, "delete");
	await waiting.promise;
	const labels = only(fake).labels;
	const missed = [];
	try {
		made(await provider.releaseById(ref.id, { "agentrun.run": labels["agentrun.run"] }, { withoutSave: true, onUnsaved: note => missed.push(note) }));
		assert.deepEqual(missed, [{ code: "stopped_at_once", left: false }]);
		await nothingLeft(fake, "interrupted save");
	} finally {
		save.resolve(SAVED);
		await first;
	}
});

test("an already absent shared mount is no proof that an earlier save landed", async () => {
	const { provider, fake, ref } = await onShared(() => ({ exitCode: 3, output: "" }));
	let saved = false;
	made(await provider.release(ref, "delete", { onSaved: () => { saved = true; } }));
	assert.equal(saved, false);
	await nothingLeft(fake, "absent mount");
});

test("a healthy shared disk gets its final save past the deadline", async t => {
	let saves = 0;
	const { provider, fake, ref } = await onShared(() => (++saves, SAVED));
	t.mock.timers.enable({ apis: ["Date"], now: Date.parse(only(fake).labels[DEADLINE]) + 1 });
	const results = [];
	made(await provider.release(ref, "delete", { onUnsaved: note => results.push(note), onSaved: () => results.push("saved") }));
	t.mock.timers.reset();
	assert.equal(saves, 1);
	assert.deepEqual(results, ["saved"]);
	await nothingLeft(fake, "deadline");
});

test("stop withoutSave parks an agent's own computer", async () => {
	const { provider, fake, ref } = await onShared(() => SAVED);
	only(fake).labels["agentrun.owner"] = "agent:one";
	const paused = [];
	fake.host.facts.parks = "pause";
	Object.assign(fake.host, { pause: async id => paused.push(id), resume: async () => {} });
	made(await provider.release(ref, "stop", { withoutSave: true, onUnsaved: assert.fail }));
	assert.deepEqual(paused, [ref.id]);
	assert.deepEqual(fake.live().map(m => m.id), [ref.id]);
});

test("a confirmed lost exclusive mount checks in and deletes without waiting for another save", async () => {
	const { provider, fake } = setup({}, { box: { reached: [] }, archil: { checkin: { exitCode: 1, output: "disconnected" } } });
	const ref = made(await create(provider, ARCHIL_SPEC));
	only(fake).box.syncExit = 7;
	const before = fake.syncs.length;
	const missed = [];
	made(await provider.release(ref, "delete", { mountLost: true, onUnsaved: note => missed.push(note), onSaved: assert.fail }));
	assert.equal(fake.syncs.length, before);
	assert.equal(fake.rootRuns.filter(r => r.verb === "checkin").length, 1);
	assert.deepEqual(missed, [{ code: "gone", left: false }]);
	await nothingLeft(fake, "lost mount");
});
