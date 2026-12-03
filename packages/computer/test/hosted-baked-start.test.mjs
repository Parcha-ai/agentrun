// A hosted create from a built bake (MachineBake.build, Daytona's way): the image is built by the vendor FROM the
// spec's image with the daemon and the baked-start entrypoint in it (no seed machine), and a create of it starts with
// MachineRequest.env alone. The entrypoint, run by the vendor as root as the machine boots, holds the daemon to
// AGENTRUN_DAEMON_SHA256, closes the session buses and starts init from AGENTRUN_INIT_ARGS: the adapter runs no command
// before the daemon's bridge, and the checks from inside (hello, the four reads, the gate, the tripwire) are as ever.
// One whose entrypoint started nothing refuses the create in init's log's words, the image forgotten when its daemon
// was not this create's. Against the one fake host (test/fake-host.mjs), and baked-start itself under sh with stand-ins
// for what needs root.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fakeHost } from "./fake-host.mjs";

const { HostedProvider } = await import("../dist/hosted/provider.js");
const scripts = await import("../dist/hosted/scripts.js");
const { staleBakes } = await import("../dist/hosted/bake.js");
const { MACHINE_TOKEN_SOURCE } = await import("../dist/index.js");

const SPEC = { image: "img", lifetimeMs: 600_000, network: "none" };
const TIMEOUTS = { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 1_000, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5, listedMs: 500, listedStableMs: 0, mountMs: 2_000 };
const DAY = 86_400_000;
const dir = mkdtempSync(join(tmpdir(), "computer-built-"));
const DAEMON_PATH = join(dir, "computerd");
const DAEMON_BYTES = Buffer.from("a stand-in for computerd, linux/amd64, built into the image\n");
writeFileSync(DAEMON_PATH, DAEMON_BYTES);
const SHA256 = createHash("sha256").update(DAEMON_BYTES).digest("hex");
test.after(() => rmSync(dir, { recursive: true, force: true }));

let requests = 0;
const create = (provider, spec = SPEC, mark) => provider.create(spec, { requestId: `built-${++requests}`, ...(mark ? { mark } : {}) });
const made = (result) => {
	assert.equal(result.ok, true, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
	return result.value;
};
const setup = (hostOptions = {}, options = {}) => {
	const fake = fakeHost({ bake: "ok", build: "ok", find: true, ...hostOptions });
	const notes = [];
	const provider = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS, onNote: (note) => notes.push(note), ...options });
	return { fake, provider, notes };
};
const runsOf = (fake, id) => fake.events.filter(({ machine, what }) => machine === id && what.startsWith("run ")).map(({ what }) => what);
const uploadsOf = (fake, id) => fake.uploads.filter(({ machine }) => machine === id);
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(what, ready, ms = 2_000) {
	const end = Date.now() + ms;
	while (!ready()) {
		if (Date.now() > end) assert.fail(`${what} did not happen within ${ms} ms`);
		await pause(2);
	}
}

test("a host that builds: the bake is one build FROM the spec's image with the daemon and the baked-start entrypoint, named as a bake is, with no seed machine and no snapshot", async () => {
	const { fake, provider } = setup();
	const first = made(await create(provider));
	assert.deepEqual(
		runsOf(fake, first.id).filter((what) => what !== "run stdio"),
		["run boot"],
		"the first create installs the daemon as ever",
	);
	const image = made(await provider.bakeImage("img"));
	assert.equal(fake.builds.length, 1, "one build");
	const [built] = fake.builds;
	assert.equal(built.image, "img", "FROM the spec's image");
	assert.match(built.name, /^agentrun-seed-[0-9a-f]{8}-[0-9a-f]{12}$/, "a bake's name: the prefix, 8 hex of the account, host and image, 12 of the build");
	assert.equal(image, built.name, "the image a create names is the build's");
	assert.deepEqual(built.daemon, DAEMON_BYTES, "the daemon's bytes, whole");
	assert.equal(built.sha256, SHA256);
	assert.equal(built.entrypoint.path, "/opt/agentrun/baked-start", "beside the daemon, in the directory that is root's alone");
	assert.equal(built.entrypoint.script, scripts.bakedStart(), "the entrypoint is baked-start, generated");
	assert.ok(built.timeoutMs >= 600_000, `a build is minutes, not a request: ${built.timeoutMs}`);
	assert.deepEqual(fake.seeds(), [], "no seed machine");
	assert.deepEqual(fake.bakes, [], "no snapshot of a machine");
	await provider.release(first, "delete");
});

