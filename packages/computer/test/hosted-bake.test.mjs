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
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fakeHost, gpuDescriptor, NETWORK_DESCRIPTOR } from "./fake-host.mjs";

const { HostedProvider } = await import("../dist/hosted/provider.js");
const { hostedCommands } = await import("../dist/hosted/scripts.js");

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

/** Until the fake holds `n` snapshots in all: a fixed pause raced a loaded box, whose seed reached its snapshot after the
 *  pause, so the release let nothing go and the snapshot waited out the test. */
async function held(fake, n) {
	const end = Date.now() + 20_000;
	while (fake.bakes.length < n) {
		if (Date.now() > end) throw new Error(`no snapshot ${n} held within 20 s; held ${fake.bakes.length}`);
		await new Promise((done) => setTimeout(done, 5));
	}
}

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
	assert.match(seed.request.labels["agentrun.seed"], new RegExp(`^agentrun-seed-[0-9a-f]{8}-${SHA256.slice(0, 12)}$`), "its own label, the image's name");
	assert.equal(fake.bakes[0].name, seed.request.labels["agentrun.seed"]);
	assert.deepEqual(runsOf(fake, seed.id), ["run root-only", "run install"], "root-only, then the install; nothing started");
	assert.deepEqual(seed.rootOnly, ["/usr/local", "/usr/bin/envd"]);
	assert.equal(fake.bakes[0].init, false, "init never ran in it");
	assert.equal(fake.bakes[0].daemon.sha256, SHA256, "the install held to the daemon's sha256");
	assert.equal(fake.bakes[0].daemon.marker, undefined, "no create's marker");
	assert.equal(seed.deleted, true, "deleted once the image is made");
	assert.deepEqual(fake.events.filter(({ what }) => what === "delete").map(({ machine }) => machine), [seed.id], "by its id");
});

test("nothing of ours runs in the seed at its snapshot, on a child or a pid1 host: the order is upload, install (which reads the daemon back), snapshot, delete; at the snapshot no init, no start, verify or ready, no daemon's stdio and no process left open", async () => {
	for (const facts of [{}, { daemon: "pid1" }, { rootOnly: ["/usr/local"] }]) {
		const { fake, provider } = setup({ facts });
		made(await provider.bakeImage("img"));
		const [seed] = fake.seeds();
		const on = JSON.stringify(facts);
		const calls = fake.calls.filter(([, id]) => id === seed.id).map(([name]) => name).filter((name) => name !== "get");
		const installs = facts.rootOnly ? ["exec root-only", "upload", "exec install"] : ["upload", "exec install"];
		assert.deepEqual(calls, [...installs, "snapshot", "delete"], `${on}: the seed's calls in order`);
		const [baked] = fake.bakes;
		assert.deepEqual(baked.ran, facts.rootOnly ? ["run root-only", "run install"] : ["run install"], `${on}: every command run in the seed before its snapshot`);
		assert.equal(baked.init, false, `${on}: init never started`);
		assert.equal(baked.open, 0, `${on}: no process of ours open at the snapshot`);
		assert.equal(baked.daemon.sha256, SHA256, `${on}: the install read the daemon back before the snapshot`);
		assert.equal(baked.daemon.marker, undefined, `${on}: no verify's marker`);
		for (const kind of ["start", "boot", "ready", "verify", "stdio"]) assert.equal(runsOf(fake, seed.id).includes(`run ${kind}`), false, `${on}: no ${kind} in the seed`);
		assert.equal(String(seed.request.command?.[2] ?? "").includes("agentrun-computer: entrypoint"), false, `${on}: the seed's command is no entrypoint`);
	}
});

