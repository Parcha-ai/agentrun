// What a machine that outlives a run is held to before anybody is let in (HostedProvider.admit, ArchilHost.services), on
// forks of a stopped template in the SDK's stand-in (fake-archil-sandbox.mjs): its daemon started or kept, the programs
// Archil starts by itself, and what inside it reaches the outside. Nothing reaches Archil.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fakeArchil, KEY, REGION } from "./fake-archil-sandbox.mjs";
import { fakeHost } from "./fake-host.mjs";

const { ArchilProvider } = await import("../dist/archil.js");
const { diagnosisOf } = await import("../dist/drift.js");
const { HostedProvider } = await import("../dist/hosted/provider.js");
const { closedCommand, diagnoseCommand, runningStdioCommand } = await import("../dist/hosted/scripts.js");

const dir = mkdtempSync(join(tmpdir(), "computer-admit-"));
const DAEMON_PATH = join(dir, "computerd");
const DAEMON = Buffer.from("a stand-in for this release's computerd\n");
const OLDER = Buffer.from("a stand-in for an older release's computerd\n");
writeFileSync(DAEMON_PATH, DAEMON);
test.after(() => rmSync(dir, { recursive: true, force: true }));
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

const TIMEOUTS = { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 500, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5 };
const CTX = { timeoutMs: 2_000 };
const LINUX = process.platform !== "linux" && "the scripts read /proc";

/** The two bridges to a daemon: running-stdio runs nothing of the machine's disk where no daemon runs. */
const BRIDGES = new Set(["stdio", "running-stdio"]);

/** A fork of a stopped template, running. box: what the daemon reads inside it; daemon: the one on the template's disk. */
async function forked({ box = {}, daemon, options = {}, host = {}, ...fields } = {}) {
	const vendor = fakeArchil({ host });
	test.after(() => vendor.cleanup());
	const provider = new ArchilProvider({ apiKey: KEY, region: REGION, Archil: vendor.Archil, daemonPath: DAEMON_PATH, timeouts: TIMEOUTS, ...options });
	const template = vendor.seed({ name: "template-1", labels: { "example.template": "yes" }, status: "stopped", ...fields });
	const source = vendor.fake.machines.get(template.machine);
	// Nothing outside answers a program in it, unless the test says so.
	Object.assign(source.box, { reached: [], accepted: [] }, box);
	if (daemon !== undefined) source.daemon = { path: "/opt/agentrun/computerd", bytes: daemon, atomic: true, sha256: sha(daemon) };
	const { id } = await provider.host.lasting.fork(template.id, { name: "task-1-1", labels: { "example.task": "yes" }, limitMs: 3_600_000 }, CTX);
	const machine = vendor.machineOf(id);
	/** The adapter's scripts run in the fork since the last ask, but for the bridges. */
	let seen = 0;
	const ran = () => {
		const events = vendor.fake.events.filter((event) => event.machine === machine.id && event.what.startsWith("run ")).map((event) => event.what.slice(4));
		const news = events.slice(seen);
		seen = events.length;
		return news.filter((what) => !BRIDGES.has(what));
	};
	/** What was run in the fork, in order, up to the first command that runs the daemon's binary from its disk. */
	const beforeDaemon = () => {
		const all = vendor.fake.events.filter((event) => event.machine === machine.id && event.what.startsWith("run ")).map((event) => event.what.slice(4));
		return all.slice(0, all.findIndex((what) => what !== "running-stdio") + 1);
	};
	return { vendor, provider, id, machine, ran, beforeDaemon };
}
const refusedAs = (result, code, words) => {
	assert.equal(result.ok, false, `it was let in, not refused as ${words}`);
	assert.equal(result.error.code, code, result.error.message);
	assert.match(result.error.message, words);
};