test("a create from a built image: the request names it with the env alone (the daemon's sha256 and init's flags, nothing secret), and the adapter runs no command before the daemon's bridge: no upload, no install, no ready", async () => {
	const { fake, provider } = setup({ sockets: ["/tmp/dbus-Y8OW6E3FDx"] });
	const image = made(await provider.bakeImage("img"));
	const marks = [];
	const ref = made(await create(provider, SPEC, (step) => marks.push(step)));
	const m = fake.machines.get(ref.id);
	assert.equal(m.request.image, image, "a new machine of the built image");
	assert.equal(m.labels["agentrun.computer.image"], "img", "its image label is still the spec's");
	const { env } = m.request;
	assert.deepEqual(Object.keys(env).sort(), ["AGENTRUN_DAEMON_SHA256", "AGENTRUN_INIT_ARGS"], "exactly these");
	assert.equal(env.AGENTRUN_DAEMON_SHA256, SHA256);
	assert.deepEqual(env.AGENTRUN_INIT_ARGS.split(" "), ["--deadline", m.labels["agentrun.computer.deadline"], "--user", "2510:2510", "--own-network", "--max-deadline", m.labels["agentrun.computer.max-deadline"]], "init's flags as start gives them");
	for (const value of Object.values(env)) {
		assert.doesNotMatch(value, new RegExp(MACHINE_TOKEN_SOURCE), "no machine token");
		assert.doesNotMatch(value, /bearer|secret|token|key/i, "nothing that names a credential");
	}
	assert.equal(m.request.boot, undefined, "no dial boot");
	assert.equal(m.request.command, undefined, "no command: the image's entrypoint starts init");
	assert.deepEqual(runsOf(fake, ref.id), ["run stdio"], "the bridge is the first and only command");
	assert.deepEqual(uploadsOf(fake, ref.id), [], "no upload");
	assert.equal(m.init?.user, "2510:2510", "init started by the entrypoint");
	assert.match(m.initLog, new RegExp(`^sha256 ${SHA256}$`, "m"), "the entrypoint read the daemon back before it started it");
	assert.match(m.initLog, /^closed \/tmp\/dbus-Y8OW6E3FDx$/m, "and closed the session buses first");
	for (const step of ["upload", "install", "init", "ready", "verify"]) assert.equal(marks.includes(step), false, `no ${step} mark: ${marks.join(", ")}`);
	assert.ok(marks.includes("hello") && marks.includes("inside"), marks.join(", "));
	await provider.release(ref, "delete");
});

test("a synced folder's create from a built image: the env names the folder too, and the entrypoint makes it the computer user's before init", async () => {
	const { fake, provider } = setup();
	made(await provider.bakeImage("img"));
	// A synced folder is made under a run's claim epoch: its labels name both.
	const ref = made(await create(provider, { ...SPEC, labels: { "agentrun.run": "r1", "agentrun.epoch": "3" }, mount: { kind: "sync" } }));
	const m = fake.machines.get(ref.id);
	assert.deepEqual(Object.keys(m.request.env).sort(), ["AGENTRUN_DAEMON_SHA256", "AGENTRUN_INIT_ARGS", "AGENTRUN_WORKSPACE"]);
	assert.equal(m.request.env.AGENTRUN_WORKSPACE, "/workspace");
	assert.deepEqual(m.box.workspace, { path: "/workspace", type: "dir", owner: "2510:2510", mode: 0o700 });
	assert.deepEqual(runsOf(fake, ref.id), ["run stdio"]);
	await provider.release(ref, "delete");
});