test("bakes of one image and daemon are one, whichever provider of the process asks, at once or after; another image is its own", async () => {
	const fake = fakeHost({ bake: "hold" });
	const a = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	const b = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	const both = Promise.all([a.bakeImage("img"), b.bakeImage("img"), a.bakeImage("img")]);
	await held(fake, 1);
	await settled();
	await fake.releaseBake();
	const [one, two, three] = (await both).map(made);
	assert.equal(one, two);
	assert.equal(one, three);
	assert.equal(fake.seeds().length, 1, "one seed");
	const c = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	assert.equal(made(await c.bakeImage("img")), one, "a provider made later finds it");
	const other = c.bakeImage("img-2");
	await held(fake, 2);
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

test("another scope never finds or starts from this scope's image, even when its vendor's listing holds it: its find asks its own name, it bakes its own, and its creates start from its own", async () => {
	const a = setup({ bakeScope: "isolation-a", find: true });
	const imageA = made(await a.provider.bakeImage("img"));
	const [nameA] = a.fake.bakes.map(({ name }) => name);
	// B's vendor answers A's image to a find of A's name: B never asks that name.
	const b = setup({ bakeScope: "isolation-b", find: true, images: [...a.fake.images.entries()] });
	const imageB = made(await b.provider.bakeImage("img"));
	assert.equal(b.fake.finds.length, 1);
	assert.notEqual(b.fake.finds[0], nameA, "b's find asks b's own name, never a's");
	assert.notEqual(imageB, imageA, "b bakes its own");
	assert.deepEqual(b.fake.bakes.map(({ name }) => name), b.fake.finds, "under its own name");
	for (let i = 0; i < 2; i++) {
		const ref = made(await create(b.provider));
		assert.notEqual(b.fake.machines.get(ref.id).request.image, imageA, "no create of b's starts from a's image");
		await b.provider.release(ref, "delete");
	}
	assert.equal(b.fake.machines.get([...b.fake.machines.keys()].at(-1)).request.image, imageB, "b's starts from b's");
	assert.equal(a.fake.seeds().length, 1, "a's bake untouched");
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

/** An onNote that throws once it has kept the note: a caller's callback that breaks. */
const throwing = (notes) => (note) => {
	notes.push(note);
	throw new Error("the note callback broke");
};

test("an onNote that throws while the bake a create kicked fails: no unhandled rejection, a later create installs as ever, and the retry's wait still holds", async () => {
	const unhandled = [];
	const count = (reason) => unhandled.push(String(reason));
	process.on("unhandledRejection", count);
	try {
		const notes = [];
		const fake = fakeHost({ bake: "fail", descriptor: NETWORK_DESCRIPTOR });
		const provider = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS, onNote: throwing(notes) });
		// Network open: no tripwire, so the bake's failure is the one note said.
		const first = made(await create(provider, { ...SPEC, network: "open" }));
		assert.equal(first.tripwire, undefined);
		await settled();
		await new Promise((done) => setImmediate(done));
		assert.deepEqual(unhandled, [], "the background bake's failure reached no unhandled rejection");
		assert.equal(fake.bakes.length, 1, "it was tried");
		assert.equal(notes.filter(({ note }) => note.startsWith("baking")).length, 1, JSON.stringify(notes));
		const refused = await provider.bakeImage("img");
		assert.equal(refused.ok, false);
		assert.match(refused.error.message, /500: the snapshot could not be made/);
		const second = made(await create(provider, { ...SPEC, network: "open" }));
		assert.equal(uploadsOf(fake, second.id).length, 1, "a later create installs the daemon as ever");
		await settled();
		assert.equal(fake.bakes.length, 1, "not again within the retry's wait");
		await provider.release(first, "delete");
		await provider.release(second, "delete");
		await new Promise((done) => setImmediate(done));
		assert.deepEqual(unhandled, []);
	} finally {
		process.off("unhandledRejection", count);
	}
});

test("an onNote that throws leaves network none's tripwire as its probe read it: it passes, and its note was said", async () => {
	const notes = [];
	const { fake } = setup();
	const provider = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS, onNote: throwing(notes) });
	const ref = made(await create(provider));
	assert.notEqual(ref.tripwire, undefined, "network none has a tripwire");
	const read = await ref.tripwire.catch((error) => ({ ok: false, error: { message: `it threw: ${error.message}` } }));
	assert.equal(read.ok, true, read.ok ? "" : read.error.message);
	assert.ok(notes.length > 0, "its probe's note was said");
	await settled();
	await provider.release(ref, "delete");
});

test("a throw in the bake a create kicked, past any note (a host's image whose expiresAt is no Date): no unhandled rejection, and the creates after install the daemon as ever", async () => {
	const unhandled = [];
	const count = (reason) => unhandled.push(String(reason));
	process.on("unhandledRejection", count);
	try {
		const { fake, provider } = setup({ descriptor: NETWORK_DESCRIPTOR });
		const snapshot = fake.host.bake.snapshot;
		fake.host.bake.snapshot = async (...args) => ({ ...(await snapshot(...args)), expiresAt: "2026-12-04T00:00:00Z" });
		const first = made(await create(provider, { ...SPEC, network: "open" }));
		await settled();
		await new Promise((done) => setImmediate(done));
		assert.equal(fake.bakes.length, 1, "it was tried");
		assert.deepEqual(unhandled, [], "the bake's throw reached no unhandled rejection");
		const second = made(await create(provider, { ...SPEC, network: "open" }));
		assert.equal(fake.machines.get(second.id).request.image, "img", "the next create installs as ever");
		assert.equal(uploadsOf(fake, second.id).length, 1);
		await settled();
		await new Promise((done) => setImmediate(done));
		assert.deepEqual(unhandled, []);
		await provider.release(first, "delete");
		await provider.release(second, "delete");
	} finally {
		process.off("unhandledRejection", count);
	}
});

test("an onNote that throws never changes a bake's answer: a failed bake answers its own failure, and a bake whose sweep could not list answers its image, which creates start from", async () => {
	const failNotes = [];
	const failing = fakeHost({ bake: "fail" });
	const a = new HostedProvider(failing.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS, onNote: throwing(failNotes) });
	const refused = await a.bakeImage("img");
	assert.equal(refused.ok, false);
	assert.match(refused.error.message, /500: the snapshot could not be made/);
	assert.equal(failNotes.filter(({ note }) => note.startsWith("baking")).length, 1, JSON.stringify(failNotes));
	const sweepNotes = [];
	const sweeping = fakeHost({ bake: "ok", listImages: "fail" });
	const b = new HostedProvider(sweeping.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS, onNote: throwing(sweepNotes) });
	const image = made(await b.bakeImage("img"));
	assert.ok(sweepNotes.some(({ note }) => note.includes("were not swept") && note.includes("503: the listing is down")), JSON.stringify(sweepNotes));
	assert.equal(sweepNotes.some(({ note }) => note.startsWith("baking")), false, "no failure said: the bake stands");
	const ref = made(await create(b));
	assert.equal(sweeping.machines.get(ref.id).request.image, image, "creates start from it");
	await b.release(ref, "delete");
});

