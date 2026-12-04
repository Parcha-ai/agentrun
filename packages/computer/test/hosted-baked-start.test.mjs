// A hosted create from a built bake (MachineBake.build, Daytona's way): the image is built by the vendor FROM the
// spec's image with the daemon and the baked-start entrypoint in it (no seed machine). The entrypoint only idles, so a
// machine of the image may wait in the vendor's warm pool, and a create of it carries no env (a pool serves none that
// does). The create then runs ONE command, ready, as for any baked image: the daemon held root's alone and its sha256
// compared, inside, with this create's (its argument), the session buses closed, then init; the checks from inside
// (hello, the four reads, the gate, the tripwire) are as ever. A host with a one-shot run (MachineHost.run, Daytona's
// process/execute) runs it there. Against the one fake host (test/fake-host.mjs), and baked-start under sh.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fakeHost } from "./fake-host.mjs";

const { HostedProvider } = await import("../dist/hosted/provider.js");
const scripts = await import("../dist/hosted/scripts.js");
const { staleBakes } = await import("../dist/hosted/bake.js");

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

test("a create from a built image carries no env and no command (a warm pool serves only such a create), then runs ONE command before the bridge, ready: the daemon held to this create's sha256, given as its argument, the buses closed, init started; no upload, no install", async () => {
	const { fake, provider } = setup({ sockets: ["/tmp/dbus-Y8OW6E3FDx"] });
	const image = made(await provider.bakeImage("img"));
	const marks = [];
	const ref = made(await create(provider, SPEC, (step) => marks.push(step)));
	const m = fake.machines.get(ref.id);
	assert.equal(m.request.image, image, "a new machine of the built image");
	assert.equal(m.labels["agentrun.computer.image"], "img", "its image label is still the spec's");
	assert.equal(m.request.env, undefined, "no env");
	assert.equal(m.request.boot, undefined, "no dial boot");
	assert.equal(m.request.command, undefined, "no command: the image's entrypoint idles");
	assert.deepEqual(runsOf(fake, ref.id), ["run ready", "run stdio"], "ready, then the bridge");
	assert.deepEqual(
		fake.verified.filter(({ machine }) => machine === ref.id).map(({ expected }) => expected),
		[SHA256],
		"held inside to this create's sha256, its argument",
	);
	assert.deepEqual(uploadsOf(fake, ref.id), [], "no upload");
	// No install ran in a built image: ready makes init's home and socket folder (live 12-04: without them init could
	// not enter /work, and no hello came).
	assert.deepEqual(m.made, ["/work", "/run/agentrun"], "init's home and socket folder made by ready");
	assert.equal(m.init?.user, "2510:2510", "init started by ready");
	assert.deepEqual(ref.notes, ["session buses in /tmp closed to the computer's user: /tmp/dbus-Y8OW6E3FDx"], "ready closed the session buses before init");
	for (const step of ["upload", "install", "init", "verify"]) assert.equal(marks.includes(step), false, `no ${step} mark: ${marks.join(", ")}`);
	assert.ok(marks.includes("ready") && marks.includes("hello") && marks.includes("inside"), marks.join(", "));
	await provider.release(ref, "delete");
});