test("a built image whose daemon reads another sha256: the entrypoint starts nothing, and the create is refused at once in init's log's words, its machine deleted and the image forgotten; the next create installs", async () => {
	const { fake, provider } = setup({}, { timeouts: { ...TIMEOUTS, helloMs: 8_000 } });
	const image = made(await provider.bakeImage("img"));
	assert.deepEqual(
		fake.builds.map(({ name }) => name),
		[image],
		"a built image, not a seed's snapshot",
	);
	fake.tamper(image);
	const began = Date.now();
	const refused = await create(provider);
	assert.equal(refused.ok, false);
	assert.equal(refused.error.code, "refused");
	assert.match(refused.error.message, new RegExp(`the daemon in the baked image ${image} reads sha256 ${"1".repeat(64)}, not ${SHA256}, so it was not started; the image is forgotten, and the next create installs the daemon`));
	assert.ok(Date.now() - began < 3_000, `refused from init's log, never by waiting out helloMs: ${Date.now() - began} ms`);
	assert.deepEqual(fake.forgotten, [image], "the image forgotten");
	const machine = [...fake.machines.values()].find((one) => one.request?.image === image);
	assert.equal(machine.request.env.AGENTRUN_DAEMON_SHA256, SHA256, "the entrypoint was given the sha256 it refused");
	assert.equal(
		runsOf(fake, machine.id).some((what) => what === "run boot" || what.startsWith("run verify")),
		false,
		`no install and no verify: the entrypoint refused it (${runsOf(fake, machine.id).join(", ")})`,
	);
	assert.equal(machine.init, undefined, "init never started");
	assert.equal(machine.deleted, true, "its machine deleted");
	const next = made(await create(provider));
	assert.equal(fake.machines.get(next.id).request.image, "img", "the next create installs");
	assert.equal(fake.machines.get(next.id).request.env, undefined, "with no env");
	assert.deepEqual(
		runsOf(fake, next.id).filter((what) => what !== "run stdio"),
		["run boot"],
	);
	await provider.release(next, "delete");
});

test("a built image whose entrypoint read our daemon but closed no session bus: refused in its words, init never started, and the image is kept (its daemon was ours)", async () => {
	const { fake, provider } = setup({ sockets: ["/tmp/dbus-held"], socketsFail: "/tmp/dbus-held" }, { timeouts: { ...TIMEOUTS, helloMs: 8_000 } });
	const image = made(await provider.bakeImage("img"));
	const began = Date.now();
	const refused = await create(provider);
	assert.equal(refused.ok, false);
	assert.equal(refused.error.code, "refused");
	assert.match(refused.error.message, /init was not started: a session bus in \/tmp was not closed/);
	assert.match(refused.error.message, /failed \/tmp\/dbus-held/);
	assert.ok(Date.now() - began < 3_000, `${Date.now() - began} ms`);
	assert.deepEqual(fake.forgotten, [], "the image stands");
	assert.equal(fake.images.has(image), true);
});

test("a host whose names are unique and whose create answers the machine: nothing is listed or read before the create, and nothing read of the machine before its bridge", async () => {
	const { fake, provider } = setup({ answersMachine: true, facts: { uniqueNames: true } });
	made(await provider.bakeImage("img"));
	fake.calls.length = 0;
	const marks = [];
	const ref = made(await create(provider, SPEC, (step) => marks.push(step)));
	const names = fake.calls.map(([name]) => name);
	const created = names.indexOf("create");
	assert.deepEqual(names.slice(0, created), [], `nothing before the create: ${names.slice(0, created).join(", ")}`);
	const bridge = names.indexOf("exec stdio");
	assert.ok(bridge > created, names.join(", "));
	assert.deepEqual(
		names.slice(created + 1, bridge).filter((name) => name === "get"),
		[],
		`no read of the machine before its bridge: ${names.join(", ")}`,
	);
	assert.equal(marks.includes("running"), false, marks.join(", "));
	await provider.release(ref, "delete");
});

test("a host whose names are unique: a create of a request another instance made is refused exists by the vendor and adopts the machine the name lists", async () => {
	const fake = fakeHost({ answersMachine: true, facts: { uniqueNames: true } });
	const one = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	const two = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	const first = made(await one.create(SPEC, { requestId: "built-same-request" }));
	const second = made(await two.create(SPEC, { requestId: "built-same-request" }));
	assert.equal(second.id, first.id, "the same computer");
	assert.equal(fake.live().length, 1, "one machine");
	assert.equal(fake.creates(), 2, "the second create was asked, and refused");
	await one.release(first, "delete");
});