test("a baked image refused for its sha256 whose delete failed is never taken again: the next bake's find skips it and bakes anew under the same name, over it where the vendor's id is the name's (E2B), and the create after starts from the new build", async () => {
	for (const idByName of [false, true]) {
		const on = idByName ? "ids by name" : "ids of their own";
		const failForget = (step) => {
			if (step === "forget") throw new Error("500: the delete failed");
		};
		const { fake, provider } = setup({ bakeScope: `refused-${idByName}`, find: true, idByName, onStep: failForget });
		const bad = made(await provider.bakeImage("img"));
		fake.tamper(bad);
		const refused = await create(provider);
		assert.equal(refused.ok, false, on);
		assert.equal(refused.error.code, "refused", on);
		assert.equal(fake.images.has(bad), true, `${on}: the delete failed, so the vendor still holds it`);
		const installs = made(await create(provider));
		assert.equal(fake.machines.get(installs.id).request.image, "img", `${on}: the next create installs the daemon as ever`);
		await settled();
		assert.equal(fake.finds.length, 2, `${on}: its bake asked for the name again: ${fake.finds.join(", ")}`);
		assert.equal(fake.bakes.length, 2, `${on}: found only the refused image, so it baked again`);
		assert.equal(fake.bakes[1].name, fake.bakes[0].name, `${on}: under the same name`);
		const next = made(await create(provider));
		const image = fake.machines.get(next.id).request.image;
		assert.notEqual(image, "img", `${on}: the create after starts from a baked image`);
		assert.equal(fake.images.get(image)?.from, fake.bakes[1].machine, `${on}: the new build's, never the refused one`);
		for (const ref of [installs, next]) await provider.release(ref, "delete");
	}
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

test("bake's prefix names the image and its seed (a live kit's agentrun-probe-*): <prefix>-<the account, host and image, 8 hex>-<the daemon's sha256, 12>, the same for one key in any process; another image or account is another name", async () => {
	const { fake, provider } = setup({ bakeScope: "names-a" }, { bake: { prefix: "agentrun-probe-r1" } });
	made(await provider.bakeImage("img"));
	assert.match(fake.bakes[0].name, new RegExp(`^agentrun-probe-r1-[0-9a-f]{8}-${SHA256.slice(0, 12)}$`));
	assert.equal(fake.seeds()[0].request.labels["agentrun.seed"], fake.bakes[0].name);
	made(await provider.bakeImage("img-2"));
	const other = setup({ bakeScope: "names-b" }, { bake: { prefix: "agentrun-probe-r1" } });
	made(await other.provider.bakeImage("img"));
	const [a, b, c] = [fake.bakes[0].name, fake.bakes[1].name, other.fake.bakes[0].name];
	assert.equal(new Set([a, b, c]).size, 3, `${a} ${b} ${c}`);
	const again = restarted({ scope: "names-a", prefix: "agentrun-probe-r1", images: [] });
	assert.deepEqual(again.finds, [a], "a new process asks for the same name");
});

/**
 * A process that starts again (a fresh module, so nothing of this one's bakes): a fake host of scope whose vendor holds
 * images ([image, { name, daemon }]), its provider's bakeImage("img") and one create; what it asked and made.
 */
function restarted({ scope, prefix, images }) {
	const script = `
		const { fakeHost } = await import(${JSON.stringify(new URL("./fake-host.mjs", import.meta.url).href)});
		const { HostedProvider } = await import(${JSON.stringify(new URL("../dist/hosted/provider.js", import.meta.url).href)});
		const [scope, prefix, held, daemonPath] = JSON.parse(process.argv[1]);
		// The daemon's bytes came as JSON's form of a Buffer: a Buffer again, so the image's daemon reads back as made.
		const images = held.map(([ref, one]) => [ref, { ...one, daemon: { ...one.daemon, bytes: Buffer.from(one.daemon.bytes.data) } }]);
		const fake = fakeHost({ bake: "ok", bakeScope: scope, find: true, images });
		const provider = new HostedProvider(fake.host, { daemonPath, timeouts: ${JSON.stringify(TIMEOUTS)}, bake: { prefix } });
		const baked = await provider.bakeImage("img");
		const created = await provider.create(${JSON.stringify(SPEC)}, { requestId: "restarted-1" });
		const m = created.ok ? fake.machines.get(created.value.id) : undefined;
		const runs = m ? fake.events.filter(({ machine, what }) => machine === m.id && what.startsWith("run ") && what !== "run stdio").map(({ what }) => what) : [];
		if (created.ok) await provider.release(created.value, "delete");
		console.log(JSON.stringify({ baked, finds: fake.finds, bakes: fake.bakes.map(({ name }) => name), seeds: fake.seeds().length, image: m?.request.image, runs, error: created.ok ? undefined : created.error }));
	`;
	const ran = spawnSync(process.execPath, ["--input-type=module", "-e", script, JSON.stringify([scope, prefix, images, DAEMON_PATH])], { encoding: "utf8" });
	assert.equal(ran.status, 0, ran.stderr);
	return JSON.parse(ran.stdout.trim().split("\n").at(-1));
}

test("a process that starts again finds the image its last bake made, by name (MachineBake.find): no seed, no snapshot, the create starts from it; one the vendor has none of is baked", async () => {
	const { fake, provider } = setup({ bakeScope: "restart-a", find: true }, { bake: { prefix: "agentrun-probe-r2" } });
	const image = made(await provider.bakeImage("img"));
	const [name] = fake.bakes.map(({ name }) => name);
	assert.deepEqual(fake.finds, [name], "this process asked first, and the vendor had none");
	const held = [...fake.images.entries()];
	const again = restarted({ scope: "restart-a", prefix: "agentrun-probe-r2", images: held });
	assert.deepEqual(again.finds, [name]);
	assert.deepEqual(again.baked, { ok: true, value: image }, "the image the last process made");
	assert.deepEqual(again.bakes, [], "no snapshot");
	assert.equal(again.seeds, 0, "no seed");
	assert.equal(again.image, image, "the create starts from it");
	assert.deepEqual(again.runs, ["run ready"], "held to its sha256 by ready, as any baked create");
	const none = restarted({ scope: "restart-a", prefix: "agentrun-probe-r2", images: [] });
	assert.deepEqual(none.finds, [name]);
	assert.deepEqual(none.bakes, [name], "none there: baked under the same name");
	assert.equal(none.seeds, 1);
});

// --- the old builds' images, where the vendor keeps them until deleted (MachineBake.images, bake.ts staleBakes) ---

const DAY = 86_400_000;
/** Another daemon build: its own sha256, so its bake key and name differ in the last 12 hex alone. */
const DAEMON_2 = join(dir, "computerd-2");
const DAEMON_2_BYTES = Buffer.from("another build of computerd, linux/amd64, baked\n");
writeFileSync(DAEMON_2, DAEMON_2_BYTES);
const SHA256_2 = createHash("sha256").update(DAEMON_2_BYTES).digest("hex");

/** The group of scope's bakes of "img" under prefix (the name less its daemon's 12 hex), learned from one bake of the first build. */
async function groupOf(scope, prefix) {
	const { fake, provider } = setup({ bakeScope: scope }, { bake: { prefix } });
	made(await provider.bakeImage("img"));
	const [{ name }] = fake.bakes;
	return name.slice(0, -13);
}

test("a bake sweeps its group's old builds: an image of another daemon build last used more than 7 days ago is deleted by the id the listing answered; one younger, one with no last use, another group's and the current one (found, or just made) are kept", async () => {
	const prefix = "agentrun-probe-sw1";
	const group = await groupOf("sweep-a", prefix);
	const now = Date.now();
	const current = `${group}-${SHA256_2.slice(0, 12)}`;
	const held = [
		["old-8d", { name: `${group}-aaaaaaaaaaaa`, lastUsedAt: new Date(now - 8 * DAY) }],
		["young-6d", { name: `${group}-bbbbbbbbbbbb`, lastUsedAt: new Date(now - 6 * DAY) }],
		["no-use", { name: `${group}-cccccccccccc` }],
		["longer-name", { name: `${group}-aaaaaaaaaaaa-1`, lastUsedAt: new Date(now - 30 * DAY) }],
		["other-group", { name: `${prefix}-0000000f-aaaaaaaaaaaa`, lastUsedAt: new Date(now - 30 * DAY) }],
		["current-found", { name: current, lastUsedAt: new Date(now - 30 * DAY), daemon: { sha256: SHA256_2, path: "/opt/agentrun/computerd" } }],
	];
	const fake = fakeHost({ bake: "ok", bakeScope: "sweep-a", find: true, listImages: true, images: held });
	const provider = new HostedProvider(fake.host, { daemonPath: DAEMON_2, timeouts: TIMEOUTS, bake: { prefix } });
	assert.equal(made(await provider.bakeImage("img")), "current-found", "the current build's image, found");
	assert.deepEqual(fake.listings, [`${group}-`], "one listing, of the group's prefix");
	assert.deepEqual(fake.forgotten, ["old-8d"], "the 8-day-old build alone, by its listed id");
	assert.deepEqual([...fake.images.keys()].sort(), ["current-found", "longer-name", "no-use", "other-group", "young-6d"]);
	// A bake that makes its image sweeps too, and never its own new one.
	const prefix2 = "agentrun-probe-sw2";
	const group2 = await groupOf("sweep-b", prefix2);
	const fresh = fakeHost({ bake: "ok", bakeScope: "sweep-b", find: true, listImages: true, images: [["old-9d", { name: `${group2}-dddddddddddd`, lastUsedAt: new Date(now - 9 * DAY) }]] });
	const second = new HostedProvider(fresh.host, { daemonPath: DAEMON_2, timeouts: TIMEOUTS, bake: { prefix: prefix2 } });
	const image = made(await second.bakeImage("img"));
	assert.equal(fresh.bakes.length, 1, "none found: baked");
	assert.deepEqual(fresh.forgotten, ["old-9d"]);
	assert.equal(fresh.images.has(image), true, "its own new image kept");
});

test("staleBakes: the group's other builds alone, past 7 days of no use, never the current name or image, one with no last use kept", async () => {
	const { staleBakes, BAKE_KEEP_MS } = await import("../dist/hosted/bake.js");
	assert.equal(BAKE_KEEP_MS, 7 * DAY);
	const now = Date.parse("2026-12-03T12:00:00Z");
	const current = { name: "agentrun-probe-x-0123abcd-111111111111", image: "team/agentrun-probe-x-0123abcd-111111111111:default" };
	const at = (days) => new Date(now - days * DAY);
	const listed = [
		{ image: "a", name: "agentrun-probe-x-0123abcd-222222222222", lastUsedAt: at(7.01) },
		{ image: "b", name: "agentrun-probe-x-0123abcd-333333333333", lastUsedAt: at(7) },
		{ image: "c", name: "agentrun-probe-x-0123abcd-444444444444" },
		{ image: "d", name: current.name, lastUsedAt: at(40) },
		{ image: current.image, name: "agentrun-probe-x-0123abcd-555555555555", lastUsedAt: at(40) },
		{ image: "f", name: "agentrun-probe-x-9999abcd-222222222222", lastUsedAt: at(40) },
		{ image: "g", name: "agentrun-probe-x-0123abcd-22222222222", lastUsedAt: at(40) },
		{ image: "h", name: "agentrun-probe-x-0123abcd-22222222222g", lastUsedAt: at(40) },
		{ image: "i", name: "xagentrun-probe-x-0123abcd-222222222222", lastUsedAt: at(40) },
		{ image: "j", name: "agentrun-probe-x-0123abcd-666666666666", lastUsedAt: at(-1) },
	];
	assert.deepEqual(staleBakes(listed, current, now), ["a"]);
	assert.deepEqual(staleBakes([{ image: "k", name: "agentrun-probe.x-0123abcd-222222222222", lastUsedAt: at(40) }], { name: "agentrun-probe.x-0123abcd-111111111111", image: "z" }, now), ["k"], "a prefix's dot is a dot");
	assert.deepEqual(staleBakes([{ image: "l", name: "agentrun-probeYx-0123abcd-222222222222", lastUsedAt: at(40) }], { name: "agentrun-probe.x-0123abcd-111111111111", image: "z" }, now), [], "never any char");
	const minutes = [
		{ image: "m", name: "agentrun-probe-x-0123abcd-777777777777", lastUsedAt: new Date(now - 61_000) },
		{ image: "n", name: "agentrun-probe-x-0123abcd-888888888888", lastUsedAt: new Date(now - 60_000) },
	];
	assert.deepEqual(staleBakes(minutes, current, now, 60_000), ["m"], "an age given: past it, never at it");
	assert.deepEqual(staleBakes(minutes, current, now), [], "none given: 7 days");
});

/** Other groups' images of prefix, as another deployment on the same vendor account left them, for the sweepOtherGroups rows. */
function othersOf(prefix, group, now) {
	return [
		["own-old", { name: `${group}-aaaaaaaaaaaa`, lastUsedAt: new Date(now - 9 * DAY), inUse: false }],
		["a-old", { name: `${prefix}-0000000a-aaaaaaaaaaaa`, lastUsedAt: new Date(now - 9 * DAY), lastUseOf: "use", inUse: false }],
		["a-new", { name: `${prefix}-0000000a-bbbbbbbbbbbb`, lastUsedAt: new Date(now - 8 * DAY), lastUseOf: "use", inUse: false }],
		["b-new", { name: `${prefix}-0000000b-aaaaaaaaaaaa`, lastUsedAt: new Date(now - 31 * DAY), lastUseOf: "making", inUse: false }],
		["g-old", { name: `${prefix}-0000000f-aaaaaaaaaaaa`, lastUsedAt: new Date(now - 35 * DAY), lastUseOf: "use", inUse: false }],
		["c-sandbox", { name: `${prefix}-0000000c-aaaaaaaaaaaa`, lastUsedAt: new Date(now - 40 * DAY), inUse: true, sandboxes: 1 }],
		["c-pool", { name: `${prefix}-0000000c-bbbbbbbbbbbb`, lastUsedAt: new Date(now - 41 * DAY), inUse: true, pools: 1 }],
		["d-unread", { name: `${prefix}-0000000d-aaaaaaaaaaaa`, lastUsedAt: new Date(now - 40 * DAY) }],
		["e-no-use", { name: `${prefix}-0000000e-aaaaaaaaaaaa`, inUse: false }],
		["f-not-a-seed", { name: `${prefix}-box-aaaaaaaaaaaa`, lastUsedAt: new Date(now - 40 * DAY), inUse: false }],
	];
}

test("bake.sweepOtherGroups off (the default): the sweep lists its group's prefix alone with no use read, and deletes its group's old build only, as before", async () => {
	const prefix = "agentrun-probe-so1";
	const group = await groupOf("sweep-so1", prefix);
	const fake = fakeHost({ bake: "ok", bakeScope: "sweep-so1", find: true, listImages: true, images: othersOf(prefix, group, Date.now()) });
	made(await new HostedProvider(fake.host, { daemonPath: DAEMON_2, timeouts: TIMEOUTS, bake: { prefix } }).bakeImage("img"));
	assert.deepEqual(fake.listings, [`${group}-`]);
	assert.deepEqual(fake.listingReads, [undefined], "no use asked for: no sandbox or pool read");
	assert.deepEqual(fake.forgotten, ["own-old"]);
});

test("bake.sweepOtherGroups dry-run: the whole prefix is listed with its use read, each other group's image it would delete is said on onNote (group, last use and its source, days, sandboxes, pools), and only its own group's old build is deleted", async () => {
	const prefix = "agentrun-probe-so2";
	const group = await groupOf("sweep-so2", prefix);
	const { fake, provider, notes } = setup({ bakeScope: "sweep-so2", find: true, listImages: true, images: othersOf(prefix, group, Date.now()) }, { bake: { prefix, sweepOtherGroups: "dry-run" }, daemonPath: DAEMON_2 });
	made(await provider.bakeImage("img"));
	assert.deepEqual(fake.listings, [`${prefix}-`]);
	assert.deepEqual(fake.listingReads, [{ use: true }]);
	assert.deepEqual(fake.forgotten, ["own-old"], "nothing of another group's deleted");
	const said = notes.map(({ note }) => note).filter((note) => note.startsWith("would delete "));
	assert.equal(said.length, 2, "one line for each candidate, not only the first");
	assert.match(said[0], new RegExp(`^would delete ${prefix}-0000000f-aaaaaaaaaaaa \\(dry-run, nothing deleted\\): group 0000000f, last use \\S+ \\(35\\.0 days\\), sandboxes 0, pools 0$`));
	assert.match(said[1], new RegExp(`^would delete ${prefix}-0000000b-aaaaaaaaaaaa \\(dry-run, nothing deleted\\): group 0000000b, last making \\S+ \\(31\\.0 days\\), sandboxes 0, pools 0$`));
});

test("bake.sweepOtherGroups on: another group's image unused past 30 days is deleted, the longest unused first, after its own group's; kept: any of its builds unused 8 or 9 days, one a sandbox or a pool runs from, one whose use was not read, one with no last use, a name not shaped as a seed", async () => {
	const prefix = "agentrun-probe-so3";
	const group = await groupOf("sweep-so3", prefix);
	const { fake, provider, notes } = setup({ bakeScope: "sweep-so3", find: true, listImages: true, images: othersOf(prefix, group, Date.now()) }, { bake: { prefix, sweepOtherGroups: "on" }, daemonPath: DAEMON_2 });
	made(await provider.bakeImage("img"));
	assert.deepEqual(fake.forgotten, ["own-old", "g-old", "b-new"]);
	const said = notes.map(({ note }) => note).filter((note) => note.startsWith("deleted another group's"));
	assert.deepEqual(
		said.map((note) => note.replace(/ \d{4}-\S+Z/, " <at>")),
		[`deleted another group's baked image ${prefix}-0000000f-aaaaaaaaaaaa: last use <at>, sandboxes 0, pools 0`, `deleted another group's baked image ${prefix}-0000000b-aaaaaaaaaaaa: last making <at>, sandboxes 0, pools 0`],
		"each other group's delete said, and no own-group one",
	);
	for (const sweepOtherGroups of ["yes", true, 1, null, "ON"]) {
		assert.throws(() => new HostedProvider(fakeHost({ bake: "ok" }).host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS, bake: { sweepOtherGroups } }), /bake\.sweepOtherGroups/, String(sweepOtherGroups));
	}
});

test("otherGroupsStale: inUse false and a last use required, never its own group or the current image, every build kept to 30 days unused (or sweepAfterMs, if longer), at most 20 a sweep, the longest unused first", async () => {
	const { otherGroupsStale, OTHER_GROUPS_PER_SWEEP, OTHER_GROUP_KEEP_MS } = await import("../dist/hosted/bake.js");
	assert.equal(OTHER_GROUPS_PER_SWEEP, 20);
	assert.equal(OTHER_GROUP_KEEP_MS, 30 * DAY);
	const now = Date.parse("2026-12-20T06:00:00Z");
	const at = (days) => new Date(now - days * DAY);
	const current = { name: "agentrun-seed-0123abcd-111111111111", image: "snap-current" };
	const ids = (listed, keepMs) => otherGroupsStale(listed, current, now, keepMs).map(({ image }) => image);
	assert.deepEqual(ids([{ image: "own", name: "agentrun-seed-0123abcd-222222222222", lastUsedAt: at(40), inUse: false }]), [], "its own group is staleBakes'");
	assert.deepEqual(ids([{ image: "cur", name: "agentrun-seed-9999abcd-222222222222", lastUsedAt: at(40), inUse: false }].map((one) => ({ ...one, image: current.image }))), [], "never the current image");
	assert.deepEqual(ids([{ image: "n29", name: "agentrun-seed-9999abcd-222222222222", lastUsedAt: at(29.9), inUse: false }]), [], "under 30 days");
	assert.deepEqual(ids([{ image: "n31", name: "agentrun-seed-9999abcd-222222222222", lastUsedAt: at(30.1), inUse: false }]), ["n31"]);
	assert.deepEqual(ids([{ image: "n31", name: "agentrun-seed-9999abcd-222222222222", lastUsedAt: at(30.1), inUse: false }], 40 * DAY), [], "a longer sweepAfterMs holds it longer");
	assert.deepEqual(ids([{ image: "u", name: "agentrun-seed-9999abcd-222222222222", lastUsedAt: at(40) }]), [], "use not read");
	assert.deepEqual(ids([{ image: "n", name: "agentrun-seed-9999abcd-222222222222", inUse: false }]), [], "no last use");
	// Near misses of <prefix>-<8 hex>-<12 hex>, each held to the whole name.
	for (const name of [
		"xagentrun-seed-9999abcd-222222222222",
		"agentrun-seed-9999abcd-222222222222-1",
		"agentrun-seed-9999abcd-2222222222222",
		"agentrun-seed-9999abcd-22222222222",
		"agentrun-seed-9999abc-222222222222",
		"agentrun-seed-9999abcde-222222222222",
		"agentrun-seed-9999ABCD-222222222222",
		"agentrun-seed-9999abcd-22222222222G",
		"agentrun-seedx9999abcd-222222222222",
		"agentrun-seed-x-9999abcd-222222222222",
		"agentrun-box-9999abcd-222222222222",
	]) {
		assert.deepEqual(ids([{ image: "near", name, lastUsedAt: at(40), inUse: false }]), [], name);
	}
	assert.deepEqual(otherGroupsStale([{ image: "dot", name: "agentrun-probeYx-9999abcd-222222222222", lastUsedAt: at(40), inUse: false }], { name: "agentrun-probe.x-0123abcd-111111111111", image: "z" }, now).length, 0, "a prefix's dot is a dot");
	// Any build of a group may be a deployment's current one, whatever the use order: each is held 30 days.
	assert.deepEqual(ids([{ image: "run", name: "agentrun-seed-9999abcd-222222222222", lastUsedAt: at(1), inUse: true }, { image: "other-build", name: "agentrun-seed-9999abcd-333333333333", lastUsedAt: at(15), inUse: false }]), [], "a build used 15 days ago beside one used yesterday is kept");
	assert.deepEqual(ids([{ image: "run", name: "agentrun-seed-9999abcd-222222222222", lastUsedAt: at(1), inUse: true }, { image: "other-build", name: "agentrun-seed-9999abcd-333333333333", lastUsedAt: at(30.1), inUse: false }]), ["other-build"]);
	const many = Array.from({ length: 25 }, (_, i) => ({ image: `m${i}`, name: `agentrun-seed-${String(i).padStart(8, "0")}-aaaaaaaaaaaa`, lastUsedAt: at(31 + i), inUse: false }));
	const swept = ids(many);
	assert.equal(swept.length, OTHER_GROUPS_PER_SWEEP);
	assert.deepEqual(swept.slice(0, 2), ["m24", "m23"], "the longest unused first");
	assert.equal(swept.includes("m0"), false, "past the cap: the next sweep's");
});

test("bake.sweepAfterMs: the age past which the sweep deletes a group's old build, 7 days when none is given; a whole number of ms above 0 or the provider refuses it", async () => {
	const now = Date.now();
	const held = (group) => [
		["old-2m", { name: `${group}-aaaaaaaaaaaa`, lastUsedAt: new Date(now - 120_000) }],
		["young-30s", { name: `${group}-bbbbbbbbbbbb`, lastUsedAt: new Date(now - 30_000) }],
		["old-6.99d", { name: `${group}-cccccccccccc`, lastUsedAt: new Date(now - 6.99 * DAY) }],
		["old-7.01d", { name: `${group}-dddddddddddd`, lastUsedAt: new Date(now - 7.01 * DAY) }],
	];
	const prefix = "agentrun-probe-sw4";
	const group = await groupOf("sweep-f", prefix);
	const shortened = fakeHost({ bake: "ok", bakeScope: "sweep-f", find: true, listImages: true, images: held(group) });
	made(await new HostedProvider(shortened.host, { daemonPath: DAEMON_2, timeouts: TIMEOUTS, bake: { prefix, sweepAfterMs: 60_000 } }).bakeImage("img"));
	assert.deepEqual(shortened.forgotten.sort(), ["old-2m", "old-6.99d", "old-7.01d"], "a minute: every build older than it");
	const prefix2 = "agentrun-probe-sw5";
	const group2 = await groupOf("sweep-g", prefix2);
	const standing = fakeHost({ bake: "ok", bakeScope: "sweep-g", find: true, listImages: true, images: held(group2) });
	made(await new HostedProvider(standing.host, { daemonPath: DAEMON_2, timeouts: TIMEOUTS, bake: { prefix: prefix2 } }).bakeImage("img"));
	assert.deepEqual(standing.forgotten, ["old-7.01d"], "none given: 7 days");
	for (const sweepAfterMs of [0, -1, 1.5, "60000", Number.NaN, Number.POSITIVE_INFINITY, null]) {
		assert.throws(() => new HostedProvider(fakeHost({ bake: "ok" }).host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS, bake: { sweepAfterMs } }), /bake\.sweepAfterMs/, String(sweepAfterMs));
	}
});

