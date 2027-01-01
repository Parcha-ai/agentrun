// The archil provider: computers that are Archil persistent sandboxes, through the slice of the `disk` SDK it calls
// (src/archil.ts), on the shared adapter. The tests run against fake-archil-sandbox.mjs, the SDK's slice over the
// adapter's fake host, except the wire test, where the real SDK talks to a stand-in API on 127.0.0.1. The run's folder
// is the shared Archil mount (mount kind "archil"), made by the image's root helper with the run's token. Nothing
// reaches Archil, and no real key is used.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { ARCHIL_LABEL_VALUE, DISK, fakeArchil, KEY, REGION } from "./fake-archil-sandbox.mjs";
import { fakeObjects } from "./fake-archil.mjs";

const load = () => import("../dist/archil.js");
const descriptors = () => import("../dist/descriptors/index.js");
const sandboxModule = () => import("../dist/conformance/archil-sandbox.js");
const { ownerFilter, runLabels } = await import("../dist/labels.js");
const { DEADLINE_LABEL } = await import("../dist/drift.js");
const { packLabels, unpackLabels } = await import("../dist/hosted/values.js");
const { releaseOlder } = await import("../dist/janitor.js");

const dir = mkdtempSync(join(tmpdir(), "computer-archil-"));
const DAEMON_PATH = join(dir, "computerd");
writeFileSync(DAEMON_PATH, Buffer.from("a stand-in for computerd, linux/amd64\n"));
test.after(() => rmSync(dir, { recursive: true, force: true }));

/** Short bounds, so the waits in these tests take milliseconds. */
const TIMEOUTS = { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 1_000, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5, listedMs: 500, listedStableMs: 0, mountMs: 2_000 };
const IMAGE = "ghcr.io/parcha-ai/agentrun-box:0123456789ab";
const RUN = "r0123456789";
const FOLDER = `agents/a1/runs/${RUN}/work`;
const TOKEN = "tok-archil-sandbox-0123456789abcdef";
const ARCHIL_MOUNT = { kind: "archil", disk: DISK, region: REGION, folder: FOLDER, token: TOKEN };
/** The kind Archil's own native mount had, gone from the package. */
const DISK_MOUNT = { kind: "disk", disk: DISK, region: REGION, folder: FOLDER };
const SPEC = { image: IMAGE, lifetimeMs: 600_000, network: "none" };
const noToken = (value, what) => assert.ok(!JSON.stringify(value ?? null).includes(TOKEN), `${what} holds the token`);
const CTX = { timeoutMs: 2_000 };
let requests = 0;