test("on a host whose names are unique, the convergence reads run beside the start and create answers only once they have: a listing held holds the answer, never the bridge", async () => {
	let holding = false;
	let release;
	const gate = new Promise((done) => (release = done));
	const { fake, provider } = setup({
		answersMachine: true,
		facts: { uniqueNames: true },
		onStep: async (step) => {
			if (step === "list" && holding) await gate;
		},
	});
	made(await provider.bakeImage("img"));
	holding = true;
	let answered = false;
	const creating = create(provider).then((result) => ((answered = true), result));
	await until("the bridge", () => fake.calls.some(([name]) => name === "exec stdio"));
	await until("the inside reads", () => fake.requests.some(({ method }) => method === "files.read"));
	await pause(50);
	assert.equal(answered, false, "the answer waits for the convergence it overlapped");
	holding = false;
	release();
	const ref = made(await creating);
	await provider.release(ref, "delete");
});

test("on a host whose names are unique, a second machine of the request the overlapped convergence finds is settled before the answer: the oldest is kept and answered, this create's deleted", async () => {
	let injected;
	const { fake, provider } = setup({
		answersMachine: true,
		facts: { uniqueNames: true },
		onStep: (step) => {
			if (step !== "list" || injected !== undefined) return;
			const ours = [...fake.machines.values()].find((one) => one.request?.labels?.["agentrun.computer.name"] !== undefined && !one.deleted);
			if (ours?.init === undefined) return;
			// Another instance's machine of the request, made before ours and up as ours is: the listing shows it now.
			injected = fake.add({ labels: ours.request.labels, image: ours.image });
			injected.createdAt = new Date(0);
			injected.daemon = { ...ours.daemon };
			injected.init = { ...ours.init };
		},
	});
	made(await provider.bakeImage("img"));
	fake.calls.length = 0;
	const result = made(await create(provider));
	const names = fake.calls.map(([name]) => name);
	assert.equal(names[0], "create", `the create first, the convergence beside its start: ${names.join(", ")}`);
	assert.notEqual(injected, undefined, "the listing showed the other machine");
	assert.equal(result.id, injected.id, "the oldest is the request's computer");
	const ours = [...fake.machines.values()].find((one) => one.request?.labels?.["agentrun.computer.name"] !== undefined && one.id !== injected.id);
	assert.equal(ours.deleted, true, "this create's machine deleted");
	await provider.release(result, "delete");
});

test("on a host whose names are unique, a machine of the request listed only after the first convergence read is settled by the last, from the bridge's hello, before the answer", async () => {
	let lists = 0;
	let injected;
	const { fake, provider } = setup({
		answersMachine: true,
		facts: { uniqueNames: true },
		onStep: (step) => {
			if (step !== "list") return;
			const ours = [...fake.machines.values()].find((one) => one.request?.labels?.["agentrun.computer.name"] !== undefined && !one.deleted);
			// The first read (from the vendor's answer) lists none; the next, the last, lists another instance's, older.
			if (ours === undefined || ++lists !== 2) return;
			injected = fake.add({ labels: ours.request.labels, image: ours.image });
			injected.createdAt = new Date(0);
			injected.daemon = { ...ours.daemon };
			injected.init = { ...ours.init };
		},
	});
	made(await provider.bakeImage("img"));
	const result = made(await create(provider));
	assert.notEqual(injected, undefined, "the last convergence read listed again");
	assert.equal(result.id, injected.id, "the oldest is the request's computer");
	const ours = [...fake.machines.values()].find((one) => one.request?.labels?.["agentrun.computer.name"] !== undefined && one.id !== injected.id);
	assert.equal(ours.deleted, true, "this create's machine deleted");
	await provider.release(result, "delete");
});

test("a create whose answer reads the machine still starting reads it until it runs: the answer stands for a get only where it reads as declared", async () => {
	const { fake, provider } = setup({ answersMachine: true, facts: { uniqueNames: true }, starting: 2 });
	made(await provider.bakeImage("img"));
	fake.calls.length = 0;
	const marks = [];
	const ref = made(await create(provider, SPEC, (step) => marks.push(step)));
	const names = fake.calls.map(([name]) => name);
	assert.ok(names.includes("get"), `read while it starts: ${names.join(", ")}`);
	assert.ok(marks.includes("running"), marks.join(", "));
	await provider.release(ref, "delete");
});