test("a host with a one-shot run (MachineHost.run, Daytona's process/execute): ready is one call of it, never an exec; the bridge alone is exec'd, and a create that installs runs its boot there too", async () => {
	const { fake, provider } = setup({ oneShot: true });
	const first = made(await create(provider));
	const image = made(await provider.bakeImage("img"));
	fake.calls.length = 0;
	const ref = made(await create(provider));
	assert.equal(fake.machines.get(ref.id).request.image, image);
	const names = fake.calls.filter(([, machine]) => machine === ref.id).map(([name]) => name);
	assert.deepEqual(
		names.filter((name) => name.startsWith("once ") || name.startsWith("exec ")),
		["once ready", "exec stdio"],
		names.join(", "),
	);
	assert.deepEqual(
		fake.oneShots.filter(({ machine }) => machine === first.id).map(({ kind }) => kind),
		["boot"],
		"the install path's boot, a command with no input, is one call too",
	);
	// A command with input is exec'd, whatever the host: run takes none, and its input is never dropped.
	const { runToExit } = await import("../dist/hosted/process.js");
	const before = fake.oneShots.length;
	fake.calls.length = 0;
	await runToExit(fake.host, ref.id, ["sh", "-c", "cat >/dev/null"], { stdin: [Buffer.from("input\n")], ms: 2_000, what: "a command with input" });
	assert.equal(fake.oneShots.length, before, "no one-shot run of a command with input");
	assert.ok(
		fake.calls.some(([name, machine]) => machine === ref.id && name.startsWith("exec ")),
		fake.calls.map(([name]) => name).join(", "),
	);
	await provider.release(first, "delete");
	await provider.release(ref, "delete");
});

test("a synced folder's create from a built image: ready makes the folder the computer user's before init", async () => {
	const { fake, provider } = setup();
	made(await provider.bakeImage("img"));
	// A synced folder is made under a run's claim epoch: its labels name both.
	const ref = made(await create(provider, { ...SPEC, labels: { "agentrun.run": "r1", "agentrun.epoch": "3" }, mount: { kind: "sync" } }));
	const m = fake.machines.get(ref.id);
	assert.equal(m.request.env, undefined);
	assert.deepEqual(m.box.workspace, { path: "/workspace", type: "dir", owner: "2510:2510", mode: 0o700 });
	assert.deepEqual(runsOf(fake, ref.id), ["run ready", "run stdio"]);
	await provider.release(ref, "delete");
});

