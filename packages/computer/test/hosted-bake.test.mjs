// A hosted create from a baked image (src/hosted/bake.ts): a host with a bake hook (MachineHost.bake) gets the daemon in
// an image of its own once per image and daemon in this process, from a seed machine made for it alone (the daemon
// installed and read back, init never started, nothing of any computer's), which is deleted by its id once the image is
// made. A create then starts each computer as a new machine from that image: no upload and no install, the daemon there
// read back and held to this create's sha256 in the one command that starts init (child) or in the one that lets the
// entrypoint start it (pid1). A daemon that reads another sha256 refuses the create, its computer deleted and the image
// forgotten. Against the one fake host (test/fake-host.mjs): no vendor.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fakeHost, gpuDescriptor, READY_LOG } from "./fake-host.mjs";
import { scriptOfWords } from "./fake-shell.mjs";

const { HostedProvider } = await import("../dist/hosted/provider.js");
const { bakedEntrypoint, hostedCommands, shellLine } = await import("../dist/hosted/scripts.js");

const SPEC = { image: "img", lifetimeMs: 600_000, network: "none" };
const TIMEOUTS = { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 1_000, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5, listedMs: 500, listedStableMs: 0, mountMs: 2_000 };
const dir = mkdtempSync(join(tmpdir(), "computer-bake-"));
const DAEMON_PATH = join(dir, "computerd");
const DAEMON_BYTES = Buffer.from("a stand-in for computerd, linux/amd64, baked\n");
writeFileSync(DAEMON_PATH, DAEMON_BYTES);
const SHA256 = createHash("sha256").update(DAEMON_BYTES).digest("hex");
test.after(() => rmSync(dir, { recursive: true, force: true }));

let requests = 0;
const create = (provider, spec = SPEC, mark) => provider.create(spec, { requestId: `bake-${++requests}`, ...(mark ? { mark } : {}) });
const made = (result) => {
	assert.equal(result.ok, true, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
	return result.value;
};
const setup = (hostOptions = {}, options = {}) => {
	const fake = fakeHost({ bake: "ok", ...hostOptions });
	const notes = [];
	const provider = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS, onNote: (note) => notes.push(note), ...options });
	return { fake, provider, notes };
};
const runsOf = (fake, id) => fake.events.filter(({ machine, what }) => machine === id && what.startsWith("run ")).map(({ what }) => what);
const uploadsOf = (fake, id) => fake.uploads.filter(({ machine }) => machine === id);
/** Until the bakes in flight settle: a create kicks its bake and never waits for it. */
const settled = () => new Promise((done) => setTimeout(done, 30));

test("the first create installs the daemon as ever and bakes the image once beside it; the next starts a new machine from the baked image with no upload and no install, in one command", async () => {
	const { fake, provider } = setup({ sockets: ["/tmp/dbus-Y8OW6E3FDx"] });
	const first = made(await create(provider));
	const one = fake.machines.get(first.id);
	assert.equal(one.request.image, "img", "the first create starts from the spec's image");
	assert.equal(uploadsOf(fake, first.id).length, 1, "and puts the daemon in");
	const baked = made(await provider.bakeImage("img"));
	assert.equal(fake.bakes.length, 1, "one bake");
	assert.equal(fake.images.has(baked), true);
	const marks = [];
	const second = made(await create(provider, SPEC, (step) => marks.push(step)));
	const two = fake.machines.get(second.id);
	assert.notEqual(second.id, first.id);
	assert.equal(two.request.image, baked, "a new machine, from the baked image");
	assert.equal(two.labels["agentrun.computer.image"], "img", "its image label is still the spec's");
	assert.deepEqual(uploadsOf(fake, second.id), [], "no upload");
	assert.deepEqual(runsOf(fake, second.id).filter((what) => what !== "run stdio"), ["run ready"], "one command before the daemon's bridge: ready");
	assert.equal(two.init?.user, "2510:2510", "init started");
	assert.deepEqual(fake.verified.at(-1), { machine: second.id, expected: SHA256, nonce: "" }, "the daemon held to this create's sha256");
	assert.ok(second.notes?.some((note) => note === "session buses in /tmp closed to the computer's user: /tmp/dbus-Y8OW6E3FDx"), JSON.stringify(second.notes));
	for (const step of ["upload", "install", "init"]) assert.equal(marks.includes(step), false, `no ${step} mark: ${marks.join(", ")}`);
	assert.ok(marks.includes("ready"), marks.join(", "));
	assert.equal(fake.bakes.length, 1, "still one bake");
	await provider.release(first, "delete");
	await provider.release(second, "delete");
});