test("a sweep that fails leaves the bake standing: a listing that fails, or a delete that fails, is said on onNote, and creates start from the image", async () => {
	const prefix = "agentrun-probe-sw3";
	const group = await groupOf("sweep-c", prefix);
	const { fake, provider, notes } = setup({ bakeScope: "sweep-c", find: true, listImages: "fail" }, { bake: { prefix }, daemonPath: DAEMON_2 });
	const image = made(await provider.bakeImage("img"));
	assert.deepEqual(fake.listings, [`${group}-`]);
	assert.equal(fake.forgotten.length, 0);
	assert.ok(notes.some(({ note }) => note.startsWith(`the old baked images ${group}-* were not swept: `) && note.includes("503: the listing is down")), JSON.stringify(notes));
	const ref = made(await create(provider, SPEC));
	assert.equal(fake.machines.get(ref.id).request.image, image, "the bake stands");
	await provider.release(ref, "delete");
	const prefix2 = "agentrun-probe-sw4";
	const group2 = await groupOf("sweep-d", prefix2);
	const old = ["old-10d", { name: `${group2}-eeeeeeeeeeee`, lastUsedAt: new Date(Date.now() - 10 * DAY) }];
	const refusing = setup({ bakeScope: "sweep-d", listImages: true, images: [old], onStep: (step) => { if (step === "forget") throw new Error("500: the delete failed"); } }, { bake: { prefix: prefix2 }, daemonPath: DAEMON_2 });
	made(await refusing.provider.bakeImage("img"));
	assert.equal(refusing.fake.images.has("old-10d"), true, "the delete failed");
	assert.ok(refusing.notes.some(({ note }) => note.startsWith(`the old baked images ${group2}-* were not swept: `) && note.includes("500: the delete failed")), JSON.stringify(refusing.notes));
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
		return { code: ran.status, out: ran.stdout + ran.stderr, stdout: ran.stdout, stderr: ran.stderr };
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

test("ready, run by sh: one command reads the daemon back, makes init's home and socket folder, closes the session buses, then starts init; a daemon that reads another sha256 starts nothing and makes nothing", async () => {
	const { root, daemon, sh } = shellRoot("computer-ready-");
	try {
		const started = join(root, "started");
		// An image Daytona built has neither (no install ran in it): ready makes them, as install does.
		const home = join(root, "work");
		const sockets = join(root, "run", "agentrun");
		const ready = (sha256) => {
			const words = [...hostedCommands({ sha256, sockets: [`${root}/dbus-*`] }).ready];
			const at = 5 + Number(words[4]);
			assert.deepEqual(words.slice(at, at + 2), ["/work", "/run/agentrun"], "init's home and socket folder, then verify's arguments");
			words[at] = home;
			words[at + 1] = sockets;
			words[at + 2] = daemon;
			const buses = at + 7;
			assert.equal(words[buses], "1");
			assert.equal(words[buses + 1], `${root}/dbus-*`);
			// start's log, then init: here a stand-in that leaves a file.
			return [...words.slice(0, buses + 2), join(root, "init.log"), "touch", started];
		};
		const wrong = sh(ready("0".repeat(64)));
		assert.equal(wrong.code, 7, wrong.out);
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.equal(existsSync(started), false, "init never started");
		assert.equal(existsSync(home) || existsSync(sockets), false, "nothing made for a daemon that did not read back");
		const good = sh(ready(SHA256));
		assert.equal(good.code, 0, good.out);
		assert.match(good.out, new RegExp(`^sha256 ${SHA256}$`, "m"));
		assert.equal(statSync(home).isDirectory() && statSync(sockets).isDirectory(), true, "init's home and socket folder made");
		const until = Date.now() + 5_000;
		while (!existsSync(started) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(existsSync(started), true, "init started, once the daemon read back");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("ready-stdio, run by sh: ready && the bridge; every word of ready on stderr and none on stdout (the protocol's first frame is the first byte there), then the done line; a ready that fails (another sha256) runs no bridge, says no done line, and exits with ready's code", async () => {
	const { root, daemon, sh } = shellRoot("computer-ready-stdio-");
	const server = createServer();
	try {
		const started = join(root, "started");
		const bridged = join(root, "bridged");
		const home = join(root, "work");
		const sockets = join(root, "run", "agentrun");
		// The bridge's socket folder, with a daemon's socket listening in it: ready-stdio waits for it before the bridge.
		const listen = join(root, "listen");
		mkdirSync(listen);
		await new Promise((done) => server.listen(join(listen, "computerd.sock"), done));
		// The bridge's daemon: a stand-in that leaves a file and writes one line, as computerd stdio carries the first frame.
		const bridge = join(root, "bridge");
		writeFileSync(bridge, `#!/bin/sh\ntouch '${bridged}'\necho "frame $1"\n`);
		chmodSync(bridge, 0o755);
		const fused = (sha256) => {
			const words = [...hostedCommands({ sha256, sockets: [`${root}/dbus-*`] }).readyStdio];
			assert.deepEqual(words.slice(4, 6), ["/opt/agentrun/computerd", "/run/agentrun"], "the bridge's daemon and socket folder, then ready's arguments");
			words[4] = bridge;
			words[5] = listen;
			const at = 7 + Number(words[6]);
			words[at] = home;
			words[at + 1] = sockets;
			words[at + 2] = daemon;
			const buses = at + 7;
			assert.equal(words[buses + 1], `${root}/dbus-*`);
			return [...words.slice(0, buses + 2), join(root, "init.log"), "touch", started];
		};
		const wrong = sh(fused("0".repeat(64)));
		assert.equal(wrong.code, 7, wrong.out);
		assert.equal(wrong.stdout, "", "nothing on stdout");
		assert.match(wrong.stderr, new RegExp(`reads sha256 ${SHA256}, not ${"0".repeat(64)}, so it is not started`));
		assert.doesNotMatch(wrong.stderr, /ready: the daemon read back and init started/);
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.equal(existsSync(bridged), false, "no bridge after a ready that failed");
		assert.equal(existsSync(started), false, "init never started");
		const good = sh(fused(SHA256));
		assert.equal(good.code, 0, good.out);
		assert.equal(good.stdout, "frame stdio\n", "stdout is the bridge's alone: no word of ready before the first frame");
		assert.match(good.stderr, new RegExp(`^sha256 ${SHA256}$`, "m"), "ready's words on stderr");
		assert.match(good.stderr, /^ready: the daemon read back and init started$/m, "the done line, on stderr");
		assert.equal(existsSync(bridged), true, "the bridge ran, once ready passed");
		const until = Date.now() + 5_000;
		while (!existsSync(started) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(existsSync(started), true, "init started");
	} finally {
		server.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("ready-stdio, run by sh: the bridge waits for init's socket (stdio dials once, and init has only just started)", async () => {
	const { root, daemon, sh } = shellRoot("computer-ready-wait-");
	const pidFile = join(root, "init.pid");
	try {
		const listen = join(root, "listen");
		mkdirSync(listen);
		const socket = join(listen, "computerd.sock");
		// init's stand-in: listens on the socket 300 ms after it starts, as a daemon that takes a moment to come up.
		const init = join(root, "init.mjs");
		writeFileSync(init, `import { writeFileSync } from "node:fs"; import { createServer } from "node:net"; writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => createServer().listen(${JSON.stringify(socket)}), 300); setTimeout(() => process.exit(0), 10000);\n`);
		// The bridge's stand-in says whether the socket was there as it started.
		const bridge = join(root, "bridge");
		writeFileSync(bridge, `#!/bin/sh\nif [ -S '${socket}' ]; then echo "frame $1"; else echo "no socket"; fi\n`);
		chmodSync(bridge, 0o755);
		const words = [...hostedCommands({ sha256: SHA256, sockets: [`${root}/dbus-*`] }).readyStdio];
		words[4] = bridge;
		words[5] = listen;
		const at = 7 + Number(words[6]);
		words[at] = join(root, "work");
		words[at + 1] = join(root, "run", "agentrun");
		words[at + 2] = daemon;
		const buses = at + 7;
		const ran = sh([...words.slice(0, buses + 2), join(root, "init.log"), process.execPath, init]);
		assert.equal(ran.code, 0, ran.out);
		assert.equal(ran.stdout, "frame stdio\n", "the bridge started once init's socket was there");
	} finally {
		if (existsSync(pidFile)) {
			try {
				process.kill(Number(readFileSync(pidFile, "utf8")));
			} catch {
				// It ended on its own.
			}
		}
		rmSync(root, { recursive: true, force: true });
	}
});