test("a built image whose daemon reads another sha256: ready starts nothing, and the create is refused in its words, its machine deleted and the image forgotten; the next create installs", async () => {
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
	assert.ok(Date.now() - began < 3_000, `refused by ready's answer, never by waiting out helloMs: ${Date.now() - began} ms`);
	assert.deepEqual(fake.forgotten, [image], "the image forgotten");
	const machine = [...fake.machines.values()].find((one) => one.request?.image === image);
	assert.deepEqual(runsOf(fake, machine.id), ["run ready"], "ready alone: no install, no bridge");
	assert.deepEqual(
		fake.verified.filter(({ machine: id }) => id === machine.id).map(({ expected }) => expected),
		[SHA256],
		"ready was given the sha256 it refused",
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

test("a built image whose ready read our daemon but closed no session bus: refused in its words, init never started, and the image is kept (its daemon was ours)", async () => {
	const { fake, provider } = setup({ sockets: ["/tmp/dbus-held"], socketsFail: "/tmp/dbus-held" });
	const image = made(await provider.bakeImage("img"));
	const refused = await create(provider);
	assert.equal(refused.ok, false);
	assert.equal(refused.error.code, "refused");
	assert.match(refused.error.message, /closing the session buses in \/tmp to the computer's user failed/);
	assert.match(refused.error.message, /failed \/tmp\/dbus-held/);
	const machine = [...fake.machines.values()].find((one) => one.request?.image === image);
	assert.equal(machine.init, undefined, "init never started");
	assert.deepEqual(fake.forgotten, [], "the image stands");
	assert.equal(fake.images.has(image), true);
});

// A host whose bridge carries ready (HostFacts.readyInBridge, Daytona): ready runs in the bridge's own command, ready
// && the daemon's stdio, so the start is one command, never a one-shot ready and then a bridge.
const inBridge = (hostOptions = {}, options = {}) => setup({ oneShot: true, facts: { readyInBridge: true }, ...hostOptions }, options);
const commandsOf = (fake, id) => fake.calls.filter(([name, machine]) => machine === id && (name.startsWith("once ") || name.startsWith("exec "))).map(([name]) => name);

test("a host whose bridge carries ready: the create's one command is the bridge, ready && the daemon's stdio; the daemon held to this create's sha256 (its argument), the folders made, the buses closed, init started; ready's words read from stderr", async () => {
	const { fake, provider } = inBridge({ sockets: ["/tmp/dbus-Y8OW6E3FDx"] });
	made(await provider.bakeImage("img"));
	fake.calls.length = 0;
	const marks = [];
	const ref = made(await create(provider, SPEC, (step) => marks.push(step)));
	const m = fake.machines.get(ref.id);
	assert.equal(m.request.env, undefined, "no env");
	assert.deepEqual(commandsOf(fake, ref.id), ["exec ready-stdio"], "one command: no one-shot ready, no second bridge");
	assert.deepEqual(
		fake.verified.filter(({ machine }) => machine === ref.id).map(({ expected }) => expected),
		[SHA256],
		"held inside to this create's sha256, its argument",
	);
	assert.deepEqual(m.made, ["/work", "/run/agentrun"]);
	assert.equal(m.init?.user, "2510:2510", "init started by ready");
	assert.deepEqual(ref.notes, ["session buses in /tmp closed to the computer's user: /tmp/dbus-Y8OW6E3FDx"], "ready's words, read from the bridge's stderr");
	assert.ok(marks.includes("hello") && marks.includes("inside"), marks.join(", "));
	await provider.release(ref, "delete");
});

test("ready-stdio's argv: the daemon and its socket folder, then ready's own arguments, the same as a one-shot ready's", () => {
	const commands = scripts.hostedCommands({ sha256: SHA256, sockets: ["/tmp/dbus-*"] });
	const fused = commands.readyStdio;
	assert.ok(Array.isArray(fused), "hostedCommands gives readyStdio");
	assert.equal(fused[0], "sh");
	assert.match(fused[2], /^# agentrun-computer: ready-stdio\n/);
	assert.deepEqual(fused.slice(4, 6), ["/opt/agentrun/computerd", "/run/agentrun"]);
	assert.deepEqual(fused.slice(6), commands.ready.slice(4), "ready's arguments, whole");
});

test("a host whose bridge carries ready, whose daemon reads another sha256: refused in ready's words (never a hello timeout), the image forgotten, no bridge tried again; the next create installs", async () => {
	const { fake, provider } = inBridge({}, { timeouts: { ...TIMEOUTS, helloMs: 8_000 } });
	const image = made(await provider.bakeImage("img"));
	fake.tamper(image);
	const began = Date.now();
	const refused = await create(provider);
	assert.equal(refused.ok, false);
	assert.equal(refused.error.code, "refused", refused.error.message);
	assert.match(refused.error.message, new RegExp(`the daemon in the baked image ${image} reads sha256 ${"1".repeat(64)}, not ${SHA256}, so it was not started; the image is forgotten, and the next create installs the daemon`));
	assert.ok(Date.now() - began < 3_000, `refused as the bridge ended, never by waiting out helloMs: ${Date.now() - began} ms`);
	assert.deepEqual(fake.forgotten, [image], "the image forgotten");
	const machine = [...fake.machines.values()].find((one) => one.request?.image === image);
	assert.deepEqual(runsOf(fake, machine.id), ["run ready-stdio"], "ready's bridge alone: no stdio tried again, no install");
	assert.equal(machine.init, undefined, "init never started");
	assert.equal(machine.deleted, true, "its machine deleted");
	const next = made(await create(provider));
	assert.equal(fake.machines.get(next.id).request.image, "img", "the next create installs");
	await provider.release(next, "delete");
});

test("a host whose bridge carries ready, whose ready read our daemon but closed no session bus: refused in its words, init never started, the image kept", async () => {
	const { fake, provider } = inBridge({ sockets: ["/tmp/dbus-held"], socketsFail: "/tmp/dbus-held" });
	const image = made(await provider.bakeImage("img"));
	const refused = await create(provider);
	assert.equal(refused.ok, false);
	assert.equal(refused.error.code, "refused");
	assert.match(refused.error.message, /closing the session buses in \/tmp to the computer's user failed/);
	assert.match(refused.error.message, /failed \/tmp\/dbus-held/);
	const machine = [...fake.machines.values()].find((one) => one.request?.image === image);
	assert.equal(machine.init, undefined, "init never started");
	assert.deepEqual(runsOf(fake, machine.id), ["run ready-stdio"]);
	assert.deepEqual(fake.forgotten, [], "the image stands");
});

test("a host whose bridge carries ready, whose ready passed but whose daemon did not listen yet: the bridge is tried again as stdio alone, so ready (and init's start) runs once", async () => {
	const { fake, provider } = inBridge({ notListening: 1 });
	made(await provider.bakeImage("img"));
	const ref = made(await create(provider));
	assert.deepEqual(runsOf(fake, ref.id), ["run ready-stdio", "run stdio"], "ready's bridge, then stdio alone");
	assert.equal(fake.verified.filter(({ machine }) => machine === ref.id).length, 1, "ready ran once");
	await provider.release(ref, "delete");
});

test("a host whose bridge carries ready, whose bridge never answers: a hello timeout, never refused, and the image kept", async () => {
	const { fake, provider } = inBridge({ hang: "ready-stdio" }, { timeouts: { ...TIMEOUTS, helloMs: 300 } });
	const image = made(await provider.bakeImage("img"));
	const failed = await create(provider);
	assert.equal(failed.ok, false);
	assert.equal(failed.error.code, "timeout", failed.error.message);
	assert.deepEqual(fake.forgotten, [], `the image stands: ${image}`);
});

test("a host whose bridge carries ready, whose log stream breaks before ready says a word: the create fails, never refused, and the image and its pool are kept (forget is never called); the next create starts from it", async () => {
	const { fake, provider } = inBridge({ readyBreaks: 1 });
	const image = made(await provider.bakeImage("img"));
	const failed = await create(provider);
	assert.equal(failed.ok, false);
	assert.notEqual(failed.error.code, "refused", failed.error.message);
	assert.match(failed.error.message, /before ready said a word/);
	assert.doesNotMatch(failed.error.message, /forgotten/);
	assert.deepEqual(fake.forgotten, [], "forget never called: the image and its pool stand");
	assert.equal(fake.images.has(image), true);
	const machine = [...fake.machines.values()].find((one) => one.request?.image === image);
	assert.equal(machine.deleted, true, "its machine deleted");
	const next = made(await create(provider));
	assert.equal(fake.machines.get(next.id).request.image, image, "the next create starts from the baked image");
	assert.deepEqual(runsOf(fake, next.id), ["run ready-stdio"]);
	await provider.release(next, "delete");
});

test("a refused build is refused by its own id, never its name: once forgotten, a new build under the same name is taken, and the next create starts from it", async () => {
	const { fake, provider } = inBridge();
	const image = made(await provider.bakeImage("img"));
	const first = fake.images.get(image).build;
	fake.tamper(image);
	assert.equal((await create(provider)).ok, false, "refused for the daemon it holds");
	assert.deepEqual(fake.forgotten, [image]);
	assert.equal(made(await provider.bakeImage("img")), image, "built again under the same name");
	assert.notEqual(fake.images.get(image).build, first, "a build of its own");
	const next = made(await create(provider));
	assert.equal(fake.machines.get(next.id).request.image, image, "the next create starts from the new build");
	assert.deepEqual(runsOf(fake, next.id), ["run ready-stdio"], "no install");
	await provider.release(next, "delete");
});

test("a refused build whose delete failed is never taken again: find and the build both answer it, by its id, so creates install the daemon", async () => {
	const { fake, provider } = inBridge({
		onStep: (step) => {
			if (step === "forget") throw new Error("500: the delete failed");
		},
	});
	const image = made(await provider.bakeImage("img"));
	const first = fake.images.get(image).build;
	fake.tamper(image);
	assert.equal((await create(provider)).ok, false, "refused for the daemon it holds");
	assert.equal(fake.images.get(image).build, first, "its delete failed: the vendor still holds it");
	const again = await provider.bakeImage("img");
	assert.equal(again.ok, false, "the same build, answered again, is never the image");
	assert.match(again.error.message, /refused here/);
	const next = made(await create(provider));
	assert.equal(fake.machines.get(next.id).request.image, "img", "the next create installs");
	await provider.release(next, "delete");
});

for (const [how, at] of [
	["one-shot ready", () => setup()],
	["ready in the bridge", () => inBridge()],
]) {
	test(`a baked image with no daemon at its path (${how}): held refuses it, the create is refused in its words, and the image is forgotten, so the next create does not start from the damaged one`, async () => {
		const { fake, provider } = at();
		const image = made(await provider.bakeImage("img"));
		const first = fake.images.get(image).build;
		fake.gut(image);
		const refused = await create(provider);
		assert.equal(refused.ok, false);
		assert.equal(refused.error.code, "refused");
		assert.match(refused.error.message, /is not root's alone: .* is missing/);
		assert.match(refused.error.message, /the image is forgotten/);
		assert.deepEqual(fake.forgotten, [image], "the damaged image forgotten");
		const next = made(await create(provider));
		const from = fake.machines.get(next.id).request.image;
		assert.ok(from !== image || fake.images.get(image).build !== first, `the next create never starts from the damaged build: ${from}`);
		await provider.release(next, "delete");
	});
}

test("a host whose names are unique and whose create answers the machine: nothing is listed or read before the create, and nothing read of the machine before its first command (ready)", async () => {
	const { fake, provider } = setup({ answersMachine: true, facts: { uniqueNames: true } });
	made(await provider.bakeImage("img"));
	fake.calls.length = 0;
	const marks = [];
	const ref = made(await create(provider, SPEC, (step) => marks.push(step)));
	const names = fake.calls.map(([name]) => name);
	const created = names.indexOf("create");
	assert.deepEqual(names.slice(0, created), [], `nothing before the create: ${names.slice(0, created).join(", ")}`);
	// The convergence's listing (and the reads of what it lists) runs beside the start, so it may come between ready and
	// the bridge; the start itself reads nothing of the machine before its first command.
	const ready = names.indexOf("exec ready");
	assert.ok(ready > created && names.indexOf("exec stdio") > ready, names.join(", "));
	assert.deepEqual(
		names.slice(created + 1, ready).filter((name) => name === "get"),
		[],
		`no read of the machine before its first command: ${names.join(", ")}`,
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
	assert.deepEqual(runsOf(fake, ref.id), ["run ready", "run stdio"], "from the built image");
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
	assert.deepEqual(runsOf(fake, second.id), ["run ready", "run stdio"]);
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

// --- baked-start, run by sh ---

test("baked-start, run by sh: it idles (sleep, exec'd), whatever its env, and starts and writes nothing: a pool's machine waits as it is, and ready does the start", () => {
	const root = mkdtempSync(join(tmpdir(), "computer-baked-idle-"));
	try {
		const bin = join(root, "bin");
		mkdirSync(bin);
		const said = join(root, "said");
		writeFileSync(join(bin, "sleep"), `#!/bin/sh\necho "sleep $*" >> ${said}\n`);
		chmodSync(join(bin, "sleep"), 0o755);
		const script = scripts.bakedStart();
		assert.doesNotMatch(script, /AGENTRUN_|computerd|\$/, "it reads no env and names no daemon");
		const env = { PATH: `${bin}:${process.env.PATH}`, AGENTRUN_DAEMON_SHA256: SHA256, AGENTRUN_INIT_ARGS: "--user 2510:2510" };
		const ran = spawnSync("sh", ["-c", script], { cwd: root, env, encoding: "utf8" });
		assert.equal(ran.status, 0, ran.stdout + ran.stderr);
		assert.equal(ran.stdout + ran.stderr, "");
		assert.equal(readFileSync(said, "utf8"), "sleep 2147483647\n", "one sleep: BusyBox's and coreutils' alike (no `infinity`)");
		assert.deepEqual(readdirSync(root).sort(), ["bin", "said"], "nothing written");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