test("the seed: made for the bake alone, from the spec's image, with no network, no computer's labels and at most 300 s to live; the daemon installed and read back, init never started; deleted by its id once the image is made", async () => {
	const { fake, provider } = setup({ facts: { rootOnly: ["/usr/local", "/usr/bin/envd"] } });
	made(await provider.bakeImage("img"));
	const seeds = fake.seeds();
	assert.equal(seeds.length, 1, "one seed");
	const [seed] = seeds;
	assert.equal(seed.request.image, "img");
	assert.equal(seed.request.egress, false, "no network");
	assert.ok(seed.request.lifetimeMs <= 300_000, `lifetime ${seed.request.lifetimeMs}`);
	assert.equal(seed.request.boot, undefined);
	assert.deepEqual(Object.keys(seed.request.labels).filter((key) => key.startsWith("agentrun.computer")), [], "no computer's labels");
	assert.match(seed.request.labels["agentrun.seed"], /^agentrun-seed-[0-9a-f]{12}-[0-9a-f]{8}$/, "its own label, the image's name");
	assert.equal(fake.bakes[0].name, seed.request.labels["agentrun.seed"]);
	assert.deepEqual(runsOf(fake, seed.id), ["run root-only", "run install"], "root-only, then the install; nothing started");
	assert.deepEqual(seed.rootOnly, ["/usr/local", "/usr/bin/envd"]);
	assert.equal(fake.bakes[0].init, false, "init never ran in it");
	assert.equal(fake.bakes[0].daemon.sha256, SHA256, "the install held to the daemon's sha256");
	assert.equal(fake.bakes[0].daemon.marker, undefined, "no create's marker");
	assert.equal(seed.deleted, true, "deleted once the image is made");
	assert.deepEqual(fake.events.filter(({ what }) => what === "delete").map(({ machine }) => machine), [seed.id], "by its id");
});

test("bakes of one image and daemon are one, whichever provider of the process asks, at once or after; another image is its own", async () => {
	const fake = fakeHost({ bake: "hold" });
	const a = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	const b = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	const both = Promise.all([a.bakeImage("img"), b.bakeImage("img"), a.bakeImage("img")]);
	await settled();
	await fake.releaseBake();
	const [one, two, three] = (await both).map(made);
	assert.equal(one, two);
	assert.equal(one, three);
	assert.equal(fake.seeds().length, 1, "one seed");
	const c = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	assert.equal(made(await c.bakeImage("img")), one, "a provider made later finds it");
	const other = c.bakeImage("img-2");
	await settled();
	await fake.releaseBake();
	assert.notEqual(made(await other), one);
	assert.equal(fake.seeds().length, 2, "another image, another seed");
});

test("two hosts of other scopes (accounts) never share a baked image", async () => {
	const a = setup({ bakeScope: "account-a" });
	const b = setup({ bakeScope: "account-b" });
	made(await a.provider.bakeImage("img"));
	made(await b.provider.bakeImage("img"));
	assert.equal(a.fake.bakes.length, 1);
	assert.equal(b.fake.bakes.length, 1, "account b bakes its own");
});

test("each create from a baked image is a new machine: none is given twice, the seed never is", async () => {
	const { fake, provider } = setup();
	const baked = made(await provider.bakeImage("img"));
	const refs = [];
	for (let i = 0; i < 3; i++) refs.push(made(await create(provider)));
	const ids = refs.map(({ id }) => id);
	assert.equal(new Set(ids).size, 3, "three machines");
	for (const id of ids) assert.equal(fake.machines.get(id).request.image, baked);
	const [seed] = fake.seeds();
	assert.equal(ids.includes(seed.id), false);
	assert.equal(fake.creates(), 4, "the seed and three computers");
	for (const ref of refs) await provider.release(ref, "delete");
});