test("the daemon's four reads go out with hello, before its answer: a hello held holds none of them", async () => {
	let holding = false;
	let done = false;
	const during = [];
	const { provider } = setup({
		answersMachine: true,
		facts: { uniqueNames: true },
		onStep: (step) => {
			if (holding) during.push(step);
			if (step !== "hello" || holding || done) return;
			holding = true;
			return pause(150).then(() => {
				holding = false;
				done = true;
			});
		},
	});
	made(await provider.bakeImage("img"));
	const ref = made(await create(provider));
	assert.equal(done, true, "hello was held");
	assert.ok(during.includes("files.read"), `sent while hello was held: ${during.join(", ")}`);
	assert.ok(during.filter((step) => step === "files.stat").length >= 2, `sent while hello was held: ${during.join(", ")}`);
	await provider.release(ref, "delete");
});

test("network none's tripwire on a computer from a built image: an outside address that answers deletes it, as ever", async () => {
	const { fake, provider } = setup({ box: { reached: ["1.1.1.1:443"] } });
	made(await provider.bakeImage("img"));
	const ref = made(await create(provider));
	assert.deepEqual(runsOf(fake, ref.id), ["run stdio"], "from the built image");
	assert.equal(typeof ref.tripwire?.then, "function", "the tripwire runs");
	const tripped = await ref.tripwire;
	assert.equal(tripped.ok, false);
	assert.equal(tripped.error.code, "refused");
	assert.match(tripped.error.message, /1\.1\.1\.1:443/);
	assert.equal(fake.machines.get(ref.id).deleted, true, "deleted");
});

test("a build that fails is said once on onNote, and creates install the daemon as before", async () => {
	const { fake, provider, notes } = setup({ build: "fail" });
	const baked = await provider.bakeImage("img");
	assert.equal(baked.ok, false);
	assert.match(baked.error.message, /500: the build failed/);
	assert.equal(notes.filter(({ note }) => note.includes("500: the build failed")).length, 1, JSON.stringify(notes));
	const ref = made(await create(provider));
	assert.equal(fake.machines.get(ref.id).request.image, "img");
	assert.deepEqual(
		runsOf(fake, ref.id).filter((what) => what !== "run stdio"),
		["run boot"],
	);
	await provider.release(ref, "delete");
});

test("a build in flight never holds a create: it installs, and the creates after the build start from its image", async () => {
	const { fake, provider } = setup({ build: "hold" });
	const first = made(await create(provider));
	await until("the build", () => fake.builds.length === 1);
	assert.deepEqual(
		runsOf(fake, first.id).filter((what) => what !== "run stdio"),
		["run boot"],
	);
	await fake.releaseBake();
	await pause(20);
	const second = made(await create(provider));
	assert.equal(fake.machines.get(second.id).request.image, fake.builds[0].name);
	assert.deepEqual(runsOf(fake, second.id), ["run stdio"]);
	await provider.release(first, "delete");
	await provider.release(second, "delete");
});

test("a bake's build name holds baked-start's sha256 with the daemon's: another entrypoint is another build, in the same group", async () => {
	const { fake, provider } = setup();
	made(await provider.bakeImage("img"));
	const [built] = fake.builds;
	const script = createHash("sha256").update(built.entrypoint.script).digest("hex");
	const tail = built.name.slice(built.name.lastIndexOf("-") + 1);
	assert.equal(tail, createHash("sha256").update(`${SHA256}\n${script}`).digest("hex").slice(0, 12), "12 hex of the daemon's sha256 and the script's");
	assert.notEqual(tail, SHA256.slice(0, 12), "never the daemon's alone: a changed script must be a new image");
});