/** A provider over a fresh fake SDK. */
async function setup(options = {}, fakeOptions = {}) {
	const { ArchilProvider } = await load();
	const vendor = fakeArchil(fakeOptions);
	test.after(() => vendor.cleanup());
	const provider = new ArchilProvider({ apiKey: KEY, region: REGION, Archil: vendor.Archil, daemonPath: DAEMON_PATH, timeouts: TIMEOUTS, ...options });
	return { vendor, provider };
}
const create = (provider, spec) => provider.create(spec, { requestId: `req-${++requests}` });
const made = (result) => {
	assert.equal(result.ok, true, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
	return result.value;
};
/** The calls that reach Archil: every one but making the client, which calls nothing. */
const vendorCalls = (vendor) => vendor.calls.filter(([name]) => name !== "new");
/** An Archil-mount computer for the run, under epoch 1. */
const archilSpec = (extra = {}) => ({ ...SPEC, labels: runLabels(RUN, 1), mount: ARCHIL_MOUNT, ...extra });
/** The fake host's options for a machine whose init's egress probe reached nothing, as the hosted Archil tests give. */
const QUIET = { host: { box: { reached: [] } } };
/** A plain sandbox made by the host alone, for its exec. */
async function sandbox(provider) {
	const { id } = await provider.host.create({ name: `computer-${"0".repeat(11)}${++requests % 10}`, image: IMAGE, labels: {}, lifetimeMs: 600_000, backstopAt: new Date(Date.now() + 3_600_000).toISOString(), egress: false }, CTX);
	return id;
}
/** Archil stops the sandbox itself, as its vendor-side stop does: processes and mount end, files kept. */
const vendorStop = async (vendor, id) => (await new vendor.Archil({ apiKey: KEY, region: REGION }).sandboxes.get(id)).stop();
/** Everything a process wrote to one stream, and its exit code. */
async function finish(proc) {
	const read = async (stream) => {
		const chunks = [];
		for await (const chunk of stream) chunks.push(Buffer.from(chunk));
		return Buffer.concat(chunks);
	};
	const [stdout, stderr, code] = await Promise.all([read(proc.stdout), read(proc.stderr), proc.wait()]);
	return { stdout, stderr, code };
}

test("the archil descriptor: one key, the region from settings, metered and sized, the Archil mount, three network forms, a sandbox, and the box image prepared", async () => {
	const { ARCHIL, DESCRIPTORS } = await descriptors();
	const { descriptorOf, descriptorProblems, isProviderId } = await import("../dist/index.js");
	assert.ok(DESCRIPTORS.includes(ARCHIL), "registered with the built-in descriptors");
	assert.deepEqual(descriptorProblems(ARCHIL), []);
	assert.deepEqual(ARCHIL.capabilities[0].persistence, { keepsState: true, resume: true });
	assert.deepEqual(ARCHIL.ledger, { option: "ledger" });
	const region = ARCHIL.settings[0];
	assert.deepEqual(descriptorProblems({ ...ARCHIL, settings: [{ ...region, required: false }] }), ["a setting's required is true, on a setting with no default"]);
	assert.deepEqual(descriptorProblems({ ...ARCHIL, settings: [{ ...region, default: "aws-us-east-1" }] }), ["a setting's required is true, on a setting with no default"], "a required setting has no default");
	assert.ok(isProviderId("archil"), "the registry has it");
	assert.equal(descriptorOf("archil"), ARCHIL);
	const { provider } = await setup();
	const prepared = await provider.prepareImage();
	assert.equal(prepared.ok, true);
	assert.match(prepared.value, /^ghcr\.io\/parcha-ai\/agentrun-box:[0-9a-f]{12}$/, "the public box image, by its recipe's tag");
});

test("image \"dev\" selects Archil's dev configuration, whose provider starts from the dev box image; any other box is refused in words", async () => {
	const { ARCHIL } = await descriptors();
	const { configurationOf, imagesOf } = await import("../dist/index.js");
	const { BOX_DEV_IMAGE, boxDevImageRef, boxImageRef } = await import("../dist/box-image.js");
	const { devRecipeHash, recipeHash } = await import("../box/recipe.mjs");
	assert.equal(BOX_DEV_IMAGE, "dev");
	assert.deepEqual(imagesOf(ARCHIL.capabilities, undefined), ["dev"], "the one image a setting may name");
	const dev = configurationOf(ARCHIL.capabilities, "dev", undefined);
	assert.deepEqual(dev.options, { box: "dev" }, "made with the create() option box dev");
	assert.deepEqual(dev.persistence, ARCHIL.capabilities[0].persistence, "kept between runs like the box image's");
	assert.equal(configurationOf(ARCHIL.capabilities, undefined, undefined), ARCHIL.capabilities[0], "no image: the box image's");
	assert.equal(configurationOf(ARCHIL.capabilities, "devel", undefined), undefined, "another name selects nothing");
	const { provider } = await setup(dev.options);
	assert.deepEqual(await provider.prepareImage(), { ok: true, value: boxDevImageRef() });
	assert.equal(boxDevImageRef(), `ghcr.io/parcha-ai/agentrun-box-dev:${devRecipeHash()}`);
	assert.notEqual(devRecipeHash(), recipeHash());
	assert.match(boxDevImageRef(), /^ghcr\.io\/parcha-ai\/agentrun-box-dev:[0-9a-f]{12}$/);
	assert.deepEqual(await (await setup()).provider.prepareImage(), { ok: true, value: boxImageRef() }, "no box option: the box image");
	await assert.rejects(async () => setup({ box: "gpu" }), /options\.box is "dev" \(the dev box image\) or absent \(the box image\), not "gpu"/);
});

test("an Archil sandbox is kind linux with daemon child in a microVM, ended by the janitor, parks by pause, and takes an Archil mount or a synced folder", async () => {
	const { provider } = await setup();
	const caps = provider.capabilities();
	assert.deepEqual(
		{ kind: caps.kind, daemon: caps.daemon, isolation: caps.isolation, lifetime: caps.lifetime, network: caps.network, mount: caps.mount, groups: caps.groups },
		{ kind: "linux", daemon: "child", isolation: "microvm", lifetime: "janitor", network: ["none", "open", "allow"], mount: ["archil", "sync"], groups: ["exec", "files", "processes"] },
	);
	assert.equal(provider.id, "archil");
	assert.deepEqual(provider.host.facts.labels, { count: 32, packed: { valueBytes: 63 } }, "Archil's labels, packed: at most 32, each value 1 to 63 of letters, digits and ._-");
});

test("a create that mounts the Archil folder says once how far it is, without waiting for it; a mount anew says it again; a synced folder says nothing", async () => {
	let answer = { exitCode: 0, output: "ms=7\n" };
	const { vendor, provider } = await setup({}, { host: { ...QUIET.host, archil: { distance: () => answer } } });
	const told = [];
	const measured = async (spec) => {
		let tell;
		const said = new Promise((resolve) => (tell = resolve));
		const computer = made(await provider.create(spec, { requestId: `req-${++requests}`, mountDistance: (distance) => (told.push(distance), tell()) }));
		await said;
		return computer;
	};
	const first = await measured(archilSpec());
	assert.deepEqual(told, [{ ms: 7 }]);
	const runs = vendor.fake.events.filter((event) => event.machine === vendor.machineOf(first.id).id).map(({ what }) => what);
	assert.ok(runs.indexOf("run serve") < runs.indexOf("run distance"), runs.join(", "));
	assert.equal(made(await provider.release(first, "delete")), undefined);
	answer = { exitCode: 0, output: "why=no_connection\n" };
	const second = await measured({ ...archilSpec(), labels: runLabels(RUN, 2) });
	assert.deepEqual(told, [{ ms: 7 }, { why: "no_connection" }]);
	made(await provider.release(second, "delete"));
	const synced = await provider.create({ ...SPEC, labels: runLabels(RUN, 3), mount: { kind: "sync" } }, { requestId: `req-${++requests}`, mountDistance: (distance) => void told.push(distance) });
	made(synced);
	await delay(20);
	assert.equal(told.length, 2, "a copied folder is measured by no one");
	assert.equal(vendor.fake.rootRuns.filter(({ verb }) => verb === "distance").length, 2);
});

test("a measurement that never answers holds no create back, and is given up after 3 s", async () => {
	const { provider } = await setup({}, { host: { ...QUIET.host, archil: { distance: "hang" } } });
	let tell;
	const said = new Promise((resolve) => (tell = resolve));
	let told;
	const from = Date.now();
	made(await provider.create(archilSpec(), { requestId: `req-${++requests}`, mountDistance: (distance) => (told = distance, tell()) }));
	assert.equal(told, undefined, "the create answered first");
	assert.ok(Date.now() - from < 2_500, `${Date.now() - from} ms`);
	await said;
	assert.deepEqual(told, { why: "timeout" });
});

test("a computer let go while it is measured says why=ended, at once", async () => {
	for (const how of ["delete", "stop"]) {
		const { provider } = await setup({}, { host: { ...QUIET.host, archil: { distance: "hang" } } });
		let tell;
		const said = new Promise((resolve) => (tell = resolve));
		const computer = made(await provider.create(archilSpec(), { requestId: `req-${++requests}`, mountDistance: tell }));
		const from = Date.now();
		made(await provider.release(computer, how));
		assert.deepEqual(await said, { why: "ended" }, how);
		assert.ok(Date.now() - from < 2_500, `${how}: ${Date.now() - from} ms`);
	}
});

test("create with an Archil mount: the image's root helper mounts the folder with the token on stdin alone, before init; create sends Archil no mounts; every exec detached before its shell ended, so init, the mount and sync-serve outlive it; release checks in, stops, then deletes", async () => {
	const { vendor, provider } = await setup({}, QUIET);
	const spec = archilSpec();
	assert.deepEqual(provider.check(spec), []);
	const computer = made(await create(provider, spec));
	const [[, request, options]] = vendor.named("create");
	assert.equal("mounts" in request, false, `create names no mounts: Archil's native mount is never used: ${JSON.stringify(Object.keys(request))}`);
	assert.equal(request.network, undefined, "no egress deny: the root helper reaches Archil over the sandbox's network");
	assert.equal(options.wait, false, "create answers the id; the adapter waits for running");
	assert.equal(request.name, computer.name, "the sandbox's name is the computer's");
	assert.equal(request.baseImage, IMAGE);
	noToken(request, "create's request");
	// The daemon goes in as the adapter's one gzip of it, base64 through exec and compressed by nothing else (a gzip of
	// that gzip saves nothing and costs a compression): install unpacks it and reads its sha256 back (create would
	// have refused another).
	const upload = vendor.fake.uploads.at(-1);
	assert.equal(upload?.through, "exec", JSON.stringify(upload));
	assert.equal(upload.gzipped, undefined, `the upload compressed nothing again: ${JSON.stringify(upload)}`);
	assert.deepEqual(gunzipSync(upload.bytes), readFileSync(DAEMON_PATH), "the bytes sent are the daemon's gzip");
	noToken(computer, "the create's answer");
	// The helper's verbs, as root, in order, before init starts.
	const m = vendor.machineOf(computer.id);
	const runs = vendor.fake.events.filter((event) => event.machine === m.id).map(({ what }) => what);
	const at = (what) => runs.indexOf(what);
	assert.ok(at("run install") < at("run preflight") && at("run preflight") < at("run mount") && at("run mount") < at("run serve") && at("run serve") < at("run start"), runs.join(", "));
	const mount = vendor.fake.rootRuns.find(({ verb }) => verb === "mount");
	assert.equal(mount.stdin.trim(), TOKEN, "the token on stdin");
	noToken(mount.argv, "the mount's argv");
	assert.deepEqual(m.box.mounted, { disk: DISK, region: REGION, folder: FOLDER }, "the run's folder, mounted by the helper");
	for (const [, , , opts] of vendor.named("run")) {
		noToken(opts.env, "an exec's env");
		assert.equal(opts.collectOutput, false, "no output kept by the SDK: it streams");
	}
	const nonces = vendor.named("run").map(([, , , opts]) => opts.env.AGENTRUN_EXIT_MARK);
	assert.equal(new Set(nonces).size, nonces.length, "no nonce is used twice");
	// Each shell's grace runs out. Every exec the create made had been let go of first, so what it started still runs. The
	// bridge of the connection create checked stays open, kept for the first connect.
	await vendor.exits(undefined, ({ kind }) => kind !== "stdio");
	const exits = vendor.named("exit");
	assert.ok(exits.length > 0);
	for (const [, , proc, { attached }] of exits) {
		const disconnected = vendor.calls.findIndex(([name, , of]) => name === "disconnect" && of === proc);
		const exited = vendor.calls.findIndex(([name, , of]) => name === "exit" && of === proc);
		assert.equal(attached, false, "the shell ended detached");
		assert.ok(disconnected >= 0 && disconnected < exited, "disconnect came before the shell's exit");
	}
	assert.ok(m.init, "init (computerd) still runs");
	assert.deepEqual(m.box.mounted, { disk: DISK, region: REGION, folder: FOLDER }, "the Archil client's mount is still there");
	assert.equal(m.box.served, true, "sync-serve still runs");
	// Files through computerd, after every exec's shell ended.
	const connection = made(await provider.connect(computer));
	const body = Buffer.from("written through computerd\n");
	made(await connection.client.call("files.write", { path: "/workspace/hello.txt", data: body.toString("base64") }));
	assert.deepEqual(m.files.get("/workspace/hello.txt"), body, "the file is in the sandbox");
	const read = made(await connection.client.call("files.read", { path: "/workspace/hello.txt" }));
	assert.equal(Buffer.from(read.data, "base64").toString("utf8"), body.toString("utf8"), "files.read gives it back");
	await connection.close();
	// attach reads the same mount back, with no token.
	const attached = made(await provider.attach({ id: computer.id }));
	assert.deepEqual({ ...attached.spec.mount, exclusive: undefined, epoch: undefined }, { kind: "archil", disk: DISK, region: REGION, folder: FOLDER, exclusive: undefined, epoch: undefined });
	noToken(attached.spec, "the attached spec");
	made(await provider.release(computer, "delete"));
	assert.ok(vendor.fake.rootRuns.some(({ verb }) => verb === "checkin"), "release let the folder go: checkin as root");
	assert.equal(vendor.records.get(computer.id).status, "deleted");
});

test("a folder's helper that never answers a sync fails the create as not_ready, the sandbox deleted: never exclusive, never told as not exclusive", async () => {
	const { vendor, provider } = await setup({ timeouts: { ...TIMEOUTS, helloMs: 200 } }, { host: { box: { reached: [], syncSilent: true } } });
	const refused = await create(provider, archilSpec());
	assert.equal(refused.ok, false);
	assert.equal(refused.error.code, "not_ready");
	assert.match(refused.error.message, /the folder's helper in \S+ did not answer a sync within 0\.2s/);
	assert.doesNotMatch(refused.error.message, /exclusive/);
	assert.notEqual(refused.error.left, true, "nothing was left");
	assert.ok(vendor.records.size > 0);
	for (const record of vendor.records.values()) assert.equal(record.status, "deleted", "the sandbox was deleted before the failure was told");
});

test("a kept sandbox whose helper never answers a sync is not taken back, code not_ready; one whose helper answers no, or is gone, is refused as not exclusive", async () => {
	const { vendor, provider } = await setup({ timeouts: { ...TIMEOUTS, helloMs: 200 } }, QUIET);
	const computer = made(await create(provider, archilSpec()));
	const { box } = vendor.machineOf(computer.id);
	box.syncSilent = true;
	const silent = await provider.attach({ id: computer.id });
	assert.equal(silent.ok, false);
	assert.equal(silent.error.code, "not_ready");
	box.syncSilent = false;
	for (const change of [{ syncExit: 1 }, { syncExit: 0, served: false }]) {
		Object.assign(box, change);
		const said = await provider.attach({ id: computer.id });
		assert.equal(said.ok, false, JSON.stringify(change));
		assert.equal(said.error.code, "refused", JSON.stringify(change));
		assert.match(said.error.message, /not exclusive/);
	}
	// A deadline label that reads as no time is told as it is, though the helper is silent too.
	const get = provider.host.get.bind(provider.host);
	Object.assign(box, { served: true, syncSilent: true });
	provider.host.get = async (...args) => {
		const read = await get(...args);
		return { ...read, ...packLabels({ ...unpackLabels(read.labels), [DEADLINE_LABEL]: "soon" }, computer.name, provider.host.facts.labels) };
	};
	const undated = await provider.attach({ id: computer.id });
	provider.host.get = get;
	assert.equal(undated.ok, false);
	assert.equal(undated.error.code, "refused", "a wrong label is a mismatch, not a slow helper");
	assert.match(undated.error.message, /deadline: the label/);
	// What is mounted there is told as it is, whatever the helper does.
	Object.assign(box, { served: true, syncSilent: true, mounted: { ...box.mounted, folder: "another/folder" } });
	const elsewhere = await provider.attach({ id: computer.id });
	assert.equal(elsewhere.ok, false);
	assert.equal(elsewhere.error.code, "refused", "another folder is a mismatch, not a slow helper");
	assert.match(elsewhere.error.message, /another\/folder/);
	assert.doesNotMatch(elsewhere.error.message, /not exclusive/);
	assert.match(elsewhere.error.message, /read back [^;]*whether exclusive not answered/, "its hold is not told as read");
	box.mounted = undefined;
	const bare = await provider.attach({ id: computer.id });
	assert.equal(bare.ok, false);
	assert.equal(bare.error.code, "refused", "nothing mounted is a refusal, not a slow helper");
});

test("the wire: the real SDK's create sends no mounts, Archil's egress deny for network none, and labels Archil takes", async (t) => {
	const { create: createProvider } = await load();
	const { Archil: Real } = await import("disk");
	const bodies = [];
	const server = createServer((req, res) => {
		let text = "";
		req.on("data", (chunk) => (text += chunk));
		req.on("end", () => {
			bodies.push({ method: req.method, url: req.url, body: text === "" ? undefined : JSON.parse(text) });
			const sent = text === "" ? {} : JSON.parse(text);
			const at = new Date().toISOString();
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify({ success: true, data: { sandbox_id: "6f1c2a3b-0000-4000-8000-000000000001", name: sent.name, labels: sent.labels ?? {}, status: "pending", vcpu_count: 1, mem_size_mib: 2048, base_image: sent.base_image, max_ttl_seconds: 3600, max_concurrent_execs: 32, mounts: sent.mounts ?? [], created_at: at, last_active_at: at } }));
		});
	});
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	t.after(() => server.close());
	const baseUrl = `http://127.0.0.1:${server.address().port}`;
	class Local extends Real {
		constructor(options) {
			super({ ...options, baseUrl });
		}
	}
	const provider = await createProvider({ apiKey: KEY, region: REGION, Archil: Local, daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	const { id } = await provider.host.create(
		{ name: "computer-0123456789ab", image: IMAGE, labels: { agentrun: "computer-0123456789ab", "agentrun-0": "eJyrVkrOz0nNTVSyUlAqLU4tUqoFAC8bBUE" }, lifetimeMs: 600_000, backstopAt: new Date(Date.now() + 3_600_000).toISOString(), egress: false },
		CTX,
	);
	assert.equal(id, "6f1c2a3b-0000-4000-8000-000000000001");
	const posted = bodies.find(({ method, url }) => method === "POST" && url.startsWith("/api/sandboxes"));
	assert.ok(posted, `a POST to /api/sandboxes: ${JSON.stringify(bodies.map(({ method, url }) => `${method} ${url}`))}`);
	assert.equal("mounts" in posted.body, false, `no native mount: ${JSON.stringify(posted.body.mounts)}`);
	assert.deepEqual(posted.body.labels, { agentrun: "computer-0123456789ab", "agentrun-0": "eJyrVkrOz0nNTVSyUlAqLU4tUqoFAC8bBUE" }, "the labels as the host was given them");
	assert.deepEqual(posted.body.network, { egress: { default: "deny" } }, "Archil's egress deny, a second layer under init's");
	assert.match(posted.url, /wait=false/);
	assert.equal(posted.body.idle_ttl_seconds, 0, "the idle timer is off: a computer with no process attached is still in use");
	assert.ok(Math.abs(posted.body.max_ttl_seconds - 3_600) <= 2, `the backstop is the request's, an hour away, not Archil's longest: ${posted.body.max_ttl_seconds}`);
	assert.equal(posted.body.on_timeout, "delete", "at its backstop Archil deletes it, never pauses it: a paused one would read as a run's park");
});

test("labels reach Archil packed, each value 1 to 63 of letters, digits and ._- (Archil's 400 otherwise): an ISO deadline, the mount's JSON and a caller's free text, and the computer reads every label back", async () => {
	const { vendor, provider } = await setup({}, QUIET);
	const note = "a caller's note: spaces, slashes/colons, {JSON} and more than sixty-three characters of it, é too";
	const spec = archilSpec({ labels: { ...runLabels(RUN, 1), "agentrun.note": note } });
	assert.deepEqual(provider.check(spec), [], "nothing for Archil's rules to refuse: the adapter packs");
	const computer = made(await create(provider, spec));
	const [[, request]] = vendor.named("create");
	const stored = Object.entries(request.labels);
	assert.ok(stored.length > 0 && stored.length <= 32, `at most 32 labels: ${stored.length}`);
	for (const [key, value] of stored) {
		assert.match(value, ARCHIL_LABEL_VALUE, `${key}'s value is one Archil takes`);
		assert.match(key, /^[A-Za-z0-9._/:-]{1,63}$/, `${key} is a name Archil takes`);
	}
	assert.ok(!stored.some(([key]) => key === "agentrun.note" || key === "agentrun.run"), "no label is stored as given");
	noToken(request.labels, "the stored labels");
	// Read back: the listing gives the caller's labels exactly, and attach and the listing find the computer by them.
	const listed = made(await provider.list({ "agentrun.note": note }));
	assert.deepEqual(listed.map((info) => info.ref.id), [computer.id]);
	const [info] = listed;
	assert.equal(info.labels["agentrun.note"], note);
	assert.equal(info.labels["agentrun.run"], RUN);
	assert.ok(info.deadline instanceof Date && info.deadline.getTime() > Date.now(), "the deadline read back from its ISO label");
	assert.equal(info.mount?.folder, FOLDER, "the mount's label read back whole");
	const attached = made(await provider.attach({ labels: { "agentrun.note": note } }));
	assert.equal(attached.id, computer.id);
	assert.equal(attached.spec.mount.folder, FOLDER);
	made(await provider.release(computer, "delete"));
});

test("an Archil mount holds to the Archil rule: made for a labelled run, under its claim epoch, in that run's folder", async () => {
	const { vendor, provider } = await setup();
	const unlabelled = provider.check({ ...SPEC, mount: ARCHIL_MOUNT });
	assert.ok(unlabelled.some(({ field, message }) => field === "labels" && /agentrun\.run/.test(message)), JSON.stringify(unlabelled));
	assert.ok(unlabelled.some(({ field, message }) => field === "labels" && /agentrun\.epoch/.test(message)), JSON.stringify(unlabelled));
	const another = provider.check({ ...SPEC, labels: runLabels("r9876543210", 1), mount: ARCHIL_MOUNT });
	assert.ok(another.some(({ field, message }) => field === "mount" && /not the run this computer is labelled for/.test(message)), JSON.stringify(another));
	assert.equal((await create(provider, { ...SPEC, mount: ARCHIL_MOUNT })).ok, false);
	assert.deepEqual(vendorCalls(vendor), [], "no call reached Archil");
});

test("a mount of kind disk, Archil's native mount, is no mount kind at all: refused in words before any call to Archil", async () => {
	const { vendor, provider } = await setup();
	const spec = { ...SPEC, labels: runLabels(RUN, 1), mount: DISK_MOUNT };
	const refusals = provider.check(spec);
	assert.ok(refusals.some(({ field, message }) => field === "mount" && /kind: "archil"/.test(message) && /kind: "sync"/.test(message)), JSON.stringify(refusals));
	const result = await create(provider, spec);
	assert.equal(result.ok, false);
	assert.equal(result.error.code, "refused");
	assert.match(result.error.message, /^mount: /);
	assert.deepEqual(vendorCalls(vendor), [], "no call reached Archil");
});

test("a missing key or region is refused in words, with no client made and no call to Archil", async () => {
	const { ArchilProvider, create: createProvider } = await load();
	for (const [options, words] of [
		[{ region: REGION }, /ARCHIL_API_KEY/],
		[{ apiKey: "", region: REGION }, /ARCHIL_API_KEY/],
		[{ apiKey: KEY }, /archilRegion/],
		[{ apiKey: KEY, region: "Not A Region" }, /archilRegion/],
	]) {
		const vendor = fakeArchil();
		assert.throws(() => new ArchilProvider({ ...options, Archil: vendor.Archil, daemonPath: DAEMON_PATH }), (error) => words.test(error.message) && !error.message.includes(KEY), JSON.stringify(options));
		await assert.rejects(createProvider({ ...options, Archil: vendor.Archil, daemonPath: DAEMON_PATH }), words);
		assert.deepEqual(vendor.calls, [], `${JSON.stringify(options)}: nothing called`);
	}
});

test("exec passes argv by env, never quoted into the command, so any byte of an argument arrives as given", async () => {
	const { vendor, provider } = await setup();
	const id = await sandbox(provider);
	const word = `it's "quoted" $HOME \`not run\` ; exit 9`;
	const proc = await provider.host.exec(id, ["printf", "%s", word], CTX);
	await proc.end();
	const { stdout, code } = await finish(proc);
	assert.equal(stdout.toString(), word);
	assert.equal(code, 0);
	const [, , , options] = vendor.named("run").at(-1);
	assert.deepEqual(
		Object.fromEntries(Object.entries(options.env).filter(([name]) => name.startsWith("AGENTRUN_ARGV_"))),
		{ AGENTRUN_ARGV_0: "printf", AGENTRUN_ARGV_1: "%s", AGENTRUN_ARGV_2: word },
	);
	assert.deepEqual(Object.keys(options.env).sort(), ["AGENTRUN_ARGV_0", "AGENTRUN_ARGV_1", "AGENTRUN_ARGV_2", "AGENTRUN_EXIT_MARK", "PATH"], "argv, the mark's nonce and PATH, nothing else");
	assert.equal(options.env.PATH, "/usr/sbin:/usr/bin:/sbin:/bin", "PATH is the system's directories alone");
});

test("the exec command, run by a real sh: argv from env alone, every name unset before argv runs, argv's exit marked on stdout then stderr, and the shell's own exit the same code 3 s later", async (t) => {
	const { argvCommand } = await load();
	const nonce = `agentrun-exit-${randomBytes(16).toString("hex")}`;
	const script = 'printf "out:%s:%s" "${AGENTRUN_EXIT_MARK-unset}" "${AGENTRUN_ARGV_0-unset}"; printf "err" >&2; exit 5';
	const env = { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", AGENTRUN_EXIT_MARK: nonce, AGENTRUN_ARGV_0: "sh", AGENTRUN_ARGV_1: "-c", AGENTRUN_ARGV_2: script };
	const child = spawn("/bin/sh", ["-c", argvCommand(3)], { env, stdio: ["ignore", "pipe", "pipe"] });
	t.after(() => child.kill("SIGKILL"));
	const streams = { stdout: [], stderr: [] };
	const mark = Buffer.from(`\0${nonce} 5\n`);
	let markedAt;
	const marked = () => streams.stdout.length > 0 && Buffer.concat(streams.stdout).includes(mark) && Buffer.concat(streams.stderr).includes(mark);
	for (const name of ["stdout", "stderr"]) {
		child[name].on("data", (chunk) => {
			streams[name].push(chunk);
			if (markedAt === undefined && marked()) markedAt = Date.now();
		});
	}
	const exitCode = await new Promise((done) => child.on("exit", (code) => done(code)));
	const exitedAt = Date.now();
	assert.deepEqual(Buffer.concat(streams.stdout), Buffer.concat([Buffer.from("out:unset:unset"), mark]), "argv ran with the nonce and argv unset; its output, then the mark");
	assert.deepEqual(Buffer.concat(streams.stderr), Buffer.concat([Buffer.from("err"), mark]));
	assert.equal(exitCode, 5, "the shell exits with the command's code");
	assert.ok(markedAt !== undefined && exitedAt - markedAt >= 2_500, `the shell stays after its marks: ${exitedAt - markedAt} ms`);
});

/** A program that writes exactly these bytes to stdout and stderr, then exits with code: node, given them in base64. */
const writes = (stdout, stderr, code) => [process.execPath, "-e", `process.stdout.write(Buffer.from("${stdout.toString("base64")}", "base64"), () => process.stderr.write(Buffer.from("${stderr.toString("base64")}", "base64"), () => process.exit(${code})))`];

test("exec answers the command's own exit code from its marks, cuts both marks from their streams byte for byte, and lets go of the process before the command's shell exits", async () => {
	// Every byte value, a NUL that starts no mark, a mark of another nonce, and no newline at the end.
	const stdout = Buffer.concat([Buffer.from(Array.from({ length: 256 }, (_, i) => i)), Buffer.from("\0agentrun-exit-"), Buffer.from(`\0agentrun-exit-${"0".repeat(32)} 0\n`), Buffer.from("no newline at the end")]);
	const stderr = Buffer.from("err\0 not a mark\0agentrun-exi");
	for (const marks of ["split", "glued", "whole"]) {
		const { vendor, provider } = await setup({}, { marks, graceMs: 800 });
		const id = await sandbox(provider);
		const proc = await provider.host.exec(id, writes(stdout, stderr, 7), CTX);
		await proc.end();
		const answered = await finish(proc);
		const [, , , { env }] = vendor.named("run").at(-1);
		assert.equal(answered.code, 7, `${marks}: the command's own exit code`);
		assert.deepEqual(answered.stdout, stdout, `${marks}: stdout as the command wrote it, the mark cut`);
		assert.deepEqual(answered.stderr, stderr, `${marks}: stderr as the command wrote it, the mark cut`);
		assert.ok(!answered.stdout.includes(Buffer.from(env.AGENTRUN_EXIT_MARK)) && !answered.stderr.includes(Buffer.from(env.AGENTRUN_EXIT_MARK)), "no trace of the nonce");
		// Answered within the shell's grace: let go of, and the shell not yet exited.
		const [disconnect] = vendor.named("disconnect");
		assert.ok(disconnect, `${marks}: the process was let go of`);
		const proc_ = disconnect[2];
		assert.deepEqual(vendor.calls.filter(([name, , of]) => name === "exit" && of === proc_), [], `${marks}: answered before the shell exited`);
		await vendor.exits();
		const order = vendor.calls.filter(([name, , of]) => ["disconnect", "exit", "kill"].includes(name) && of === proc_).map(([name, , , how]) => (how ? `${name} ${JSON.stringify(how)}` : name));
		assert.deepEqual(order, ["disconnect", 'exit {"attached":false}'], `${marks}: let go of, then the shell exited detached; never killed`);
	}
});

test("exec of a command that exits 0 with no output answers 0 and two empty streams", async () => {
	const { vendor, provider } = await setup();
	const id = await sandbox(provider);
	const proc = await provider.host.exec(id, ["true"], CTX);
	await proc.end();
	const { stdout, stderr, code } = await finish(proc);
	assert.deepEqual([stdout.length, stderr.length, code], [0, 0, 0]);
	assert.equal(vendor.named("disconnect").length, 1);
});

test("exec's stdin carries binary bytes as written, and end closes it", async () => {
	const { provider } = await setup();
	const id = await sandbox(provider);
	const proc = await provider.host.exec(id, ["cat"], CTX);
	const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
	await proc.write(new Uint8Array(bytes.subarray(0, 100)));
	await proc.write(new Uint8Array(bytes.subarray(100)));
	await proc.end();
	const { stdout, code } = await finish(proc);
	assert.deepEqual(stdout, bytes, "every byte 0-255, in order");
	assert.equal(code, 0);
});

test("kill before the marks: the process ends in the sandbox, its streams end, it answers -1, and it is never let go of", async () => {
	const { vendor, provider } = await setup();
	const id = await sandbox(provider);
	const proc = await provider.host.exec(id, ["sh", "-c", "printf partial; sleep 30"], CTX);
	const started = Date.now();
	const chunks = [];
	const reading = (async () => {
		for await (const chunk of proc.stdout) chunks.push(Buffer.from(chunk));
	})();
	while (Buffer.concat(chunks).length === 0 && Date.now() - started < 5_000) await new Promise((done) => setTimeout(done, 10));
	await proc.kill();
	const [code] = await Promise.all([proc.wait(), reading]);
	assert.ok(Date.now() - started < 5_000, "it ended at once");
	assert.equal(code, -1, "killed: no exit code of its own");
	assert.equal(Buffer.concat(chunks).toString(), "partial", "what it wrote before the kill, and no mark");
	assert.equal(vendor.named("kill").length, 1, "the SDK's kill was called");
	assert.deepEqual(vendor.named("disconnect"), [], "never let go of: it was killed");
	assert.deepEqual(vendor.named("exit"), [], "no shell ran on to its grace");
});

test("a process that ends with no marks (killed inside the sandbox) answers by wait: -1, never let go of", async () => {
	const { vendor, provider } = await setup();
	const id = await sandbox(provider);
	const proc = await provider.host.exec(id, ["sh", "-c", "printf before; kill -9 $$"], CTX);
	await proc.end();
	const { stdout, code } = await finish(proc);
	assert.equal(stdout.toString(), "before");
	assert.equal(code, -1);
	assert.deepEqual(vendor.named("disconnect"), []);
	assert.deepEqual(vendor.named("kill"), [], "the host killed nothing");
});

const OWNER = { agent: "a1", server: "here", idleTtlMs: 7 * 86_400_000 };
const OWNED = { image: IMAGE, network: "none", owner: OWNER, labels: runLabels(RUN, 1, OWNER.server, 10) };

test("Archil pauses an agent's computer at its backstop and deletes a run's, with no idle timer on either", async () => {
	const { vendor, provider } = await setup({}, QUIET);
	const run = made(await create(provider, SPEC));
	const own = made(await create(provider, OWNED));
	assert.deepEqual(vendor.named("create").map(([, request]) => [request.onTimeout, request.maxTtlSeconds, request.idleTtlSeconds]), [["delete", 86400, 0], ["pause", 86400, 0]]);
	const [info] = made(await provider.list(ownerFilter(OWNER)));
	assert.equal(info.ref.id, own.id);
	assert.equal(info.deadline, undefined);
	assert.deepEqual(info.owner, OWNER);
	assert.equal(info.labels["agentrun.idle-ttl-ms"], String(OWNER.idleTtlMs));
	assert.equal((await provider.attach(run, { claim: { run: RUN, epoch: 2 } })).error.code, "refused");
	assert.equal((await provider.release(run, "delete", { claim: { run: RUN, epoch: 1 } })).error.code, "refused");
	assert.equal(vendor.records.get(run.id).status, "running");
	made(await provider.release(run, "delete"));
	made(await provider.release(own, "delete"));
});

test("attach to an agent's computer the vendor is still deleting answers a confirmed deletion; one that failed does not", async () => {
	const { provider } = await setup({}, QUIET);
	const ref = made(await create(provider, OWNED));
	const get = provider.host.get.bind(provider.host);
	for (const [why, goneReason, standing] of [[undefined, "provider_deleted", undefined], ["the vendor's words", undefined, "failed"]]) {
		provider.host.get = async (...asked) => ({ ...(await get(...asked)), state: "gone", ...(why ? { why } : {}) });
		const { error } = await provider.attach({ id: ref.id }, { claim: { run: "next", epoch: 2 } });
		assert.deepEqual([error?.code, error?.goneReason, error?.standing], ["gone", goneReason, standing]);
	}
	provider.host.get = get;
	made(await provider.release(ref, "delete"));
});

test("detach pauses once and a later claim resumes the same sandbox past its old backstop, with time to run again", async (t) => {
	const { vendor, provider } = await setup({}, QUIET);
	const ref = made(await create(provider, OWNED));
	made(await provider.release(ref, "detach"));
	const [info] = made(await provider.list(ownerFilter(OWNER)));
	assert.ok(info.detachedAt instanceof Date);
	assert.equal(info.state, "stopped");
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 2 * 86_400_000 });
	made(await provider.release(ref, "detach"));
	assert.deepEqual(made(await provider.list(ownerFilter(OWNER)))[0].detachedAt, info.detachedAt);
	assert.deepEqual(vendor.named("pause"), [["pause", ref.id]]);
	assert.deepEqual(vendor.named("delete"), []);
	assert.ok(Date.parse(vendor.machineOf(ref.id).init.deadline) > Date.now(), "init outlives the pause");
	const back = made(await provider.attach({ labels: ownerFilter(OWNER) }, { claim: { run: "next", epoch: 1 } }));
	t.mock.timers.reset();
	assert.equal(back.id, ref.id);
	assert.deepEqual(back.spec.owner, OWNER);
	assert.equal(back.spec.deadline, undefined);
	assert.deepEqual(vendor.named("resume"), [["resume", ref.id]]);
	assert.deepEqual(vendor.named("setTimeout"), [["setTimeout", ref.id, { timeoutSeconds: 86400, idleTtlSeconds: 0 }]]);
	assert.deepEqual(made(await provider.list(runLabels(RUN, 1))), []);
	const [held] = made(await provider.list(runLabels("next", 1)));
	assert.equal(held.labels["agentrun.run.start"], undefined);
	assert.equal(held.detachedAt, undefined);
	made(await provider.release(ref, "delete"));
});

test("two providers share the claim: a busy attach, a higher epoch and a different start each fence the earlier delete", async () => {
	const { orgoMemoryLedger } = await import("../dist/orgo-names.js");
	const ledger = orgoMemoryLedger();
	const { vendor, provider } = await setup({ ledger }, QUIET);
	const { ArchilProvider } = await load();
	const next = new ArchilProvider({ apiKey: KEY, region: REGION, Archil: vendor.Archil, ledger, daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	const first = { run: RUN, epoch: 1, start: 10 };
	const second = { ...first, epoch: 2 };
	const later = { ...first, start: 20 };
	const ref = made(await create(provider, OWNED));
	made(await provider.release(ref, "detach"));
	const resume = next.host.resume.bind(next.host);
	next.host.resume = async (...args) => {
		assert.match((await provider.release(ref, "delete", { claim: second })).error.message, /busy/);
		return resume(...args);
	};
	made(await next.attach(ref, { claim: second }));
	assert.match((await provider.release(ref, "delete", { claim: first })).error.message, /fenced/);
	assert.match((await provider.attach(ref, { claim: first })).error.message, /fenced/);
	made(await next.attach(ref, { claim: later }));
	assert.match((await provider.release(ref, "delete", { claim: first })).error.message, /fenced/);
	assert.deepEqual(vendor.named("delete"), []);
	assert.equal(made(await provider.list(runLabels(RUN, 1, OWNER.server, 20)))[0].ref.id, ref.id);
	made(await next.release(ref, "delete", { claim: later }));
	assert.deepEqual(vendor.named("delete"), [["delete", ref.id]]);
	assert.equal(ledger.get(ref.id), undefined);
});

test("a retry of create never takes the computer back from a later claim", async () => {
	const { vendor, provider } = await setup({}, QUIET);
	const request = { requestId: "first" };
	const ref = made(await provider.create(OWNED, request));
	assert.equal(made(await provider.create(OWNED, request)).id, ref.id);
	made(await provider.attach(ref, { claim: { run: RUN, epoch: 2, start: 10 } }));
	assert.equal((await provider.create(OWNED, request)).error?.code, "exists");
	assert.equal(vendor.named("create").length, 1);
	assert.equal(made(await provider.list(runLabels(RUN, 2)))[0].ref.id, ref.id);
	made(await provider.release(ref, "delete"));
});

test("a failed backstop change puts the computer back to sleep and keeps its detach time", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
	const { vendor, provider } = await setup({ maxLifetimeMs: 600_000 }, QUIET);
	const ref = made(await create(provider, OWNED));
	made(await provider.release(ref, "detach"));
	const [first] = made(await provider.list(ownerFilter(OWNER)));
	const rec = vendor.records.get(ref.id);
	rec.timeoutError = new Error("could not set timeout");
	const claim = { run: RUN, epoch: 2 };
	const failed = await provider.attach(ref, { claim });
	assert.equal(failed.error?.vendor, "archil");
	assert.match(failed.error.message, /could not set timeout/);
	assert.equal(rec.status, "paused");
	assert.deepEqual(made(await provider.list(ownerFilter(OWNER)))[0].detachedAt, first.detachedAt);
	delete rec.timeoutError;
	made(await provider.attach(ref, { claim }));
	t.mock.timers.reset();
	assert.equal(vendor.named("setTimeout").at(-1)[2].timeoutSeconds, 900, "the provider's cap plus its five minute margin");
	made(await provider.release(ref, "delete"));
});

test("a failed network check ends an agent's computer before any claim can detach it", async () => {
	const { provider, vendor } = await setup({}, { host: { box: { tripwire: "error" } } });
	const result = await create(provider, OWNED);
	assert.match(result.error?.message ?? "", /tripwire/);
	assert.equal(vendor.named("delete").length, 1);
	assert.deepEqual(made(await provider.list(ownerFilter(OWNER))), []);
});

test("a takeover detaches the agent's computer and the janitor counts its idle time from there", async () => {
	const { releaseOlder, sweep } = await import("../dist/janitor.js");
	const { provider, vendor } = await setup({}, QUIET);
	const ref = made(await create(provider, OWNED));
	made(await provider.attach(ref, { claim: { run: "next", epoch: 2, start: 20 } }));
	const older = made(await releaseOlder(provider, "next", 3, { serverId: OWNER.server }));
	assert.deepEqual(older.released, []);
	assert.deepEqual(older.detached.map(({ id }) => id), [ref.id]);
	const [info] = made(await provider.list(ownerFilter(OWNER)));
	const expires = info.detachedAt.getTime() + OWNER.idleTtlMs;
	assert.equal(made(await sweep(provider, { now: new Date(expires - 1) })).kept, 1);
	assert.equal(vendor.records.get(ref.id).status, "paused");
	assert.deepEqual(made(await sweep(provider, { now: new Date(expires) })).deleted, [ref.name]);
});

test("without the ledger entry a sandbox still lists by owner and its first claim never gets it back", async () => {
	const { orgoMemoryLedger } = await import("../dist/orgo-names.js");
	const ledger = orgoMemoryLedger();
	const { vendor, provider } = await setup({ ledger }, QUIET);
	const ref = made(await create(provider, OWNED));
	made(await provider.release(ref, "detach"));
	ledger.remove(ref.id);
	const claim = { run: RUN, epoch: 1, start: 10 };
	assert.equal(made(await provider.list(ownerFilter(OWNER)))[0].ref.id, ref.id);
	assert.deepEqual(made(await provider.list(runLabels(RUN, 1))), []);
	assert.match((await provider.attach(ref, { claim })).error.message, /ledger/);
	assert.match((await provider.release(ref, "delete", { claim })).error.message, /ledger/);
	assert.equal(vendor.records.get(ref.id).status, "paused");
	made(await provider.release(ref, "delete"));
});

test("an owner comes from the spec alone and keeps no run's mount", async () => {
	const { vendor, provider } = await setup();
	assert.deepEqual(provider.check(OWNED), []);
	assert.ok(provider.check({ ...SPEC, labels: ownerFilter(OWNER) }).some(({ field }) => field === "labels"));
	assert.ok(provider.check({ ...OWNED, mount: ARCHIL_MOUNT }).some(({ field }) => field === "mount"));
	assert.ok(provider.check({ ...OWNED, owner: {} }).some(({ field }) => field === "owner"));
	assert.deepEqual(vendorCalls(vendor), []);
});

const SHARED = { kind: "archil", shared: true, disk: DISK, region: REGION, token: TOKEN, cwd: "agents/a1" };
const sharedSpec = () => archilSpec({ mount: SHARED });

/** The helper and sandbox calls in the order the SDK received them. */
function sharedReleaseSteps(vendor) {
	return vendor.calls.flatMap(([name, , , options]) => {
		if (name === "run" && options.env.AGENTRUN_ARGV_1 === "checkin") return [`checkin ${options.env.AGENTRUN_ARGV_2}`];
		return ["pause", "stop", "delete"].includes(name) ? [name] : [];
	});
}

async function remount(provider, ref) {
	const { rootOf } = await import("../dist/hosted/process.js");
	const { archilMount } = await import("../dist/mount-archil.js");
	made(await archilMount({
		root: rootOf(provider.host, ref.id, ref.name), self: ref, mount: SHARED, remount: true,
		timeoutMs: TIMEOUTS.mountMs, releaseOlder: () => assert.fail("a shared mount takes no folder over"),
	}));
}

test("Archil refuses a shared disk without the option before any vendor call and still takes an exclusive folder", async () => {
	const { vendor, provider } = await setup();
	assert.ok(provider.check(sharedSpec()).some(({ field, message }) => field === "mount" && message.includes("sharedMount")));
	assert.equal((await create(provider, sharedSpec())).error.code, "refused");
	assert.deepEqual(provider.check(archilSpec()), []);
	assert.deepEqual(vendorCalls(vendor), []);
});

test("Archil shares before init, reads the disk back, checks both sides of a command and checks in before deletion", async () => {
	let drop = false;
	const { vendor, provider } = await setup({ sharedMount: true }, { host: {
		...QUIET.host, onStep(method, machine) { if (drop && method === "exec.run") machine.box.mounted = undefined; },
	} });
	const ref = made(await create(provider, sharedSpec()));
	const { fake } = vendor;
	const [[, request]] = vendor.named("create");
	assert.equal(request.network, undefined, "the root helper can reach the disk");
	assert.equal("mounts" in request, false);
	noToken(request, "create");
	const steps = fake.events.map(({ what }) => what).filter(what => ["run share", "run serve", "run start"].includes(what));
	assert.deepEqual(steps, ["run share", "run serve", "run start"]);
	const shares = () => fake.rootRuns.filter(({ verb }) => verb === "share");
	assert.deepEqual(shares()[0].argv.slice(1), ["share", DISK, REGION, SHARED.cwd]);
	assert.equal(shares()[0].stdin, TOKEN + "\n");
	const [info] = made(await provider.list(sharedSpec().labels));
	assert.deepEqual(info.mount, { kind: "archil", shared: true, disk: DISK, region: REGION, cwd: SHARED.cwd, exclusive: false, epoch: 1 });
	const attached = made(await provider.attach({ id: ref.id }));
	assert.deepEqual(attached.spec.mount, info.mount);
	noToken([info, attached], "read-back");
	const first = made(await provider.connect(ref));
	const run = conn => conn.client.call("exec.run", { argv: ["pwd"] });
	const commands = () => fake.requests.filter(r => r.params.argv?.[0] === "pwd");
	const before = fake.syncs.length;
	made(await run(first));
	assert.equal(commands().at(-1).params.cwd, "/workspace/agents/a1");
	assert.ok(fake.syncs.length > before);
	drop = true;
	const lost = await run(first);
	assert.equal(lost.error.code, "stale");
	assert.match(lost.error.message, /may be missing/);
	await first.close();
	drop = false;
	assert.equal((await provider.attach({ id: ref.id })).error.code, "stale");
	const fresh = made(await provider.connect(ref));
	const count = commands().length;
	assert.equal((await run(fresh)).error.code, "stale");
	assert.equal((await fresh.client.call("process.start", { argv: ["pwd"] })).error.code, "stale");
	assert.equal(commands().length, count, "no command started without the disk");
	await remount(provider, ref);
	assert.deepEqual(shares()[1].argv.slice(1), ["share", DISK, REGION, SHARED.cwd, "restart"]);
	made(await run(fresh));
	assert.equal(commands().at(-1).params.cwd, "/workspace/agents/a1");
	await fresh.close();
	made(await provider.release(ref, "delete"));
	assert.deepEqual(sharedReleaseSteps(vendor), ["checkin end", "stop", "delete"]);
	assert.equal(vendor.machineOf(ref.id).box.mounted, undefined);
	assert.equal(vendor.records.get(ref.id).status, "deleted");
});

test("Archil lets the shared disk go before pause and commands after wake are stale until remount", async () => {
	const { vendor, provider } = await setup({ sharedMount: true }, QUIET);
	const ref = made(await create(provider, sharedSpec()));
	await made(await provider.connect(ref)).close();
	made(await provider.release(ref, "stop"));
	assert.deepEqual(sharedReleaseSteps(vendor), ["checkin end", "pause"]);
	assert.equal(vendor.machineOf(ref.id).box.mounted, undefined);
	assert.equal(vendor.records.get(ref.id).status, "paused");
	assert.equal((await provider.attach({ id: ref.id })).error.code, "stale");
	assert.deepEqual(vendor.named("resume"), [["resume", ref.id]]);
	const conn = made(await provider.connect(ref));
	const run = () => conn.client.call("exec.run", { argv: ["pwd"] });
	assert.equal((await run()).error.code, "stale");
	assert.equal(vendor.fake.requests.some(r => r.params.argv?.[0] === "pwd"), false);
	await remount(provider, ref);
	made(await run());
	await conn.close();
	made(await provider.release(ref, "delete"));
});

test("Archil stays awake with the shared disk and its deadline when checkin refuses a running command", async () => {
	const started = Promise.withResolvers();
	const finish = Promise.withResolvers();
	let busy = false;
	const { vendor, provider } = await setup({ sharedMount: true }, { host: {
		...QUIET.host,
		onStep(method) {
			if (busy && method === "exec.run") {
				started.resolve();
				return finish.promise;
			}
		},
		archil: { checkin: () => busy ? { exitCode: 4, output: "busy" } : { exitCode: 0, output: "" } },
	} });
	const ref = made(await create(provider, sharedSpec()));
	const machine = vendor.machineOf(ref.id);
	const deadline = machine.init.deadline;
	const conn = made(await provider.connect(ref));
	busy = true;
	const command = conn.client.call("exec.run", { argv: ["pwd"] });
	await Promise.race([started.promise, command.then(() => assert.fail("command ended before checkin"))]);
	const refused = await provider.release(ref, "stop");
	assert.match(refused.error.message, /busy/);
	assert.deepEqual(sharedReleaseSteps(vendor), ["checkin end"]);
	assert.equal(vendor.records.get(ref.id).status, "running");
	assert.equal(machine.init.deadline, deadline);
	assert.equal(machine.box.mounted.disk, DISK);
	busy = false;
	finish.resolve();
	made(await command);
	await conn.close();
	made(await provider.release(ref, "delete"));
});

test("a run's park: release stop pauses an Archil sandbox, its processes and mount kept; attach resumes it and reads it back running with its mount; capabilities say it parks by pause", async () => {
	const { vendor, provider } = await setup({}, QUIET);
	assert.equal(provider.capabilities().parks, "pause", "the provider says a stop parks by pause");
	const computer = made(await create(provider, archilSpec()));
	const first = made(await provider.connect(computer));
	const started = made(await first.client.call("process.start", { argv: ["sleep", "600"] }));
	await first.close();
	made(await provider.release(computer, "stop"));
	assert.deepEqual(vendor.calls.filter(([name, id]) => ["pause", "stop", "delete"].includes(name) && id === computer.id).map(([name]) => name), ["pause"], "stop paused it, and neither stopped nor deleted it");
	assert.equal((await provider.host.get(computer.id, CTX)).state, "stopped", "paused, read as stopped");
	assert.equal((await provider.connect(computer)).ok, false, "no connection while parked");
	const back = made(await provider.attach({ id: computer.id }));
	assert.equal(back.id, computer.id, "the same sandbox");
	assert.equal(back.spec.mount?.kind, "archil", "its mount read back from inside, as at create");
	noToken(back, "the attach's answer");
	assert.deepEqual(vendor.calls.filter(([name, id]) => ["pause", "resume"].includes(name) && id === computer.id).map(([name]) => name), ["pause", "resume"], "attach resumed it");
	const again = made(await provider.connect(computer));
	assert.equal(made(await again.client.call("process.wait", { id: started.id })).running, true, "the process started before the park still runs");
	await again.close();
	made(await provider.release(computer, "delete"));
});

/** The verbs `computer`'s root helper was run with, and what Archil was asked of its sandbox, both in order. */
const letGoSteps = (vendor, computer) => ({
	helper: vendor.fake.rootRuns.filter(({ machine }) => machine === vendor.machineOf(computer.id).id).map(({ verb }) => verb).filter((verb) => ["end-programs", "sync", "checkin"].includes(verb)),
	asked: vendor.calls.filter(([name, id]) => ["resume", "stop", "delete"].includes(name) && id === computer.id).map(([name]) => name),
});

test("a paused Archil sandbox that is deleted runs again first and lets its folder go, before the delete", async () => {
	const { vendor, provider } = await setup({}, QUIET);
	const computer = made(await create(provider, archilSpec()));
	made(await computer.tripwire);
	made(await provider.release(computer, "stop"));
	const held = [];
	vendor.onResume = () => held.push(vendor.machineOf(computer.id).box.mounted !== undefined);
	made(await provider.release(computer, "delete"));
	assert.deepEqual(held, [true], "its mount was still there when it ran again");
	assert.deepEqual(letGoSteps(vendor, computer), { helper: ["end-programs", "sync", "checkin"], asked: ["resume", "stop", "delete"] }, "its programs ended first");
	assert.equal(vendor.machineOf(computer.id).box.mounted, undefined, "the folder let go");
	assert.equal(vendor.records.get(computer.id).status, "deleted");
});

test("a paused Archil sandbox whose programs can't all be ended lets nothing go and is deleted at once, and that is said", async () => {
	const notes = [];
	const { vendor, provider } = await setup({ onNote: ({ note }) => void notes.push(note) }, { host: { ...QUIET.host, archil: { "end-programs": { exitCode: 4, output: "still running: 41" } } } });
	const computer = made(await create(provider, archilSpec()));
	made(await computer.tripwire);
	made(await provider.release(computer, "stop"));
	notes.length = 0;
	made(await provider.release(computer, "delete"));
	assert.deepEqual(letGoSteps(vendor, computer), { helper: ["end-programs"], asked: ["resume", "stop", "delete"] });
	assert.equal(vendor.records.get(computer.id).status, "deleted");
	assert.equal(notes.length, 1, notes.join("\n"));
	assert.match(notes[0], /programs were not all ended .*still running: 41/);
});

test("a paused Archil sandbox whose delete fails after it ran again is deleted by the next release", async () => {
	const { vendor, provider } = await setup({}, QUIET);
	const computer = made(await create(provider, archilSpec()));
	made(await computer.tripwire);
	made(await provider.release(computer, "stop"));
	vendor.fail("stop", { status: 503 });
	const first = await provider.release(computer, "delete");
	assert.equal(first.ok, false);
	assert.equal(vendor.records.get(computer.id).status, "running", "awake where it slept");
	assert.deepEqual(letGoSteps(vendor, computer).helper, ["end-programs", "sync", "checkin"], "with no program of the run's, and its folder let go");
	made(await provider.release(computer, "delete"));
	assert.equal(vendor.records.get(computer.id).status, "deleted");
	assert.deepEqual(letGoSteps(vendor, computer).asked.filter((asked) => asked === "resume"), ["resume"], "run again once");
});

test("a paused sandbox with a synced folder is deleted as it is, never run again", async () => {
	const { vendor, provider } = await setup({}, QUIET);
	const computer = made(await create(provider, archilSpec({ mount: { kind: "sync" } })));
	made(await computer.tripwire);
	made(await provider.release(computer, "stop"));
	made(await provider.release(computer, "delete"));
	assert.deepEqual(letGoSteps(vendor, computer), { helper: [], asked: ["stop", "delete"] });
});

test("a paused Archil sandbox that does not run again is deleted after 30 s all the same, and what its folder's let-go lacked is said", async (t) => {
	const notes = [];
	const { vendor, provider } = await setup({ onNote: ({ note }) => void notes.push(note) }, QUIET);
	const computer = made(await create(provider, archilSpec()));
	made(await computer.tripwire);
	made(await provider.release(computer, "stop"));
	notes.length = 0;
	// The provider's own bounds are seconds here, so only the 30 s bound is made to pass at once.
	const real = globalThis.setTimeout;
	t.mock.method(globalThis, "setTimeout", (run, ms, ...rest) => real(run, ms === 30_000 ? 50 : ms, ...rest));
	let wake;
	vendor.slowResume = new Promise((done) => (wake = done));
	made(await provider.release(computer, "delete"));
	assert.equal(vendor.records.get(computer.id).status, "deleted");
	assert.deepEqual(letGoSteps(vendor, computer).helper, [], "nothing let go");
	assert.equal(notes.length, 1, notes.join("\n"));
	assert.match(notes[0], /was deleted, and .*not let go within 30 s/);
	wake();
});

test("a pause that outlasts its request is read again and counts as parked; attach during it says so, waits, and resumes the same sandbox", async () => {
	const { vendor, provider } = await setup({ timeouts: { requestMs: 300, pollMs: 10 } }, QUIET);
	const computer = made(await create(provider, archilSpec()));
	vendor.holdPauses = true;
	made(await provider.release(computer, "stop"));
	assert.equal(vendor.records.get(computer.id).status, "pausing", "the pause goes on past the request");
	const said = [];
	const reads = [];
	const back = provider.attach({ id: computer.id }, { onParking: () => said.push(vendor.records.get(computer.id).status), onParkingRead: (last) => reads.push(last) });
	await delay(400);
	assert.deepEqual(vendor.named("resume"), [], "no resume while it is being paused");
	assert.ok(reads.length > 0 && reads.every((last) => last === "pausing"), `each read that did not end the wait is told: ${reads}`);
	vendor.endPause(computer.id);
	assert.equal(made(await back).id, computer.id);
	assert.equal(reads.at(-1), "paused", "the read that ends the wait is told too");
	assert.deepEqual(said, ["pausing"]);
	assert.equal(vendor.records.get(computer.id).status, "running");
	made(await provider.release(computer, "delete"));
});

test("a read that fails while a pause goes on is told by its code, and the wait goes on", async () => {
	const { vendor, provider } = await setup({ timeouts: { requestMs: 300, pollMs: 10 } }, QUIET);
	const computer = made(await create(provider, archilSpec()));
	vendor.holdPauses = true;
	made(await provider.release(computer, "stop"));
	const reads = [];
	// The first read finds the pause; the next two fail.
	vendor.fail("get", { status: 503, times: 2, after: 1 });
	const back = provider.attach({ id: computer.id }, { onParkingRead: (last) => reads.push(last) });
	for (const until = Date.now() + 20_000; !reads.includes("pausing") && Date.now() < until; ) await delay(20);
	vendor.endPause(computer.id);
	assert.equal(made(await back).id, computer.id);
	assert.deepEqual([...new Set(reads)], ["limit", "pausing", "paused"], "the failed reads by their code alone, then the pause again, then its end");
	made(await provider.release(computer, "delete"));
});

test("attach that waited for a pause asks before it touches the sandbox: one another claim took meanwhile is sent nothing", async () => {
	const { vendor, provider } = await setup({ timeouts: { requestMs: 300, pollMs: 10 } }, QUIET);
	const computer = made(await create(provider, archilSpec()));
	vendor.holdPauses = true;
	made(await provider.release(computer, "stop"));
	const asked = [];
	const back = provider.attach({ id: computer.id }, { onWake: async () => (asked.push(vendor.records.get(computer.id).status), false) });
	await delay(100);
	assert.deepEqual(asked, [], "not asked while it is being paused");
	const opened = vendor.rootRuns?.length;
	vendor.endPause(computer.id);
	const answer = await back;
	assert.deepEqual([answer.ok, answer.error?.code], [false, "aborted"]);
	assert.deepEqual(asked, ["paused"]);
	assert.deepEqual([vendor.named("resume"), vendor.rootRuns?.length, vendor.records.get(computer.id).status], [[], opened, "paused"]);
	// One already paused is resumed at once: there was no wait, so nothing is asked.
	assert.equal(made(await provider.attach({ id: computer.id }, { onWake: async () => (asked.push("again"), false) })).id, computer.id);
	assert.equal(asked.length, 1);
	made(await provider.release(computer, "delete"));
});

test("a sandbox still being paused is neither stopped nor deleted: the delete fails as parking, and takes once the pause ends", async () => {
	const { vendor, provider } = await setup({ timeouts: { requestMs: 300, pollMs: 10 } }, QUIET);
	const computer = made(await create(provider, archilSpec()));
	vendor.holdPauses = true;
	made(await provider.release(computer, "stop"));
	const refused = await provider.release(computer, "delete");
	assert.deepEqual([refused.ok, refused.error?.parking], [false, true], refused.error?.message);
	assert.deepEqual([...vendor.named("stop"), ...vendor.named("delete")], [], "nothing asked of it that Archil refuses");
	vendor.endPause(computer.id);
	made(await provider.release(computer, "delete"));
	assert.equal(vendor.records.get(computer.id).status, "deleted");
});

test("a pause that outlasts attach's wait fails as parking, and a new claim's release of older computers leaves it for the janitor when asked to", async () => {
	const { vendor, provider } = await setup({ timeouts: { requestMs: 300, pollMs: 10, parkedMs: 200 } }, QUIET);
	const computer = made(await create(provider, { ...archilSpec(), labels: runLabels(RUN, 1) }));
	vendor.holdPauses = true;
	made(await provider.release(computer, "stop"));
	const late = await provider.attach({ id: computer.id });
	assert.deepEqual([late.ok, late.error?.parking], [false, true], late.error?.message);
	const failed = await releaseOlder(provider, RUN, 2);
	assert.equal(failed.ok, false, "a caller that asks nothing is told it is still there");
	const left = made(await releaseOlder(provider, RUN, 2, { leaveParking: true }));
	assert.deepEqual([left.released, left.parking.map((ref) => ref.id)], [[], [computer.id]]);
	assert.equal(vendor.records.get(computer.id).status, "pausing");
	vendor.endPause(computer.id);
});

test("a paused Archil sandbox past its deadline is not resumed by attach: refused, and left as it is for the janitor", async (t) => {
	const { vendor, provider } = await setup({}, QUIET);
	const computer = made(await create(provider, archilSpec()));
	made(await provider.release(computer, "stop"));
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() + SPEC.lifetimeMs + 60_000 });
	const refused = await provider.attach({ id: computer.id });
	t.mock.timers.reset();
	assert.equal(refused.ok, false, "refused");
	assert.match(refused.error.message, /deadline/);
	assert.deepEqual(vendor.calls.filter(([name, id]) => ["resume"].includes(name) && id === computer.id), [], "never resumed");
	made(await provider.release(computer, "delete"));
});

test("a stopped Archil sandbox (stopped, not paused: its processes and mount are gone) is gone to attach, so a run's claim takes it as lost; nothing resumes or deletes it", async () => {
	const { vendor, provider } = await setup({}, QUIET);
	const computer = made(await create(provider, archilSpec()));
	await vendorStop(vendor, computer.id);
	const gone = await provider.attach({ id: computer.id });
	assert.equal(gone.ok, false);
	assert.equal(gone.error.code, "gone", "gone, as serve's lost-sandbox rule reads it, never refused");
	assert.match(gone.error.message, /is stopped/);
	assert.deepEqual(vendor.calls.filter(([name, id]) => ["resume", "delete"].includes(name) && id === computer.id), [], "nothing resumed or deleted it");
	made(await provider.release(computer, "delete"));
});

test("a live connection to an Archil sandbox its vendor stops mid-run: the next call answers gone, and attach of it answers gone, so the run's claim starts a new one", async () => {
	const { vendor, provider } = await setup({}, QUIET);
	const computer = made(await create(provider, archilSpec()));
	const live = made(await provider.connect(computer));
	await vendorStop(vendor, computer.id);
	const call = await live.client.call("exec.run", { argv: ["true"] });
	assert.equal(call.ok, false, "the call fails");
	assert.equal(call.error.code, "gone");
	const read = await provider.attach({ id: computer.id });
	assert.equal(read.ok, false);
	assert.equal(read.error.code, "gone");
	await live.close();
	made(await provider.release(computer, "delete"));
});

test("delete stops a running sandbox before it deletes it, and one Archil no longer has is deleted already", async () => {
	const { vendor, provider } = await setup();
	const id = await sandbox(provider);
	await provider.host.delete(id, CTX);
	assert.deepEqual(
		vendor.calls.filter(([name, of]) => ["stop", "delete"].includes(name) && of === id).map(([name]) => name),
		["stop", "delete"],
	);
	assert.equal(await provider.host.get(id, CTX), undefined, "deleted reads as none");
	await provider.host.delete(id, CTX);
	await provider.host.delete("6f1c2a3b-0000-4000-8000-0000000000ff", CTX);
});

test("a sandbox gone between delete's read and its calls is deleted already: Archil's 404 on stop or delete is done", async () => {
	const { vendor, provider } = await setup();
	const id = await sandbox(provider);
	// Another delete takes it as this one's stop goes out: stop and delete each answer 404.
	const push = vendor.calls.push.bind(vendor.calls);
	vendor.calls.push = (...entries) => {
		const length = push(...entries);
		if (entries.some(([name, of]) => name === "stop" && of === id)) vendor.records.get(id).status = "deleted";
		return length;
	};
	await provider.host.delete(id, CTX);
	assert.deepEqual(
		vendor.calls.filter(([name, of]) => ["stop", "delete"].includes(name) && of === id).map(([name]) => name),
		["stop", "delete"],
		"both went out, and each 404 read as done",
	);
	assert.equal(await provider.host.get(id, CTX), undefined);
});

test("the leftover sweep lists every sandbox and keeps only ours, by name prefix and labels; it deletes them, and leaves others' alone", async () => {
	const run = { "agentrun.conformance": "0123456789ab" };
	const others = [
		{ name: "computer-aaaaaaaaaaaa", labels: { "agentrun.computer": "1" } },
		{ name: "someone-else", labels: { ...run, "agentrun.computer": "1" } },
		{ name: "computer-bbbbbbbbbbbb", labels: { ...run }, status: "paused" },
	];
	const { vendor, provider } = await setup({}, { others });
	const ours = made(await create(provider, { ...SPEC, labels: run }));
	const theirs = [...vendor.records.values()].filter((rec) => rec.id !== ours.id).map((rec) => rec.id);
	const listed = made(await provider.list(run));
	assert.deepEqual(listed.map((info) => info.ref.id), [ours.id], "ours alone, by the adapter's listing");
	for (const [, options] of vendor.named("list")) assert.deepEqual(options, {}, "the listing asks Archil for every sandbox: no filter of Archil's is relied on");
	// The module's sweep (what its archil.leftovers case calls) finds the same by the run's labels,
	// as the caller gives them: the host keeps them packed.
	const { leftovers, sweepLeftovers } = await sandboxModule();
	assert.deepEqual((await leftovers(provider.host, run, CTX)).map(({ id }) => id), [ours.id], "the module's leftovers, by the run's labels");
	const swept = await sweepLeftovers(provider.host, run, CTX);
	assert.deepEqual(swept, [ours.id]);
	assert.equal(vendor.records.get(ours.id).status, "deleted");
	for (const id of theirs) {
		assert.notEqual(vendor.records.get(id).status, "deleted", `${vendor.records.get(id).name} is left`);
		assert.deepEqual(vendor.calls.filter(([name, of]) => ["stop", "delete", "pause"].includes(name) && of === id), [], `nothing was called on ${vendor.records.get(id).name}`);
	}
});

test("network none sets Archil's egress deny at create, a second layer under init's; open and a list leave Archil's default", async () => {
	for (const [network, want] of [
		["none", { egress: { default: "deny" } }],
		["open", undefined],
		[{ allow: ["example.com"] }, undefined],
	]) {
		const { vendor, provider } = await setup();
		made(await create(provider, { ...SPEC, network }));
		const [[, request]] = vendor.named("create");
		assert.deepEqual(request.network, want, JSON.stringify(network));
	}
});

test("a size within Archil's bounds goes to create; one outside 1-32 vCPU or 256-65536 MiB is refused in words, with no call", async () => {
	const { vendor, provider } = await setup();
	for (const [field, value] of [
		["cpus", 0],
		["cpus", 33],
		["cpus", 1.5],
		["memoryMb", 255],
		["memoryMb", 65_537],
		["memoryMb", 1000.5],
	]) {
		const refusals = provider.check({ ...SPEC, [field]: value });
		assert.ok(
			refusals.some((r) => r.field === field && (field === "cpus" ? /1 to 32 vCPU/ : /256 to 65536 MiB/).test(r.message)),
			`${field} ${value}: ${JSON.stringify(refusals)}`,
		);
		const result = await create(provider, { ...SPEC, [field]: value });
		assert.equal(result.ok, false);
	}
	assert.deepEqual(vendorCalls(vendor), [], "no call reached Archil");
	assert.deepEqual(provider.check({ ...SPEC, cpus: 32, memoryMb: 65_536 }), []);
	assert.deepEqual(provider.check({ ...SPEC, cpus: 1, memoryMb: 256 }), []);
	const computer = made(await create(provider, { ...SPEC, cpus: 2, memoryMb: 4096 }));
	const [[, request]] = vendor.named("create");
	assert.equal(request.vcpuCount, 2);
	assert.equal(request.memSizeMiB, 4096);
	assert.deepEqual(computer.resources, { cpus: 2, memoryMb: 4096 }, "the size Archil answers, which its time is priced by");
});

test("Archil's states read as the adapter's: pending starting, paused and stopped stopped, failed gone with Archil's words, deleted none", async () => {
	const { vendor, provider } = await setup();
	const id = await sandbox(provider);
	const rec = vendor.records.get(id);
	for (const [status, state] of [
		["pending", "starting"],
		["running", "running"],
		["pausing", "stopped"],
		["paused", "stopped"],
		["stopping", "stopped"],
		["stopped", "stopped"],
		["exited", "gone"],
		["failed", "gone"],
		["deleting", "gone"],
	]) {
		rec.status = status;
		assert.equal((await provider.host.get(id, CTX)).state, state, status);
	}
	rec.status = "failed";
	rec.exitReason = "the root disk failed to mount";
	assert.equal((await provider.host.get(id, CTX)).why, "the root disk failed to mount");
	rec.status = "deleted";
	assert.equal(await provider.host.get(id, CTX), undefined);
});

const DISK_SETTINGS = {
	COMPUTER_ARCHIL_DISK: DISK, COMPUTER_ARCHIL_REGION: REGION, COMPUTER_ARCHIL_TOKEN: TOKEN,
	COMPUTER_ARCHIL_API_KEY: KEY, COMPUTER_ARCHIL_S3_URL: "https://s3.us-east-1.aws.example.archil.com",
};

test("the conformance CLI runs the shared disk case in the mount group for --provider archil", async () => {
	const { main } = await import("../dist/conformance/cli.js");
	const vendor = fakeArchil(QUIET);
	test.after(() => vendor.cleanup());
	const objects = fakeObjects();
	const providerOptions = {
		env: { ...DISK_SETTINGS, AGENTRUN_COMPUTER_LIVE_ARCHIL: "1" }, Archil: vendor.Archil,
		archil: { objects }, daemonPath: DAEMON_PATH, timeouts: TIMEOUTS,
	};
	let text = "";
	const stdout = { write: (chunk, done) => ((text += chunk), done?.(), true) };
	const code = await main(["--provider", "archil", "--only", "mount.archil-shared", "--json"], { stdout, providerOptions });
	assert.equal(code, 3, "a mount case alone is a partial run");
	const report = JSON.parse(text);
	assert.deepEqual(report.results.map(({ id, group, status }) => [id, group, status]), [["mount.archil-shared", "mount", "pass"]]);
	assert.equal(vendor.fake.requests.some(r => r.method === "exec.run" && r.params.cwd === "/workspace/agents/conformance-shared"), true);
	assert.deepEqual(vendor.fake.rootRuns.at(-1).argv.slice(1), ["checkin", "end"]);
	assert.equal(objects.objects.size, 0);
	noToken(report, "the report");
});

test("the conformance module reads COMPUTER_ARCHIL_* alone after its live switch, and mountFor(\"archil\") gives a fresh run folder on the disk COMPUTER_ARCHIL_* name, with the token, as E2B's module does", async () => {
	const module = await sandboxModule();
	const { ENV, settingsFromEnv, createProvider, createHost, mountFor, cases } = module;
	assert.equal(ENV.live, "AGENTRUN_COMPUTER_LIVE_ARCHIL");
	assert.throws(() => settingsFromEnv({ ARCHIL_API_KEY: KEY }), (error) => /set COMPUTER_ARCHIL_API_KEY/.test(error.message) && !error.message.includes(KEY));
	assert.throws(() => settingsFromEnv({ [ENV.key]: KEY }), /COMPUTER_ARCHIL_REGION/);
	assert.deepEqual(settingsFromEnv({ [ENV.key]: KEY, [ENV.region]: REGION }), { apiKey: KEY, region: REGION });
	const env = { [ENV.key]: KEY, [ENV.region]: REGION };
	const vendor = fakeArchil();
	await assert.rejects(createProvider({ env, Archil: vendor.Archil }), /set AGENTRUN_COMPUTER_LIVE_ARCHIL=1/);
	assert.equal((await createProvider({ env: { ...env, [ENV.live]: "1" }, Archil: vendor.Archil })).capabilities().maxLifetimeMs, 30 * 60_000);
	assert.equal((await createHost({ env, Archil: vendor.Archil })).descriptor.id, "archil");
	// The mount's settings are the shared ones (conformance/archil.ts ARCHIL_ENV), the key and region among them.
	const settings = DISK_SETTINGS;
	assert.equal(await mountFor("bind", { env: { ...settings, [ENV.live]: "1" } }), undefined);
	assert.equal(await mountFor("disk", { env: { ...settings, [ENV.live]: "1" } }), undefined, "no disk kind");
	assert.equal(await mountFor("archil", { env: {} }), undefined, "nothing named: the Archil mount cases skip");
	await assert.rejects(mountFor("archil", { env: { COMPUTER_ARCHIL_TOKEN: TOKEN } }), (error) => /COMPUTER_ARCHIL_DISK/.test(error.message) && !error.message.includes(TOKEN));
	assert.equal(await mountFor("archil", { env }), undefined, "the module's key and region alone name no mount: the Archil mount cases skip");
	await assert.rejects(mountFor("archil", { env: settings, archil: { objects: fakeObjects() } }), /AGENTRUN_COMPUTER_LIVE_ARCHIL/);
	const objects = fakeObjects();
	const folder = await mountFor("archil", { env: { ...settings, [ENV.live]: "1" }, archil: { objects } });
	assert.deepEqual({ ...folder.mount, folder: undefined }, { ...ARCHIL_MOUNT, folder: undefined });
	assert.match(folder.mount.folder, /^agents\/conformance\/runs\/[A-Za-z0-9][A-Za-z0-9_-]*\/work$/);
	await folder.write("b.txt", Buffer.from("outside\n"));
	assert.equal(Buffer.from(await folder.read("b.txt")).toString("utf8"), "outside\n");
	await folder.close();
	assert.equal(objects.objects.size, 0);
	noToken(objects.calls, "the object API's calls");
	assert.deepEqual(cases.map(({ id }) => id), ["archil.pause-resume", "archil.leftovers", "mount.archil-shared"]);
	vendor.cleanup();
});

test("the conformance CLI runs a module's own cases beside the suite's: --only names one by id", async () => {
	const { main } = await import("../dist/conformance/cli.js");
	let text = "";
	const stdout = { write: (chunk, done) => ((text += chunk), done?.(), true) };
	const code = await main(["--provider", "./fixtures/cases-provider.mjs", "--only", "module.own-case", "--json"], { stdout, cwd: new URL(".", import.meta.url).pathname });
	const report = JSON.parse(text);
	assert.deepEqual(report.results.map(({ id, status, observed }) => [id, status, observed]), [["module.own-case", "pass", ["the module's own case ran"]]]);
	assert.equal(code, 3, "a run of one case leaves Core out: partial");
});

/** The suite's cases of `ids`, each found. */
async function casesOf(ids) {
	const { conformanceCases } = await import("../dist/conformance/index.js");
	const found = conformanceCases.filter((one) => ids.includes(one.id));
	assert.deepEqual(found.map(({ id }) => id).sort(), [...ids].sort(), "the suite holds each case");
	return found;
}

test("on the fake, the module's own cases, the provider group's Core cases, persistence and the undeclared kinds' case pass, and nothing is left", async () => {
	const { conformanceCases, runConformance } = await import("../dist/conformance/index.js");
	const { cases, mountFor } = await sandboxModule();
	const { vendor, provider } = await setup({ sharedMount: true }, QUIET);
	const options = { env: { ...DISK_SETTINGS, AGENTRUN_COMPUTER_LIVE_ARCHIL: "1" }, archil: { objects: fakeObjects() } };
	const core = conformanceCases.filter((one) => one.group === "provider" && one.level === "core" && one.id !== "provider.deadline");
	const more = await casesOf(["mount.undeclared-kind", "provider.persistence"]);
	const report = await runConformance(provider, { image: IMAGE, cases: [...core, ...more, ...cases], mountFor: kind => mountFor(kind, options), caseTimeoutMs: 20_000, cleanupTimeoutMs: 5_000 });
	assert.deepEqual(
		report.results.filter(({ status }) => status !== "pass").map(({ id, status, reason }) => `${id} ${status}: ${reason}`),
		[],
	);
	for (const name of ["provider.owner", "provider.detach", "provider.persistence"]) {
		assert.equal(report.results.find(({ id }) => id === name)?.status, "pass", name);
	}
	assert.deepEqual(report.cleanup.sweep.stillThere, []);
	assert.deepEqual([...vendor.records.values()].filter((rec) => rec.status !== "deleted").map((rec) => rec.name), [], "every sandbox made was deleted");
});

test("server-scoped Archil takeover leaves another server's lower epoch, and one with no server label", async () => {
	const { vendor, provider } = await setup({}, QUIET);
	const here = "0123456789ab";
	const there = "fedcba987654";
	const local = made(await create(provider, { ...SPEC, labels: runLabels(RUN, 1, here) }));
	const foreign = made(await create(provider, { ...SPEC, labels: runLabels(RUN, 1, there) }));
	const legacy = made(await create(provider, { ...SPEC, labels: runLabels(RUN, 1) }));
	const current = made(await create(provider, archilSpec({ labels: runLabels(RUN, 2, here) })));
	assert.equal(vendor.records.get(local.id).status, "deleted");
	assert.equal(vendor.records.get(legacy.id).status, "running");
	assert.equal(vendor.records.get(foreign.id).status, "running");
	made(await provider.release(current, "delete"));
	made(await provider.release(foreign, "delete"));
	made(await provider.release(legacy, "delete"));
});

for (const foreignEpoch of [1, 3]) {
	test(`Archil leaves a folder held by another server at epoch ${foreignEpoch}`, async () => {
		let mounts = 0;
		const mount = () => mounts++ === 0 ? { exitCode: 0, output: "" } : { exitCode: 1, output: `mount failed: ${DISK}:/${FOLDER} has an outstanding delegation` };
		const { vendor, provider } = await setup({}, { host: { ...QUIET.host, archil: { mount } } });
		const here = "0123456789ab";
		const there = "fedcba987654";
		const foreign = made(await create(provider, archilSpec({ labels: runLabels(RUN, foreignEpoch, there) })));
		// Releasing our older computer would force immediately. Without one, the held mount would force on retry.
		if (foreignEpoch === 1) made(await create(provider, { ...SPEC, labels: runLabels(RUN, 1, here) }));
		const result = await create(provider, archilSpec({ labels: runLabels(RUN, 2, here) }));
		assert.equal(vendor.records.get(foreign.id).status, "running");
		assert.equal(vendor.fake.rootRuns.filter(({ verb }) => verb === "revoke").length, 0, "the holder's folder must not be revoked");
		assert.equal(result.error?.code, "refused");
		assert.ok(result.error.message.includes(FOLDER));
		assert.match(result.error.message, /held by another server/);
		assert.ok(!result.error.message.includes(there));
		made(await provider.release(foreign, "delete"));
	});
}

test("Archil leaves a folder held by a computer with no server label: it is not deleted, and its folder is not taken from it", async () => {
	let mounts = 0;
	const mount = () => mounts++ === 0 ? { exitCode: 0, output: "" } : { exitCode: 1, output: `mount failed: ${DISK}:/${FOLDER} has an outstanding delegation` };
	const { vendor, provider } = await setup({}, { host: { ...QUIET.host, archil: { mount } } });
	const unlabelled = made(await create(provider, archilSpec({ labels: runLabels(RUN, 1) })));
	const result = await create(provider, archilSpec({ labels: runLabels(RUN, 2, "0123456789ab") }));
	assert.equal(result.error?.code, "refused");
	assert.match(result.error.message, /so nothing was revoked/);
	assert.equal(vendor.records.get(unlabelled.id).status, "running");
	assert.equal(vendor.fake.rootRuns.filter(({ verb }) => verb === "revoke").length, 0);
	made(await provider.release(unlabelled, "delete"));
});

test("a new claim's computer beside an older one that runs: the older one saves and lets the folder go, is deleted and read gone, and only then is the folder mounted; one the vendor does not end stops the mount", async () => {
	const { vendor, provider } = await setup({ timeouts: { requestMs: 300, pollMs: 10, goneMs: 300 } }, QUIET);
	const older = made(await create(provider, archilSpec()));
	made(await older.tripwire);
	const told = [];
	const next = (epoch) => provider.create(archilSpec({ labels: runLabels(RUN, epoch) }), { requestId: `req-order-${epoch}`, archilForce: { told: (said) => told.push(said) } });
	const statusAtMount = [];
	const runs = vendor.fake.rootRuns;
	const push = runs.push.bind(runs);
	runs.push = (ran) => {
		if (ran.verb === "revoke" || ran.verb === "mount") statusAtMount.push(vendor.records.get(older.id).status);
		return push(ran);
	};
	const current = made(await next(2));
	// One that runs saves through its own daemon (archilRelease), so its helper is asked for the checkin alone.
	assert.deepEqual(letGoSteps(vendor, older), { helper: ["checkin"], asked: ["stop", "delete"] });
	assert.deepEqual(statusAtMount, ["deleted"], "read gone before the one mount");
	assert.deepEqual(told.map(({ pausing, released, mounted }) => [pausing, released.map((ref) => ref.id), mounted]), [[[], [older.id], true]]);
	const before = runs.filter(({ verb }) => verb === "revoke" || verb === "mount").length;
	vendor.holdDeletes = true;
	const stopped = await next(3);
	assert.equal(stopped.ok, false);
	assert.match(stopped.error.message, /nothing was revoked or mounted/);
	assert.equal(runs.filter(({ verb }) => verb === "revoke" || verb === "mount").length, before, "not read gone, so not mounted beside");
	assert.equal(told.length, 1);
	vendor.holdDeletes = false;
	vendor.records.get(current.id).status = "deleted";
});

test("a new claim's computer beside an older one still being paused mounts by force and says which one it was", async () => {
	const { vendor, provider } = await setup({ timeouts: { requestMs: 300, pollMs: 10 } }, QUIET);
	const older = made(await create(provider, archilSpec()));
	vendor.holdPauses = true;
	made(await provider.release(older, "stop"));
	const told = [];
	const current = made(await provider.create(archilSpec({ labels: runLabels(RUN, 2) }), { requestId: "req-beside", archilForce: { held: async () => true, told: (said) => told.push(said) } }));
	assert.deepEqual(told.map(({ pausing, released, held, mounted }) => [pausing.map((ref) => ref.id), released, held, mounted]), [[[older.id], [], true, true]]);
	vendor.endPause(older.id);
	made(await provider.release(older, "delete"));
	made(await provider.release(current, "delete"));
});

test("Archil can force a mount while another server holds a different run's folder", async () => {
	const { vendor, provider } = await setup({}, QUIET);
	const otherRun = "r9876543210";
	const foreign = made(await create(provider, archilSpec({
		labels: runLabels(otherRun, 1, "fedcba987654"),
		mount: { ...ARCHIL_MOUNT, folder: FOLDER.replace(RUN, otherRun) },
	})));
	const here = "0123456789ab";
	made(await create(provider, { ...SPEC, labels: runLabels(RUN, 1, here) }));
	const current = made(await create(provider, archilSpec({ labels: runLabels(RUN, 2, here) })));
	assert.equal(vendor.fake.rootRuns.filter(({ verb }) => verb === "revoke").length, 1);
	assert.equal(vendor.records.get(foreign.id).status, "running");
	made(await provider.release(current, "delete"));
	made(await provider.release(foreign, "delete"));
});

test("create with an agent's workspace on a workspace disk (view): the helper mounts it, the package's view script mounts the whole disk at /ws as root (the token on its stdin alone), and attach reads both back; a held folder is taken over through the create's own takeover with this provider's listing, never forced", async () => {
	const PANE = { ...ARCHIL_MOUNT, folder: "agents/a1/workspace", view: true, viewToken: "tok-archil-view-ro-fedcba9876543210" };
	let mounts = 0;
	const { vendor, provider } = await setup({}, { host: { ...QUIET.host, archil: { mount: () => (mounts++ === 0 ? { exitCode: 1, output: `mount failed: ${DISK}:/agents/a1/workspace has an outstanding delegation` } : { exitCode: 0, output: "" }) } } });
	const asked = [];
	const archilTakeOver = async ({ disk, folder, boxGone }) => {
		asked.push({ disk, folder, gone: await boxGone() });
		return { ok: true, value: undefined };
	};
	const spec = archilSpec({ mount: PANE });
	assert.deepEqual(provider.check(spec), []);
	const computer = made(await provider.create(spec, { requestId: `req-${++requests}`, archilTakeOver }));
	assert.deepEqual(asked, [{ disk: DISK, folder: "agents/a1/workspace", gone: true }], "the listing holds only the computer being made: the holder is gone");
	const verbs = vendor.fake.rootRuns.filter(({ machine }) => machine === vendor.machineOf(computer.id).id).map(({ verb }) => verb);
	assert.deepEqual(verbs, ["preflight", "mount", "mount", "view", "serve"], "held, taken over, mounted again; never a revoke");
	const view = vendor.fake.rootRuns.find(({ verb }) => verb === "view");
	assert.equal(view.stdin.trim(), PANE.viewToken, "the view's own read-only token on its stdin, never the folder's");
	assert.ok(!view.stdin.includes(TOKEN));
	assert.ok(!JSON.stringify(view.argv).includes(PANE.viewToken), "never in its argv");
	noToken(view.argv, "the view's argv");
	assert.deepEqual(view.argv.slice(3), ["sh", DISK, REGION, "/ws", "/mnt/agentrun-view/disk", "/usr/bin/archil"]);
	const attached = made(await provider.attach({ id: computer.id }));
	assert.deepEqual({ ...attached.spec.mount, epoch: undefined, exclusive: undefined }, { kind: "archil", disk: DISK, region: REGION, folder: "agents/a1/workspace", view: true, epoch: undefined, exclusive: undefined });
	noToken(attached.spec, "the attached spec");
	made(await provider.release(computer, "delete"));

	// A box of the same folder made without the view (before it, or apart from it) still holds the folder: while it is
	// listed, whatever its label says of /ws, nothing is mounted beside it.
	const { vendor: v3, provider: p3 } = await setup({}, { host: { ...QUIET.host, archil: { mount: { exitCode: 0, output: "" } } } });
	const { view: _view, viewToken: _viewToken, ...bare } = PANE;
	const older = made(await p3.create(archilSpec({ mount: bare, labels: runLabels("r9876543210", 1) }), { requestId: `req-${++requests}` }));
	const mountsOf = (fake) => fake.rootRuns.filter(({ verb }) => verb === "mount").length;
	const before = mountsOf(v3.fake);
	const beside = await p3.create(spec, { requestId: `req-${++requests}`, archilTakeOver: async () => ({ ok: true, value: undefined }) });
	assert.match(beside.error.message, /another computer may still be using this terminal's folder, so this one was not started and no file was changed/);
	assert.ok(beside.error.message.includes(older.id), "the box without the view is listed as a holder");
	assert.equal(mountsOf(v3.fake), before, "no mount beside it");
	made(await p3.release(older, "delete"));

	// No takeover given: a held folder is refused, and nothing is forced.
	const { vendor: v2, provider: p2 } = await setup({}, { host: { ...QUIET.host, archil: { mount: { exitCode: 1, output: `mount failed: ${DISK}:/agents/a1/workspace has an outstanding delegation` } } } });
	const refused = await p2.create(spec, { requestId: `req-${++requests}` });
	assert.equal(refused.ok, false);
	assert.match(refused.error.message, /held by another client, and nothing here may take it over/);
	assert.ok(!v2.fake.rootRuns.some(({ verb }) => verb === "revoke"), "never a revoke");
});

for (const [status, opens] of [["running", false], ["paused", false], ["stopping", false], ["pending", false], ["deleting", false], ["failed", true], ["exited", true], ["deleted", true]]) {
	test(`a folder's takeover asks for every state: its last computer ${status} ${opens ? "lets the folder go" : "keeps it"}`, async () => {
		const PANE = { ...ARCHIL_MOUNT, folder: "agents/a1/workspace", view: true, viewToken: "tok-archil-view-ro-fedcba9876543210" };
		let tries = 0;
		const { vendor, provider } = await setup({}, { goneMs: 300, host: { ...QUIET.host, archil: { mount: () => (tries++ === 1 ? { exitCode: 1, output: `mount failed: ${DISK}:/agents/a1/workspace has an outstanding delegation` } : { exitCode: 0, output: "" }) } } });
		const { view: _view, viewToken: _viewToken, ...bare } = PANE;
		const older = made(await provider.create(archilSpec({ mount: bare, labels: runLabels("r9876543210", 1) }), { requestId: `req-${++requests}` }));
		vendor.records.get(older.id).status = status;
		const seen = [];
		const next = await provider.create(archilSpec({ mount: PANE }), {
			requestId: `req-${++requests}`,
			archilTakeOver: async ({ boxGone }) => (seen.push(await boxGone()), seen[0] ? { ok: true, value: undefined } : { ok: false, error: { code: "refused", message: "not taken" } }),
		});
		assert.deepEqual(seen, opens ? [true] : [], "one that keeps it: refused before any mount, so no takeover is asked");
		assert.equal(tries, opens ? 3 : 1);
		assert.equal(next.ok, opens);
		if (!opens) assert.ok(next.error.message.includes(older.id), next.error.message);
		assert.equal(vendor.records.get(older.id)?.status ?? "deleted", opens ? "deleted" : status, "only one that ended is deleted");
		const listed = made(await provider.list({}));
		assert.equal(listed.some(({ ref }) => ref.id === older.id), ["running", "paused", "stopping"].includes(status), "list() answers as before");
	});
}

test("two terminals of one folder started at the same moment: exactly one starts, and the other's computer is deleted", async () => {
	const PANE = { ...ARCHIL_MOUNT, folder: "agents/a1/workspace", view: true, viewToken: "tok-archil-view-ro-fedcba9876543210" };
	const { vendor, provider } = await setup({}, { goneMs: 5_000, host: { ...QUIET.host, archil: { mount: { exitCode: 0, output: "" } } } });
	for (let round = 0; round < 3; round++) {
		const both = await Promise.all([1, 2].map((n) => provider.create(archilSpec({ mount: PANE, labels: runLabels(`r98765432${round}${n}`, 1) }), { requestId: `req-${++requests}` })));
		const started = both.filter((one) => one.ok);
		assert.equal(started.length, 1, both.map((one) => (one.ok ? "started" : one.error.message)).join(" | "));
		assert.match(both.find((one) => !one.ok).error.message, /no file was changed/);
		assert.deepEqual(made(await provider.list({})).map(({ ref }) => ref.id), [started[0].value.id]);
		made(await provider.release(started[0].value, "delete"));
	}
	assert.ok(!vendor.fake.rootRuns.some(({ verb }) => verb === "revoke"), "never a revoke");
});