test("a pid1 host's baked create: the entrypoint, then one verify command that reads the daemon back and writes its marker; no upload, no install", async () => {
	const { fake, provider } = setup({ facts: { daemon: "pid1" } });
	made(await provider.bakeImage("img"));
	const [seed] = fake.seeds();
	assert.equal(String(seed.request.command?.[2] ?? "").startsWith("# agentrun-computer: entrypoint"), false, "the seed's command never starts init");
	assert.ok(Array.isArray(seed.request.command), "a pid1 host's machine has a command");
	const ref = made(await create(provider));
	const m = fake.machines.get(ref.id);
	assert.match(m.request.command[2], /^# agentrun-computer: entrypoint\n/, "the computer's is the entrypoint");
	assert.deepEqual(uploadsOf(fake, ref.id), []);
	assert.deepEqual(runsOf(fake, ref.id).filter((what) => what !== "run stdio"), ["run verify"]);
	const verified = fake.verified.at(-1);
	assert.equal(verified.expected, SHA256);
	assert.equal(verified.nonce, m.pid1.nonce, "its marker is this create's nonce");
	assert.ok(m.init, "the entrypoint started init");
	await provider.release(ref, "delete");
});

test("a host whose baked images start ready themselves (bake.boots, Daytona's): the create's request carries ready, and no command runs before the daemon's bridge; the daemon was held to this create's sha256 as the machine started, then init", async () => {
	const { fake, provider } = setup({ boots: true, sockets: ["/tmp/dbus-Y8OW6E3FDx"] });
	const first = made(await create(provider));
	assert.equal(fake.machines.get(first.id).request.ready, undefined, "a create of the spec's image carries none");
	const baked = made(await provider.bakeImage("img"));
	const marks = [];
	const ref = made(await create(provider, SPEC, (step) => marks.push(step)));
	const m = fake.machines.get(ref.id);
	assert.equal(m.request.image, baked);
	const ready = scriptOfWords(m.request.ready ?? []);
	assert.equal(ready?.kind, "ready", "ready's argv, as the exec path runs it");
	assert.deepEqual(m.request.ready.slice(4, 9), ["0", "/opt/agentrun/computerd", SHA256, "", ""], "no root-only path; the daemon, this create's sha256, no marker, no folder");
	assert.ok(fake.events.some(({ machine, what }) => machine === ref.id && what === "start ready"), "the machine ran it as it started");
	assert.deepEqual(uploadsOf(fake, ref.id), [], "no upload");
	assert.deepEqual(runsOf(fake, ref.id).filter((what) => what !== "run stdio"), [], "no command before the daemon's bridge");
	assert.deepEqual(fake.verified.at(-1), { machine: ref.id, expected: SHA256, nonce: "" });
	assert.equal(m.init?.user, "2510:2510", "init started");
	for (const step of ["upload", "install", "init", "ready", "verify"]) assert.equal(marks.includes(step), false, `no ${step} mark: ${marks.join(", ")}`);
	assert.ok(marks.includes("hello"), marks.join(", "));
	await provider.release(first, "delete");
	await provider.release(ref, "delete");
});

test("a booting baked image whose daemon reads another sha256: init never starts, ready's log is read once the daemon does not answer, and the create is refused in words naming both; its computer deleted, the image forgotten", async () => {
	const { fake, provider } = setup({ boots: true });
	const baked = made(await provider.bakeImage("img"));
	fake.tamper(baked);
	const refused = await create(provider);
	assert.equal(refused.ok, false);
	assert.equal(refused.error.code, "refused");
	assert.match(refused.error.message, new RegExp(`baked image ${baked}`));
	assert.match(refused.error.message, new RegExp(`reads sha256 ${"1".repeat(64)}, not ${SHA256}`));
	const [m] = [...fake.machines.values()].filter((one) => one.request?.image === baked);
	assert.equal(m.init, undefined, "init never started");
	assert.deepEqual(runsOf(fake, m.id).filter((what) => what !== "run stdio"), ["run log", "run log"], "init's log, then ready's");
	assert.equal(m.deleted, true);
	assert.deepEqual(fake.forgotten, [baked]);
	const again = made(await create(provider));
	assert.equal(fake.machines.get(again.id).request.image, "img", "the next installs as ever");
	assert.equal(fake.machines.get(again.id).request.ready, undefined);
	await provider.release(again, "delete");
});

test("a booting baked image that never ran ready (its log empty): the create is refused as reading back no sha256 and the image is forgotten; one whose bus would not close is refused in start's words, and the image kept", async () => {
	const silent = setup({ boots: true });
	const baked = made(await silent.provider.bakeImage("img"));
	const realCreate = silent.fake.host.create.bind(silent.fake.host);
	silent.fake.host.create = (req, ctx) => realCreate({ ...req, ready: undefined }, ctx);
	const refused = await create(silent.provider);
	assert.equal(refused.error?.code, "refused");
	assert.match(refused.error.message, new RegExp(`the daemon in the baked image ${baked} reads back no sha256`));
	assert.deepEqual(silent.fake.forgotten, [baked]);
	const shut = setup({ boots: true, sockets: ["/tmp/dbus-AAAA"], socketsFail: "/tmp/dbus-AAAA" });
	made(await shut.provider.bakeImage("img"));
	const closed = await create(shut.provider);
	assert.equal(closed.error?.code, "refused");
	assert.match(closed.error.message, /closing the session buses in \/tmp to the computer's user failed/);
	assert.match(closed.error.message, /failed \/tmp\/dbus-AAAA/);
	assert.deepEqual(shut.fake.forgotten, [], "the image read back right: kept");
});

test("ready's log is root's alone and read by the log script at READY_LOG; a booting bake's ready is the exec path's ready, word for word", () => {
	const commands = hostedCommands({ deadline: "2026-12-03T10:00:00.000Z", user: "2510:2510", sha256: SHA256 });
	assert.deepEqual(scriptOfWords(commands.readyLog ?? []), { kind: "log", args: [READY_LOG] });
	assert.equal(commands.ready[2], hostedCommands().ready[2]);
});

test("a GPU computer never starts from a baked image and never bakes one: the seed has no GPU, so its image is not a GPU computer's", async () => {
	const { fake, provider } = setup({ descriptor: gpuDescriptor({ types: ["H100"], max: 1 }) });
	made(await provider.bakeImage("img"));
	const spec = { ...SPEC, gpu: { type: "H100", count: 1 } };
	const ref = made(await create(provider, spec));
	await settled();
	assert.equal(fake.machines.get(ref.id).request.image, "img", "the spec's image");
	assert.equal(uploadsOf(fake, ref.id).length, 1, "the daemon installed");
	assert.equal(fake.bakes.length, 1, "no bake for it");
	await provider.release(ref, "delete");
});

test("a baked image whose daemon reads another sha256: the create is refused in words naming both, its computer deleted, the image forgotten; the next create installs the daemon and bakes again", async () => {
	const { fake, provider } = setup();
	const baked = made(await provider.bakeImage("img"));
	fake.tamper(baked);
	const refused = await create(provider);
	assert.equal(refused.ok, false);
	assert.equal(refused.error.code, "refused");
	assert.match(refused.error.message, new RegExp(`baked image ${baked}`));
	assert.match(refused.error.message, new RegExp(`reads sha256 ${"1".repeat(64)}`));
	assert.match(refused.error.message, new RegExp(SHA256));
	const [m] = [...fake.machines.values()].filter((one) => one.request?.image === baked);
	assert.equal(m.deleted, true, "deleted");
	assert.equal(m.init, undefined, "init never started");
	assert.deepEqual(fake.forgotten, [baked], "the image forgotten");
	const again = made(await create(provider));
	assert.equal(fake.machines.get(again.id).request.image, "img", "the next installs as ever");
	assert.equal(uploadsOf(fake, again.id).length, 1);
	await settled();
	assert.equal(fake.bakes.length, 2, "and bakes again");
	await provider.release(again, "delete");
});

test("a bake that fails: creates install the daemon as ever, onNote says why once, the seed is deleted; no bake again until the retry's wait", async () => {
	const { fake, provider, notes } = setup({ bake: "fail" });
	const first = made(await create(provider));
	await settled();
	assert.equal(fake.bakes.length, 1, "it was tried");
	const refused = await provider.bakeImage("img");
	assert.equal(refused.ok, false);
	assert.match(refused.error.message, /500: the snapshot could not be made/);
	const baking = notes.filter(({ note }) => note.startsWith("baking"));
	assert.equal(baking.length, 1, JSON.stringify(notes));
	assert.match(baking[0].note, /^baking the daemon \(sha256 [0-9a-f]{12}\) into img failed, so computers install it as before: /);
	assert.equal(fake.seeds()[0].deleted, true, "the seed deleted");
	const second = made(await create(provider));
	assert.equal(uploadsOf(fake, second.id).length, 1);
	await settled();
	assert.equal(fake.bakes.length, 1, "not again within the retry's wait");
	await provider.release(first, "delete");
	await provider.release(second, "delete");
});

test("an image the vendor drops within the hour is baked again, and no create starts from it", async () => {
	const { fake, provider } = setup({ expiresIn: 30 * 60_000 });
	const first = made(await provider.bakeImage("img"));
	const ref = made(await create(provider));
	assert.equal(fake.machines.get(ref.id).request.image, "img");
	await settled();
	assert.equal(fake.bakes.length, 2, "baked again");
	assert.notEqual(made(await provider.bakeImage("img")), undefined);
	assert.ok(first);
	await provider.release(ref, "delete");
});

test("a synced folder's /workspace is made the computer user's, 0700, on the baked path too, before init", async () => {
	const { fake, provider } = setup({ box: { reached: [] } });
	made(await provider.bakeImage("agentrun-debian"));
	const spec = { image: "agentrun-debian", lifetimeMs: 600_000, network: "none", labels: { "agentrun.run": "r1", "agentrun.epoch": "3" }, mount: { kind: "sync" } };
	const ref = made(await create(provider, spec));
	const m = fake.machines.get(ref.id);
	assert.notEqual(m.request.image, "agentrun-debian", "from the baked image");
	assert.deepEqual(m.box.workspace, { path: "/workspace", type: "dir", owner: "2510:2510", mode: 0o700 });
	await provider.release(ref, "delete");
});

test("an Archil computer, a provider with bake false and a host with no bake hook never start from a baked image, and never bake", async () => {
	const archil = setup({ box: { reached: [] } });
	const mount = { kind: "archil", disk: "dsk-00000000000baf76", region: "aws-us-east-1", folder: "agents/a1/runs/r1/work", token: "tok-hosted-archil-0123456789abcdef" };
	const ref = made(await create(archil.provider, { image: "agentrun-archil", lifetimeMs: 600_000, network: "none", labels: { "agentrun.run": "r1", "agentrun.epoch": "3" }, mount }));
	await settled();
	assert.equal(archil.fake.machines.get(ref.id).request.image, "agentrun-archil");
	assert.equal(archil.fake.bakes.length, 0, "an Archil create bakes nothing");
	const off = setup({}, { bake: false });
	made(await create(off.provider));
	await settled();
	assert.equal(off.fake.bakes.length, 0);
	const refused = await off.provider.bakeImage("img");
	assert.equal(refused.ok, false);
	assert.equal(refused.error.code, "unsupported");
	const none = fakeHost();
	const plain = new HostedProvider(none.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	assert.equal((await plain.bakeImage("img")).error.code, "unsupported");
});

test("bake's prefix names the image and its seed (a live kit's agentrun-probe-*)", async () => {
	const { fake, provider } = setup({}, { bake: { prefix: "agentrun-probe-r1" } });
	made(await provider.bakeImage("img"));
	assert.match(fake.bakes[0].name, /^agentrun-probe-r1-[0-9a-f]{12}-[0-9a-f]{8}$/);
	assert.equal(fake.seeds()[0].request.labels["agentrun.seed"], fake.bakes[0].name);
});

// --- the scripts themselves, run by sh: stand-ins only for what needs root ---

/** A root dir with a bin of stand-ins: id says root; ls says root's alone (0755, owner 0) but for $OPEN, which anyone can write; chown passes. */
const shellRoot = (name) => {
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
	const daemon = join(root, "computerd");
	writeFileSync(daemon, DAEMON_BYTES);
	const sh = (words, env = {}) => {
		const ran = spawnSync(words[0], words.slice(1), { env: { PATH: `${bin}:${process.env.PATH}`, ...env }, encoding: "utf8" });
		return { code: ran.status, out: ran.stdout + ran.stderr };
	};
	return { root, daemon, sh };
};

test("verify, run by sh: the daemon at its path read back and held to the sha256 given; the marker (the nonce) and a synced folder written only then; another sha256 or a path others can write is refused, nothing written", () => {
	const { root, daemon, sh } = shellRoot("computer-verify-");
	try {
		const verify = (sha256, nonce, folder) => {
			const words = [...hostedCommands({ sha256, nonce, ...(folder ? { workspace: true, user: "2510:2510" } : {}) }).verify];
			words[4] = daemon;
			if (folder) words[7] = folder;
			return words;
		};
		const wrong = sh(verify("0".repeat(64), "this-create"));
		assert.equal(wrong.code, 7, wrong.out);
		assert.match(wrong.out, new RegExp(`^sha256 ${SHA256}$`, "m"));
		assert.match(wrong.out, new RegExp(`the daemon at ${daemon} reads sha256 ${SHA256}, not ${"0".repeat(64)}, so it is not started`));
		assert.equal(existsSync(`${daemon}.installed`), false, "no marker: a pid1 entrypoint never starts it");
		const open = sh(verify(SHA256, "this-create"), { OPEN: root });
		assert.equal(open.code, 6, open.out);
		assert.match(open.out, /is not root's alone/);
		assert.equal(existsSync(`${daemon}.installed`), false);
		const folder = join(root, "workspace");
		const good = sh(verify(SHA256, "this-create", folder));
		assert.equal(good.code, 0, good.out);
		assert.match(good.out, new RegExp(`^sha256 ${SHA256}$`, "m"));
		assert.equal(readFileSync(`${daemon}.installed`, "utf8"), "this-create\n", "the marker, this create's nonce");
		assert.equal(statSync(folder).mode & 0o777, 0o700, "the synced folder, 0700");
		assert.equal(sh(verify("", "")).code, 7, "no sha256 given is never a pass");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("ready, run by sh: one command reads the daemon back, closes the session buses, then starts init; a daemon that reads another sha256 starts nothing", async () => {
	const { root, daemon, sh } = shellRoot("computer-ready-");
	try {
		const started = join(root, "started");
		const ready = (sha256) => {
			const words = [...hostedCommands({ sha256, sockets: [`${root}/dbus-*`] }).ready];
			const at = 5 + Number(words[4]);
			words[at] = daemon;
			const sockets = at + 5;
			assert.equal(words[sockets], "1");
			assert.equal(words[sockets + 1], `${root}/dbus-*`);
			// start's log, then init: here a stand-in that leaves a file.
			return [...words.slice(0, sockets + 2), join(root, "init.log"), "touch", started];
		};
		const wrong = sh(ready("0".repeat(64)));
		assert.equal(wrong.code, 7, wrong.out);
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.equal(existsSync(started), false, "init never started");
		const good = sh(ready(SHA256));
		assert.equal(good.code, 0, good.out);
		assert.match(good.out, new RegExp(`^sha256 ${SHA256}$`, "m"));
		const until = Date.now() + 5_000;
		while (!existsSync(started) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(existsSync(started), true, "init started, once the daemon read back");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a booting bake's entrypoint, run by sh: with no AGENTRUN_READY it does nothing; with one, it runs that argv as root, its words in ready's log, 0600; a daemon that reads another sha256 starts nothing", async () => {
	const { root, daemon, sh } = shellRoot("computer-entry-");
	try {
		assert.deepEqual(bakedEntrypoint.slice(0, 2), ["sh", "-c"]);
		assert.match(bakedEntrypoint[2], /^# agentrun-computer: baked entry\n/);
		assert.deepEqual(bakedEntrypoint.slice(3), ["sh", READY_LOG], "its one argument, ready's log");
		const log = join(root, "ready.log");
		const started = join(root, "started");
		const entry = [...bakedEntrypoint.slice(0, 4), log];
		const readyOf = (sha256) => {
			const words = [...hostedCommands({ sha256, sockets: [`${root}/dbus-*`] }).ready];
			words[5] = daemon;
			assert.deepEqual(words.slice(10, 12), ["1", `${root}/dbus-*`], "one session bus pattern");
			return [...words.slice(0, 12), join(root, "init.log"), "touch", started];
		};
		const none = sh(entry);
		assert.equal(none.code, 0, none.out);
		assert.equal(existsSync(log), false, "no ready, no log");
		const wrong = sh(entry, { AGENTRUN_READY: shellLine(readyOf("0".repeat(64))) });
		assert.equal(wrong.code, 7, "ready's exit");
		assert.match(readFileSync(log, "utf8"), new RegExp(`reads sha256 ${SHA256}, not ${"0".repeat(64)}, so it is not started`));
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.equal(existsSync(started), false, "init never started");
		// A new log under umask 022, which would leave it readable by all: the entrypoint's own umask makes it 0600.
		rmSync(log);
		const good = sh(["sh", "-c", 'umask 022; exec "$@"', "sh", ...entry], { AGENTRUN_READY: shellLine(readyOf(SHA256)) });
		assert.equal(good.code, 0, good.out);
		assert.match(readFileSync(log, "utf8"), new RegExp(`^sha256 ${SHA256}$`, "m"));
		assert.equal(statSync(log).mode & 0o777, 0o600, "root's alone");
		const until = Date.now() + 5_000;
		while (!existsSync(started) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(existsSync(started), true, "init started");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