test("the sweep after a build deletes this bake's group's old builds alone: never a box snapshot, a documents or GPU snapshot, another scope's group, another prefix, or a name past the group's shape", async () => {
	const { fake, provider } = setup({ listImages: true });
	const image = made(await provider.bakeImage("img"));
	const group = image.slice(0, image.lastIndexOf("-"));
	const old = new Date(Date.now() - 30 * DAY);
	const held = {
		"id-box": "agentrun-box-91bc4d1eed97",
		"id-documents": "agentrun-documents-91bc4d1eed97",
		"id-gpu": "agentrun-archil-gpu-h100-91bc4d1eed97",
		"id-other-scope": `agentrun-seed-${group.endsWith("00000000") ? "11111111" : "00000000"}-cccccccccccc`,
		"id-other-prefix": `agentrun-probe-${group.slice(-8)}-dddddddddddd`,
		"id-longer": `${group}-eeeeeeeeeeee-x`,
		"id-before": `x-${group}-ffffffffffff`,
		"id-ours-old": `${group}-999999999999`,
	};
	for (const [id, name] of Object.entries(held)) fake.images.set(id, { name, lastUsedAt: old, daemon: { bytes: Buffer.from("old") } });
	fake.images.set("id-ours-new", { name: `${group}-888888888888`, lastUsedAt: new Date(), daemon: { bytes: Buffer.from("new") } });
	// Another daemon build makes a new name in the same group, whose sweep runs now.
	const next = join(dir, "computerd-2");
	writeFileSync(next, Buffer.from("another computerd build\n"));
	made(await new HostedProvider(fake.host, { daemonPath: next, timeouts: TIMEOUTS }).bakeImage("img"));
	assert.deepEqual(fake.forgotten, ["id-ours-old"], "this group's old build alone");
	assert.deepEqual(
		staleBakes(
			Object.entries(held).map(([id, name]) => ({ image: id, name, lastUsedAt: old })),
			{ name: `${group}-aaaaaaaaaaaa`, image: "current" },
		),
		["id-ours-old"],
	);
});

// --- baked-start, run by sh: stand-ins only for what needs root ---

/**
 * A root dir with a bin of stand-ins: id says root; ls says root's alone (0755, owner 0) but for $OPEN, which anyone can
 * write; chown passes; chmod fails on a path in $STUCK. The daemon is a script that writes its working directory and
 * argv to `started`.
 */
function shellRoot(name) {
	const root = mkdtempSync(join(tmpdir(), name));
	const bin = join(root, "bin");
	mkdirSync(bin);
	const stub = (tool, body) => {
		writeFileSync(join(bin, tool), `#!/bin/sh\n${body}\n`);
		chmodSync(join(bin, tool), 0o755);
	};
	stub("id", 'case "$1" in -u) echo 0 ;; -un) echo root ;; *) echo "uid=0(root)" ;; esac');
	stub("ls", 'for x; do :; done; if [ "$x" = "${OPEN-}" ]; then echo "drwxrwxrwx 2 1000 1000 4096 Jan 1 00:00 $x"; else echo "drwxr-xr-x 2 0 0 4096 Jan 1 00:00 $x"; fi');
	stub("chown", "exit 0");
	stub("chmod", 'for x; do :; done; [ -n "${STUCK-}" ] && [ "$x" = "$STUCK" ] && exit 1; exec /bin/chmod "$@"');
	const started = join(root, "started");
	const daemon = join(root, "opt", "computerd");
	mkdirSync(join(root, "opt"));
	writeFileSync(daemon, `#!/bin/sh\necho "$(pwd) $*" > ${started}\n`);
	chmodSync(daemon, 0o755);
	const sha256 = createHash("sha256").update(readFileSync(daemon)).digest("hex");
	const paths = { daemon, work: join(root, "work"), socketDir: join(root, "run"), log: join(root, "init.log"), sockets: [`${root}/dbus-*`], hold: "exit 0" };
	const run = (env = {}, options = {}) => {
		const script = scripts.bakedStart({ ...paths, ...options });
		const ran = spawnSync("sh", ["-c", script], { env: { PATH: `${bin}:${process.env.PATH}`, ...env }, encoding: "utf8" });
		return { code: ran.status, out: ran.stdout + ran.stderr };
	};
	const log = () => (existsSync(paths.log) ? readFileSync(paths.log, "utf8") : undefined);
	return { root, daemon, sha256, started, paths, run, log };
}

const ARGS = "--deadline 2026-12-03T12:00:00.000Z --user 2510:2510 --own-network --network allow:*.example.com";