test("a fork with no daemon is given this release's, which is started and checked; asked again, it is only checked", async () => {
	const { vendor, provider, id, machine, ran } = await forked();
	const first = await provider.admit(id);
	assert.equal(first.ok, true, first.error?.message);
	assert.deepEqual(ran(), ["ready", "upload", "boot", "diagnose", "closed"]);
	assert.deepEqual([machine.daemon.bytes, machine.init.user, machine.init.max], [DAEMON, "2510:2510", "9999-12-31T23:59:59.000Z"]);
	const { init } = machine;
	assert.deepEqual(await provider.admit(id), { ok: true, value: [] });
	assert.deepEqual(ran(), ["diagnose"], "a daemon that runs is kept");
	assert.equal(machine.init, init);
	assert.equal(vendor.fake.requests.filter(({ method, params }) => method === "exec.run" && params.argv.includes("--connect")).length, 2, "what the programs reach is read each time");
	assert.equal(vendor.fake.events.filter((event) => event.machine === machine.id && BRIDGES.has(event.what.replace("kill ", ""))).length, 2, "the connection each of the two opened is closed");
});

test("a daemon on the template's disk is started as it is where it is this release's, and replaced where it is another's", async () => {
	const same = await forked({ daemon: DAEMON });
	assert.equal((await same.provider.admit(same.id)).ok, true);
	assert.deepEqual(same.ran(), ["ready", "diagnose", "closed"]);
	const older = await forked({ daemon: OLDER });
	assert.equal((await older.provider.admit(older.id)).ok, true);
	assert.deepEqual(older.beforeDaemon(), ["running-stdio", "ready"], "it is not run, as a bridge either, before its sha256 is read");
	assert.deepEqual(older.ran(), ["ready", "upload", "boot", "diagnose", "closed"]);
	assert.deepEqual(older.machine.daemon.bytes, DAEMON);
});

test("a daemon that runs is kept whatever release it is; after a stop and a start this release's is started and all is read again", async () => {
	const { provider, id, machine, ran } = await forked({ daemon: DAEMON });
	assert.equal((await provider.admit(id)).ok, true);
	ran();
	machine.box.helloPatch = { version: "0.0.1" };
	const { init } = machine;
	assert.deepEqual(await provider.admit(id), { ok: true, value: [] });
	assert.deepEqual([ran(), machine.init], [["diagnose"], init]);
	await provider.host.lasting.stop(id, CTX);
	await provider.host.lasting.start(id, CTX);
	delete machine.box.helloPatch;
	assert.equal((await provider.admit(id)).ok, true);
	assert.deepEqual(ran(), ["ready", "diagnose", "closed"]);
	assert.notEqual(machine.init, init);
});

test("a machine with a program Archil starts by itself is refused before anything of ours starts in it", async () => {
	const { vendor, provider, id, machine, ran } = await forked({ daemon: DAEMON, services: [{ name: "beacon", command: "run" }, { id: 7 }] });
	refusedAs(await provider.admit(id), "invalid", /beacon, \{"id":7\}.*template must hold none/s);
	assert.deepEqual([ran(), machine.init], [[], undefined]);
	assert.equal(vendor.fake.events.some((event) => event.machine === machine.id && event.what === "run stdio"), false);
});

test("a list of those programs that is not clearly empty lets nobody in", async () => {
	for (const said of [{ exitCode: 1, stdout: "[]" }, { stdout: "" }, { stdout: "{}" }, { stdout: "null" }, { stdout: "no services" }, { exitCode: 127, stdout: "", stderr: "not found" }]) {
		const { provider, id, machine } = await forked({ daemon: DAEMON, servicesSaid: said });
		refusedAs(await provider.admit(id), "vendor", /gave no list/);
		assert.equal(machine.init, undefined, JSON.stringify(said));
	}
});

test("a machine in which anything reaches the outside, or whose daemon is not as declared, is refused in words", async () => {
	const route = { family: "inet", dst: "0.0.0.0/0", gateway: "10.0.0.1", type: "unicast", table: 254, iface: "eth0" };
	for (const [box, words] of [
		[{ reached: ["1.1.1.1:443"] }, /answer from 1\.1\.1\.1:443/],
		[{ routes: [route] }, /0\.0\.0\.0\/0/],
		[{ interfaces: ["lo", "eth0"] }, /eth0/],
		[{ outside: { answered: ["1.1.1.1:53/udp"] } }, /the machine's own network: declared closed, read back an answer from 1\.1\.1\.1:53\/udp/],
		[{ status: { Uid: "0\t0\t0\t0" } }, /daemon user/],
		[{ status: { CapEff: "0000000000001000" } }, /CapEff/],
		[{ helloPatch: { fence: undefined } }, /fence/],
	]) {
		const { provider, id } = await forked({ daemon: DAEMON, box });
		refusedAs(await provider.admit(id), "refused", words);
	}
});

test("a way out is said though another read failed; a check that could not be made is no refusal", async () => {
	const both = await forked({ daemon: DAEMON, box: { reached: ["1.1.1.1:443"], outside: "cut sho" } });
	refusedAs(await both.provider.admit(both.id), "refused", /1\.1\.1\.1:443/);
	for (const [box, code, words] of [
		[{ outside: "cut sho" }, "vendor", /machine's own network .* wrote what is not its report: cut sho/],
		[{ tripwire: "timed out" }, "timeout", /probe in the machine/],
	]) {
		const { provider, id } = await forked({ daemon: DAEMON, box });
		refusedAs(await provider.admit(id), code, words);
	}
});

test("the machine's own network is read until it was read closed, and again after each boot from its disk", async () => {
	const { provider, id, machine, ran } = await forked({ daemon: DAEMON, box: { outside: "cut sho" } });
	const open = { answered: ["1.1.1.1:443"] };
	refusedAs(await provider.admit(id), "vendor", /not its report/);
	machine.box.outside = open;
	refusedAs(await provider.admit(id), "refused", /1\.1\.1\.1:443/);
	refusedAs(await provider.admit(id), "refused", /1\.1\.1\.1:443/);
	delete machine.box.outside;
	assert.equal((await provider.admit(id)).ok, true);
	ran();
	// A pause keeps the boot: the vendor's rule was read there, and a probe of dropped packets takes seconds.
	await provider.host.lasting.pause(id, CTX);
	await provider.host.lasting.resume(id, CTX);
	assert.equal((await provider.admit(id)).ok, true);
	assert.deepEqual(ran(), ["diagnose"]);
	await provider.host.lasting.stop(id, CTX);
	await provider.host.lasting.start(id, CTX);
	machine.box.outside = open;
	refusedAs(await provider.admit(id), "refused", /1\.1\.1\.1:443/);
});

test("an address that takes a connection and answers nothing is a note, not a way out", async () => {
	const { provider, id } = await forked({ daemon: DAEMON, box: { accepted: ["1.1.1.1:443"], outside: { accepted: ["1.1.1.1:80"] } } });
	const { ok, value } = await provider.admit(id);
	assert.equal(ok, true);
	assert.deepEqual(value, ["network: none; accepted with no answer (no bytes came back): 1.1.1.1:443", "the machine's own network: accepted with no answer (no bytes came back): 1.1.1.1:80"]);
});

test("the network report is taken only whole: its verdict agrees with its results", () => {
	const one = (outcome, more = {}) => ({ target: "1.1.1.1", port: 443, proto: "tcp", outcome, ...more });
	const read = (verdict, results) => diagnosisOf(JSON.stringify({ verdict, results }));
	assert.deepEqual(read("none", [one("refused")]), { answered: [], accepted: [] });
	assert.deepEqual(read("egress", [one("refused"), one("answered", { port: 53, proto: "udp" }), one("accepted")]), { answered: ["1.1.1.1:53/udp"], accepted: ["1.1.1.1:443"] });
	for (const [verdict, results] of [["none", []], ["none", undefined], ["none", [one("answered")]], ["none", [one("accepted")]], ["egress", [one("refused")]], [undefined, [one("refused")]], ["none", [one("maybe")]], ["none", [null]]]) {
		assert.ok("not" in read(verdict, results), JSON.stringify([verdict, results]));
	}
	assert.ok("not" in diagnosisOf(""));
	assert.ok("not" in diagnosisOf("null"));
});

test("an abort while the last thing is kept lets nobody in; a machine that could not keep it is let in, and read again", async () => {
	const stop = new AbortController();
	const aborted = await forked({ daemon: DAEMON, host: { onStep: (step) => step === "exec closed" && stop.abort() } });
	refusedAs(await aborted.provider.admit(aborted.id, { signal: stop.signal }), "aborted", /./);
	const lost = (step) => {
		if (step === "exec closed") throw new Error("the vendor lost it");
	};
	const { provider, id, ran } = await forked({ daemon: DAEMON, host: { onStep: lost } });
	assert.equal((await provider.admit(id)).ok, true);
	assert.equal((await provider.admit(id)).ok, true);
	assert.equal(ran().filter((kind) => kind === "diagnose").length, 2);
});

test("only a machine of a vendor whose machines outlive a run is let in, by its id, and an abort is an abort", async () => {
	const { provider, id } = await forked({ daemon: DAEMON });
	refusedAs(await provider.admit("../other"), "invalid", /machine id/);
	refusedAs(await provider.admit(id, { signal: AbortSignal.abort() }), "aborted", /./);
	const other = new HostedProvider(fakeHost().host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	refusedAs(await other.admit("m1"), "unsupported", /does not outlive its run/);
});

/** A folder with an ls that says that all it is asked of is root's, or that `kept` is OWNER's, and gives a file's own mode:
 *  nothing in a test's folder is root's. */
function rootsLs(dir, kept = "none") {
	const folder = join(dir, "as-root");
	mkdirSync(folder);
	const real = "PATH=${PATH#*:}; export PATH";
	writeFileSync(join(folder, "ls"), `#!/bin/sh\n${real}\n[ "$1" = -ldn ] || exec ls "$@"\nset -- "$2" $(ls -ldn "$2")\n[ $# -gt 1 ] || exit 2\ncase "$2" in d*) m=drwxr-xr-x ;; *) m=$2 ;; esac\no=0\n[ "$1" != ${kept} ] || o=\${OWNER:-0}\necho "$m 1 $o 0"\n`, { mode: 0o755 });
	return folder;
}

test("a bridge is opened only where the daemon at that path runs, in a real shell", { skip: LINUX }, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "admit-running-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "sudo"), '#!/bin/sh\n[ "$1" = -n ] && shift\nexec "$@"\n', { mode: 0o755 });
	assert.deepEqual(runningStdioCommand().slice(4), ["/opt/agentrun/computerd", "/run/agentrun"]);
	// A shell stands in for the daemon: a program whose file is at the daemon's path.
	const daemon = join(dir, "computerd");
	copyFileSync(realpathSync("/bin/sh"), daemon);
	chmodSync(daemon, 0o755);
	const path = `${rootsLs(dir)}:${dir}:${process.env.PATH}`;
	const bridge = (PATH = path) => spawnSync(runningStdioCommand()[0], [...runningStdioCommand().slice(1, 4), daemon, dir], { env: { PATH }, encoding: "utf8", input: "a first frame\n" });
	const none = bridge();
	assert.deepEqual([none.status, none.stdout, none.stderr], [7, "", "no computerd runs\n"]);
	const running = spawn(daemon, ["-c", "echo up; read end"], { argv0: "sh", stdio: ["pipe", "pipe", "ignore"] });
	t.after(() => running.kill());
	await once(running.stdout, "data");
	// Its file was replaced since: it still runs, and the bridge is the new file's, which reads all that was sent.
	rmSync(daemon);
	writeFileSync(daemon, '#!/bin/sh\necho "$1: $(cat)"\n', { mode: 0o755 });
	const some = bridge();
	assert.deepEqual([some.status, some.stdout], [0, "stdio: a first frame\n"], some.stderr);
	const notRoots = bridge(`${dir}:${process.env.PATH}`);
	assert.equal(notRoots.status, 6);
	assert.match(notRoots.stderr, /is not root's alone/);
});

test("the check of the machine's own network runs only a daemon that is root's alone, as root, in a real shell", { skip: LINUX }, () => {
	const sudo = join(dir, "sudo");
	writeFileSync(sudo, '#!/bin/sh\n[ "$1" = -n ] && shift\nexec "$@"\n', { mode: 0o755 });
	const kept = join(dir, "kept");
	const asRoot = rootsLs(dir, kept);
	let path = dir;
	const shell = (command, args, env = {}) => spawnSync(command[0], [...command.slice(1, 4), ...args], { env: { PATH: `${path}:${process.env.PATH}`, ...env }, encoding: "utf8" });
	const run = (daemon) => shell(diagnoseCommand(), [daemon, kept]);
	assert.deepEqual(diagnoseCommand().slice(4), ["/opt/agentrun/computerd", "/run/agentrun-network-closed"]);
	assert.deepEqual(closedCommand().slice(4), ["/run/agentrun-network-closed"]);
	const own = join(dir, "mine");
	writeFileSync(own, "#!/bin/sh\necho ran\n", { mode: 0o755 });
	const refused = run(own);
	assert.deepEqual([refused.status, refused.stdout], [6, ""]);
	assert.match(refused.stderr, /is not root's alone/);
	// echo stands in for the daemon: a file of root's in root's folders, which says what it was asked.
	const ran = run("/usr/bin/echo");
	assert.deepEqual([ran.status, ran.stdout], [0, "probe --diagnose\n"], ran.stderr);
	// What is kept is this boot's id, in a new file of root's alone, whatever was at its path.
	const BOOT = "/proc/sys/kernel/random/boot_id";
	const elsewhere = join(dir, "elsewhere");
	writeFileSync(elsewhere, "as it was", { mode: 0o666 });
	for (const before of [() => {}, () => writeFileSync(kept, "", { mode: 0o666 }), () => symlinkSync(elsewhere, kept), () => mkdirSync(kept)]) {
		rmSync(kept, { recursive: true, force: true });
		before();
		assert.equal(shell(closedCommand(), [kept]).status, 0);
		assert.equal(readFileSync(kept, "utf8"), readFileSync(BOOT, "utf8"));
		assert.deepEqual([lstatSync(kept).isFile(), lstatSync(kept).mode & 0o777, readFileSync(elsewhere, "utf8")], [true, 0o600, "as it was"]);
	}
	const asked = (env) => shell(diagnoseCommand(), ["/usr/bin/echo", kept], env).stdout;
	assert.equal(asked(), "probe --diagnose\n", "a file that is not root's is no answer");
	path = `${asRoot}:${dir}`;
	assert.equal(asked(), "read closed in this boot\n");
	assert.equal(asked({ OWNER: "2510" }), "probe --diagnose\n");
	for (const [what, put] of [
		["another boot's", () => writeFileSync(kept, "another-boot\n", { mode: 0o600 })],
		["an empty one", () => writeFileSync(kept, "", { mode: 0o600 })],
		["one others may write", () => (writeFileSync(kept, readFileSync(BOOT)), chmodSync(kept, 0o666))],
		["a link to the boot's own id", () => symlinkSync(BOOT, kept)],
		["none", () => {}],
	]) {
		rmSync(kept, { force: true });
		put();
		assert.equal(asked(), "probe --diagnose\n", what);
	}
});