test("baked-start, run by sh: the daemon held to the env's sha256, then init started detached from its home with the env's flags, every word in init's log, root's alone", async () => {
	const { root, sha256, started, paths, run, log } = shellRoot("computer-baked-start-");
	try {
		const ran = run({ AGENTRUN_DAEMON_SHA256: sha256, AGENTRUN_INIT_ARGS: ARGS });
		assert.equal(ran.code, 0, ran.out);
		await until("init", () => existsSync(started), 5_000);
		assert.equal(readFileSync(started, "utf8"), `${paths.work} init ${ARGS}\n`, "from its home, its flags word for word: no glob of *.example.com");
		assert.match(log(), new RegExp(`^sha256 ${sha256}$`, "m"));
		assert.doesNotMatch(log(), /not started/);
		assert.equal(statSync(paths.log).mode & 0o777, 0o600, "the log is root's alone (umask 077)");
		assert.equal(existsSync(paths.socketDir), true, "the socket directory made");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("baked-start, run by sh: no sha256 in the env (a machine no create started) starts nothing and writes nothing", async () => {
	const { root, started, run, log } = shellRoot("computer-baked-none-");
	try {
		assert.equal(run({ AGENTRUN_INIT_ARGS: ARGS }).code, 0);
		await pause(200);
		assert.equal(existsSync(started), false);
		assert.equal(log(), undefined);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("baked-start, run by sh: a daemon that reads another sha256, or a path another user can write, starts nothing, and says why and BAKED_REFUSED in the log", async () => {
	const { root, sha256, started, paths, run, log } = shellRoot("computer-baked-refuse-");
	try {
		run({ AGENTRUN_DAEMON_SHA256: "0".repeat(64), AGENTRUN_INIT_ARGS: ARGS });
		await pause(200);
		assert.equal(existsSync(started), false, "never started");
		assert.match(log(), new RegExp(`^sha256 ${sha256}$`, "m"));
		assert.match(log(), new RegExp(`the daemon at ${paths.daemon} reads sha256 ${sha256}, not ${"0".repeat(64)}, so it is not started`));
		assert.equal(log().trimEnd().split("\n").at(-1), scripts.BAKED_REFUSED);
		run({ AGENTRUN_DAEMON_SHA256: sha256, AGENTRUN_INIT_ARGS: ARGS, OPEN: join(root, "opt") });
		await pause(200);
		assert.equal(existsSync(started), false, "never started");
		assert.match(log(), /is not root's alone/);
		assert.equal(log().trimEnd().split("\n").at(-1), scripts.BAKED_REFUSED);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("baked-start, run by sh: the session buses are closed before init; one that will not close starts nothing", async () => {
	const { root, sha256, started, run, log } = shellRoot("computer-baked-bus-");
	const bus = join(root, "dbus-Y8OW6E3FDx");
	const server = createServer();
	await new Promise((done) => server.listen(bus, done));
	try {
		chmodSync(bus, 0o777);
		run({ AGENTRUN_DAEMON_SHA256: sha256, AGENTRUN_INIT_ARGS: ARGS, STUCK: bus });
		await pause(200);
		assert.equal(existsSync(started), false, "never started");
		assert.match(log(), new RegExp(`^failed ${bus}$`, "m"));
		assert.match(log(), /init was not started: a session bus in \/tmp was not closed/);
		assert.equal(log().trimEnd().split("\n").at(-1), scripts.BAKED_REFUSED);
		run({ AGENTRUN_DAEMON_SHA256: sha256, AGENTRUN_INIT_ARGS: ARGS });
		await until("init", () => existsSync(started), 5_000);
		assert.match(log(), new RegExp(`^closed ${bus}$`, "m"));
		assert.equal(statSync(bus).mode & 0o007, 0, "others' access taken off");
	} finally {
		server.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("baked-start, run by sh: a synced folder is made the computer user's (0700) before init, from the env's path and the flags' user", async () => {
	const { root, sha256, started, run } = shellRoot("computer-baked-sync-");
	try {
		const folder = join(root, "workspace");
		run({ AGENTRUN_DAEMON_SHA256: sha256, AGENTRUN_INIT_ARGS: ARGS, AGENTRUN_WORKSPACE: folder });
		await until("init", () => existsSync(started), 5_000);
		assert.equal(statSync(folder).mode & 0o777, 0o700);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("bakedStartEnv: the sha256 and init's flags, and the synced folder where there is one; nothing else", () => {
	assert.deepEqual(scripts.bakedStartEnv({ sha256: SHA256, flags: ["--deadline", "d", "--user", "1:1"] }), { AGENTRUN_DAEMON_SHA256: SHA256, AGENTRUN_INIT_ARGS: "--deadline d --user 1:1" });
	assert.deepEqual(scripts.bakedStartEnv({ sha256: SHA256, flags: ["--own-network"], workspace: true }), { AGENTRUN_DAEMON_SHA256: SHA256, AGENTRUN_INIT_ARGS: "--own-network", AGENTRUN_WORKSPACE: "/workspace" });
});
