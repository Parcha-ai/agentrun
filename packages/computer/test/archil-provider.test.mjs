// The archil provider: computers that are Archil persistent sandboxes, through the slice of the `disk` SDK it calls
// (src/archil.ts), on the shared adapter. Every test but one runs against fake-archil-sandbox.mjs, the SDK's slice over
// the adapter's fake host: the daemon's upload, install, init and bridge go through a sandbox's process API, and the run's
// folder is Archil's own mount of a disk's subdirectory at /workspace (mount kind "disk"). The one exception is the wire:
// the real SDK, given a stand-in API on 127.0.0.1, shows what a create with a disk mount sends Archil. Nothing reaches
// Archil, and no real key is used.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DISK, fakeArchil, KEY, REGION } from "./fake-archil-sandbox.mjs";
import { fakeHost, NETWORK_DESCRIPTOR } from "./fake-host.mjs";

const load = () => import("../dist/archil.js");
const descriptors = () => import("../dist/descriptors/index.js");
const sandboxModule = () => import("../dist/conformance/archil-sandbox.js");
const { runLabels } = await import("../dist/labels.js");
const { HostedProvider } = await import("../dist/hosted/provider.js");

const dir = mkdtempSync(join(tmpdir(), "computer-archil-"));
const DAEMON_PATH = join(dir, "computerd");
writeFileSync(DAEMON_PATH, Buffer.from("a stand-in for computerd, linux/amd64\n"));
test.after(() => rmSync(dir, { recursive: true, force: true }));

/** Short bounds, so the waits in these tests take milliseconds. */
const TIMEOUTS = { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 1_000, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5, listedMs: 500, listedStableMs: 0, mountMs: 2_000 };
const IMAGE = "ghcr.io/parcha-ai/agentrun-box:0123456789ab";
const RUN = "r0123456789";
const FOLDER = `agents/a1/runs/${RUN}/work`;
const DISK_MOUNT = { kind: "disk", disk: DISK, region: REGION, folder: FOLDER };
const SPEC = { image: IMAGE, lifetimeMs: 600_000, network: "none" };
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
/** A disk computer for the run, under epoch 1. */
const diskSpec = (extra = {}) => ({ ...SPEC, labels: runLabels(RUN, 1), mount: DISK_MOUNT, ...extra });
/** A plain sandbox made by the host alone, for its exec. */
async function sandbox(provider) {
	const { id } = await provider.host.create({ name: `computer-${"0".repeat(11)}${++requests % 10}`, image: IMAGE, labels: {}, lifetimeMs: 600_000, backstopAt: new Date(Date.now() + 3_600_000).toISOString(), egress: false }, CTX);
	return id;
}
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

test("the archil descriptor: one key, the region from settings, metered and sized, the disk mount, three network forms, a sandbox, and the box image prepared", async () => {
	const { ARCHIL, DESCRIPTORS } = await descriptors();
	const { descriptorOf, descriptorProblems, isProviderId } = await import("../dist/index.js");
	assert.ok(DESCRIPTORS.includes(ARCHIL), "registered with the built-in descriptors");
	assert.deepEqual(descriptorProblems(ARCHIL), []);
	assert.deepEqual(
		{ id: ARCHIL.id, label: ARCHIL.label, keys: ARCHIL.keys, settings: ARCHIL.settings, metered: ARCHIL.metered, sized: ARCHIL.sized, mounts: ARCHIL.mounts, network: ARCHIL.network, capabilities: ARCHIL.capabilities, prepareImage: ARCHIL.prepareImage },
		{
			id: "archil",
			label: "Archil",
			keys: [{ name: "ARCHIL_API_KEY", option: "apiKey", required: true }],
			settings: [{ name: "archilRegion", option: "region", required: true }],
			metered: true,
			sized: true,
			mounts: ["disk"],
			network: ["none", "open", "allow"],
			capabilities: [{ kind: "linux", groups: ["exec", "files", "processes"] }],
			prepareImage: true,
		},
	);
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

test("an Archil sandbox is kind linux with daemon child in a microVM, ended by the janitor, parks by pause, and takes a disk mount or a synced folder", async () => {
	const { provider } = await setup();
	const caps = provider.capabilities();
	assert.deepEqual(
		{ kind: caps.kind, daemon: caps.daemon, isolation: caps.isolation, lifetime: caps.lifetime, network: caps.network, mount: caps.mount, groups: caps.groups },
		{ kind: "linux", daemon: "child", isolation: "microvm", lifetime: "janitor", network: ["none", "open", "allow"], mount: ["disk", "sync"], groups: ["exec", "files", "processes"] },
	);
	assert.equal(provider.id, "archil");
	assert.equal(provider.host.facts.parks, "pause", "the host's fact: a parked computer is paused");
	for (const verb of ["pause", "resume", "start"]) assert.equal(typeof provider.host[verb], "function", `the host's ${verb}`);
});

test("create with a disk mount gives Archil its native mount of the folder at /workspace, exclusive; no Archil helper runs; files go through computerd; release stops, then deletes", async () => {
	const { vendor, provider } = await setup();
	const spec = diskSpec();
	assert.deepEqual(provider.check(spec), []);
	const computer = made(await create(provider, spec));
	const [[, request, options]] = vendor.named("create");
	assert.deepEqual(request.mounts, [{ disk: DISK, subdirectory: FOLDER, path: "/workspace" }], "the exact mounts create sends: the disk's folder at /workspace, neither read-only nor conditional");
	assert.equal(options.wait, false, "create answers the id; the adapter waits for running");
	assert.equal(request.name, computer.name, "the sandbox's name is the computer's");
	assert.equal(request.baseImage, IMAGE);
	assert.deepEqual(vendor.fake.rootRuns, [], "no Archil helper verb (mount, revoke, serve, checkin) ran: Archil mounts the disk itself");
	assert.equal(vendor.fake.syncs.length, 0, "no archil sync through computerd");
	// Every exec went through the process API with its argv in env, never quoted into the command.
	for (const [, , command, opts] of vendor.named("run")) {
		assert.ok(!/computerd|base64|sh -c/.test(command), `the command carries no argv: ${command}`);
		assert.ok(Object.keys(opts.env).some((name) => name === "AGENTRUN_ARGV_0"), "argv is in env");
		assert.equal(opts.collectOutput, false, "no output kept by the SDK: it streams");
		assert.equal(opts.terminal, undefined, "no PTY: stdout and stderr apart, stdin as bytes");
	}
	// Files through computerd.
	const connection = made(await provider.connect(computer));
	const body = Buffer.from("written through computerd\n");
	made(await connection.client.call("files.write", { path: "/workspace/hello.txt", data: body.toString("base64") }));
	assert.deepEqual(vendor.machineOf(computer.id).files.get("/workspace/hello.txt"), body, "the file is in the sandbox");
	const read = made(await connection.client.call("files.read", { path: "/workspace/hello.txt" }));
	assert.equal(Buffer.from(read.data, "base64").toString("utf8"), body.toString("utf8"), "files.read gives it back");
	await connection.close();
	// attach reads the same mount back.
	const attached = made(await provider.attach({ id: computer.id }));
	assert.deepEqual(attached.spec.mount, { kind: "disk", disk: DISK, region: REGION, folder: FOLDER, exclusive: true, epoch: 1 });
	made(await provider.release(computer, "delete"));
	const order = vendor.calls.filter(([name, id]) => (name === "stop" || name === "delete") && id === computer.id).map(([name]) => name);
	assert.deepEqual(order, ["stop", "delete"], "stop, then delete");
	assert.equal(vendor.records.get(computer.id).status, "deleted");
	assert.deepEqual(vendor.fake.rootRuns, [], "release let nothing go by hand: no final sync, no checkin; the disk is Archil's, let go with its sandbox");
	assert.equal(vendor.fake.syncs.length, 0, "no archil sync at release");
});

test("the wire: the real SDK sends a disk mount as Archil's disk_id, subdirectory and path, exclusive, and egress deny for network none", async (t) => {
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
		{ name: "computer-0123456789ab", image: IMAGE, labels: { "agentrun.computer": "1" }, lifetimeMs: 600_000, backstopAt: new Date(Date.now() + 3_600_000).toISOString(), egress: false, disk: { disk: DISK, region: REGION, folder: FOLDER } },
		CTX,
	);
	assert.equal(id, "6f1c2a3b-0000-4000-8000-000000000001");
	const posted = bodies.find(({ method, url }) => method === "POST" && url.startsWith("/api/sandboxes"));
	assert.ok(posted, `a POST to /api/sandboxes: ${JSON.stringify(bodies.map(({ method, url }) => `${method} ${url}`))}`);
	assert.deepEqual(posted.body.mounts, [{ disk_id: DISK, read_only: false, conditional: false, path: "/workspace", subdirectory: FOLDER }], "Archil's native mount, exclusive");
	assert.deepEqual(posted.body.network, { egress: { default: "deny" } }, "Archil's egress deny, a second layer under init's");
	assert.match(posted.url, /wait=false/);
	assert.equal(posted.body.idle_ttl_seconds, 0, "the idle timer is off: a computer with no process attached is still in use");
	assert.ok(Math.abs(posted.body.max_ttl_seconds - 3_600) <= 2, `the backstop is the request's, an hour away, not Archil's longest: ${posted.body.max_ttl_seconds}`);
});

test("a label Archil can't store is refused in words, with no call: a name outside 1-63 of letters, digits and ._/:-, or a value over 256 bytes", async () => {
	const { vendor, provider } = await setup();
	for (const [labels, words] of [
		[{ "has space": "1" }, /label name of 1 to 63/],
		[{ ["n".repeat(64)]: "1" }, /label name of 1 to 63/],
		[{ "agentrun.note": "v".repeat(257) }, /at most 256 bytes/],
	]) {
		const refusals = provider.check({ ...SPEC, labels });
		assert.ok(refusals.some(({ field, message }) => field === "labels" && words.test(message)), `${JSON.stringify(Object.keys(labels))}: ${JSON.stringify(refusals)}`);
		assert.equal((await create(provider, { ...SPEC, labels })).ok, false);
	}
	assert.deepEqual(vendorCalls(vendor), [], "no call reached Archil");
	assert.deepEqual(provider.check({ ...SPEC, labels: { "agentrun.note/a:b-c_d": "v".repeat(256) } }), []);
});

test("a disk mount holds to the Archil rule: made for a labelled run, under its claim epoch, in that run's folder", async () => {
	const { vendor, provider } = await setup();
	const unlabelled = provider.check({ ...SPEC, mount: DISK_MOUNT });
	assert.ok(unlabelled.some(({ field, message }) => field === "labels" && /agentrun\.run/.test(message)), JSON.stringify(unlabelled));
	assert.ok(unlabelled.some(({ field, message }) => field === "labels" && /agentrun\.epoch/.test(message)), JSON.stringify(unlabelled));
	const another = provider.check({ ...SPEC, labels: runLabels("r9876543210", 1), mount: DISK_MOUNT });
	assert.ok(another.some(({ field, message }) => field === "mount" && /not the run this computer is labelled for/.test(message)), JSON.stringify(another));
	assert.equal((await create(provider, { ...SPEC, mount: DISK_MOUNT })).ok, false);
	assert.deepEqual(vendorCalls(vendor), [], "no call reached Archil");
});

test("a disk in another region than the provider's is refused in words before any call to Archil", async () => {
	const { vendor, provider } = await setup();
	const spec = diskSpec({ mount: { ...DISK_MOUNT, region: "aws-us-west-2" } });
	const refusals = provider.check(spec);
	assert.ok(
		refusals.some(({ field, message }) => field === "mount" && message.includes("aws-us-west-2") && message.includes(REGION)),
		JSON.stringify(refusals),
	);
	const result = await create(provider, spec);
	assert.equal(result.ok, false);
	assert.equal(result.error.code, "refused");
	assert.match(result.error.message, /aws-us-west-2/);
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

test("exec keeps stdout and stderr apart and answers the process's own exit code", async () => {
	const { provider } = await setup();
	const id = await sandbox(provider);
	const proc = await provider.host.exec(id, ["sh", "-c", "printf 'to out'; printf 'to err' >&2; exit 3"], CTX);
	await proc.end();
	const { stdout, stderr, code } = await finish(proc);
	assert.equal(stdout.toString(), "to out");
	assert.equal(stderr.toString(), "to err");
	assert.equal(code, 3);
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
	const [, , command, options] = vendor.named("run").at(-1);
	assert.ok(!command.includes(word) && !command.includes("printf"), `the command holds no argument: ${command}`);
	assert.deepEqual(
		Object.fromEntries(Object.entries(options.env).filter(([name]) => name.startsWith("AGENTRUN_ARGV_"))),
		{ AGENTRUN_ARGV_0: "printf", AGENTRUN_ARGV_1: "%s", AGENTRUN_ARGV_2: word },
	);
	assert.equal(options.env.PATH, "/usr/sbin:/usr/bin:/sbin:/bin", "PATH is the system's directories alone");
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

test("kill ends the process in the sandbox, and its streams end", async () => {
	const { vendor, provider } = await setup();
	const id = await sandbox(provider);
	const proc = await provider.host.exec(id, ["sleep", "30"], CTX);
	const started = Date.now();
	await proc.kill();
	const { code } = await finish(proc);
	assert.ok(Date.now() - started < 5_000, "it ended at once");
	assert.notEqual(code, 0);
	assert.equal(vendor.named("kill").length, 1, "the SDK's kill was called");
});

test("pause, then resume: the sandbox reads stopped while paused, its processes are kept, and exec works again", async () => {
	const { vendor, provider } = await setup();
	const computer = made(await create(provider, { ...SPEC }));
	const ref = computer;
	const first = made(await provider.connect(ref));
	const started = made(await first.client.call("process.start", { argv: ["sleep", "600"] }));
	await first.close();
	await provider.host.pause(ref.id, CTX);
	assert.equal((await provider.host.get(ref.id, CTX)).state, "stopped", "a paused sandbox is stopped, not gone");
	const refused = await provider.connect(ref);
	assert.equal(refused.ok, false, "no connection to a paused sandbox");
	await provider.host.resume(ref.id, CTX);
	assert.equal((await provider.host.get(ref.id, CTX)).state, "running");
	const second = made(await provider.connect(ref));
	const waited = made(await second.client.call("process.wait", { id: started.id }));
	assert.equal(waited.running, true, "the process started before the pause still runs");
	const ran = made(await second.client.call("exec.run", { argv: ["true"] }));
	assert.equal(ran.exitCode, 0, "exec works after the resume");
	await second.close();
	assert.deepEqual(
		vendor.calls.filter(([name, id]) => ["pause", "resume"].includes(name) && id === ref.id).map(([name]) => name),
		["pause", "resume"],
	);
	made(await provider.release(ref, "delete"));
});

test("stop, then start: the sandbox's files are kept, its processes are gone, and start keeps its mounts", async () => {
	const { vendor, provider } = await setup();
	const computer = made(await create(provider, diskSpec()));
	const ref = computer;
	const connection = made(await provider.connect(ref));
	made(await connection.client.call("files.write", { path: "/workspace/kept.txt", data: Buffer.from("kept").toString("base64") }));
	await connection.close();
	await provider.host.stop(ref.id, CTX);
	assert.equal((await provider.host.get(ref.id, CTX)).state, "stopped");
	await provider.host.start(ref.id, CTX);
	assert.equal((await provider.host.get(ref.id, CTX)).state, "running");
	const [, , startOptions] = vendor.named("start").at(-1);
	assert.equal(startOptions.mounts, undefined, "start names no mounts: the sandbox keeps the disk's");
	assert.deepEqual(vendor.records.get(ref.id).mounts.map(({ diskId, path, subdirectory }) => ({ diskId, path, subdirectory })), [{ diskId: DISK, path: "/workspace", subdirectory: FOLDER }]);
	const kept = await finish(await provider.host.exec(ref.id, ["cat", "/workspace/kept.txt"], CTX));
	assert.equal(kept.stdout.toString(), "kept", "the file is still there");
	const gone = await provider.connect(ref);
	assert.equal(gone.ok, false, "computerd ended with the stop: nothing answers the bridge");
	made(await provider.release(ref, "delete"));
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

test("the leftover sweep lists every sandbox and keeps only ours, by name prefix and labels; it stops, then deletes them, and leaves others' alone", async () => {
	const run = { "agentrun.conformance": "0123456789ab" };
	const others = [
		{ name: "computer-aaaaaaaaaaaa", labels: { "agentrun.computer": "1" } },
		{ name: "someone-else", labels: { ...run, "agentrun.computer": "1" } },
		{ name: "computer-bbbbbbbbbbbb", labels: { ...run }, status: "paused" },
	];
	const { vendor, provider } = await setup({}, { others });
	const ours = made(await create(provider, { ...SPEC, labels: run }));
	const theirs = [...vendor.records.values()].filter((rec) => rec.id !== ours.id).map((rec) => rec.id);
	const listed = await provider.host.list({ ...run, "agentrun.computer": "1" }, CTX);
	assert.deepEqual(listed.map((machine) => machine.id), [ours.id], "ours alone");
	for (const [, options] of vendor.named("list")) assert.deepEqual(options, {}, "the listing asks Archil for every sandbox: no filter of Archil's is relied on");
	const { leftovers, sweepLeftovers } = await sandboxModule();
	assert.deepEqual((await leftovers(provider.host, run, CTX)).map(({ id }) => id), [ours.id]);
	const swept = await sweepLeftovers(provider.host, run, CTX);
	assert.deepEqual(swept, [ours.id]);
	assert.deepEqual(
		vendor.calls.filter(([name, id]) => ["stop", "delete"].includes(name) && id === ours.id).map(([name]) => name),
		["stop", "delete"],
	);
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

test("the disk mount reads back from inside and from Archil: nothing at /workspace, a mount Archil does not list there, or one not exclusive is drift", async () => {
	for (const [what, change, words] of [
		["nothing mounted", (m) => (m.box.mounted = undefined), /nothing is mounted at \/workspace/],
		["read-only", (_m, rec) => (rec.mounts[0].readOnly = true), /not exclusive/],
		["another folder", (_m, rec) => (rec.mounts[0].subdirectory = "agents/a1/runs/other/work"), /runs\/other\/work/],
		["not listed", (_m, rec) => (rec.mounts = []), /Archil does not list/],
		["inside shows another folder than Archil lists", (m) => (m.box.mounted = { ...m.box.mounted, folder: `agents/a1/runs/${RUN}/other` }), /where Archil lists/],
	]) {
		const { vendor, provider } = await setup();
		const computer = made(await create(provider, diskSpec()));
		change(vendor.machineOf(computer.id), vendor.records.get(computer.id));
		const attached = await provider.attach({ id: computer.id });
		assert.equal(attached.ok, false, what);
		assert.match(attached.error.message, words, what);
	}
});

test("other providers' creates are as they were: no disk mount reaches a host that does not take one, and a disk mount is refused where it is not declared", async () => {
	const fake = fakeHost({ descriptor: NETWORK_DESCRIPTOR });
	const provider = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	made(await create(provider, { ...SPEC, image: "img" }));
	const [, request] = fake.calls.find(([name]) => name === "create");
	assert.deepEqual(Object.keys(request).sort(), ["backstopAt", "egress", "image", "labels", "lifetimeMs", "name"], "the request's fields, with no disk");
	const refusals = provider.check({ ...SPEC, image: "img", labels: runLabels(RUN, 1), mount: DISK_MOUNT });
	assert.ok(refusals.some(({ field, message }) => field === "mount" && /does not take a mount of kind disk/.test(message)), JSON.stringify(refusals));
	const { E2BProvider } = await import("../dist/e2b.js");
	const e2bCalls = [];
	const Sandbox = Object.fromEntries(["create", "connect", "getInfo", "setTimeout", "kill"].map((name) => [name, async (...args) => (e2bCalls.push([name, ...args]), Promise.reject(Object.assign(new Error("401"), { name: "AuthenticationError" })))]));
	Sandbox.list = () => ({ hasNext: false, nextItems: async () => [] });
	const e2b = new E2BProvider({ apiKey: "fake-test-key", Sandbox, daemonPath: DAEMON_PATH, timeouts: TIMEOUTS, kind: "linux" });
	assert.ok(e2b.check({ ...SPEC, image: "base", labels: runLabels(RUN, 1), mount: DISK_MOUNT }).some(({ field }) => field === "mount"), "E2B refuses a disk mount");
	await create(e2b, { ...SPEC, image: "base" });
	const [, , options] = e2bCalls.find(([name]) => name === "create");
	assert.deepEqual(Object.keys(options).filter((key) => /mount|disk|volume/i.test(key)), [], "E2B's create options name no mount");
	assert.deepEqual(options.network, { allowPublicTraffic: false }, "E2B's network option as it was");
	assert.ok(!JSON.stringify(options).includes(DISK), "nothing of a disk reaches E2B");
});

test("the conformance module reads COMPUTER_ARCHIL_* alone after its live switch, and its run folders for the disk kind need no token", async () => {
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
	assert.equal(await mountFor("archil", { env }), undefined, "no token mount from this module");
	assert.equal(await mountFor("disk", { env }), undefined, "no disk named: the disk cases skip");
	const objects = new Map();
	const folder = await mountFor("disk", {
		env: { ...env, [ENV.live]: "1", [ENV.disk]: DISK, [ENV.s3Url]: "https://s3.green.us-east-1.aws.prod.archil.com" },
		archil: { objects: { getObject: async (key) => objects.get(key), putObject: async (key, body) => void objects.set(key, body), deleteObject: async (key) => void objects.delete(key) } },
	});
	assert.equal(folder.mount.kind, "disk");
	assert.deepEqual(Object.keys(folder.mount).sort(), ["disk", "folder", "kind", "region"], "no token");
	assert.match(folder.mount.folder, /^agents\/conformance\/runs\/c[0-9a-f]{12}\/work$/);
	assert.deepEqual(cases.map(({ id }) => id), ["archil.pause-resume", "archil.stop-start", "archil.leftovers"]);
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

/** The suite's disk cases: each run folder case, durability, the region refusal, and the undeclared kinds' case. */
const DISK_CASES = ["mount.run-folder-disk", "mount.disk-durable", "mount.disk-region", "mount.undeclared-kind"];

/** The suite's cases of `ids`, each found. */
async function casesOf(ids) {
	const { conformanceCases } = await import("../dist/conformance/index.js");
	const found = conformanceCases.filter((one) => ids.includes(one.id));
	assert.deepEqual(found.map(({ id }) => id).sort(), [...ids].sort(), "the suite holds each case");
	return found;
}

test("on the fake, the module's own cases, the provider group's Core cases and the disk cases pass, the disk's folders read outside through the disk, and nothing is left", async () => {
	const { conformanceCases, runConformance } = await import("../dist/conformance/index.js");
	const { cases } = await sandboxModule();
	const { vendor, provider } = await setup();
	const core = conformanceCases.filter((one) => one.group === "provider" && one.level === "core" && one.id !== "provider.deadline");
	const disk = await casesOf(DISK_CASES);
	const mountFor = (kind) => (kind === "disk" ? vendor.diskFolder() : undefined);
	const report = await runConformance(provider, { image: IMAGE, cases: [...core, ...disk, ...cases], mountFor, caseTimeoutMs: 20_000, cleanupTimeoutMs: 5_000 });
	assert.deepEqual(
		report.results.filter(({ status }) => status !== "pass").map(({ id, status, reason }) => `${id} ${status}: ${reason}`),
		[],
	);
	assert.deepEqual(report.cleanup.sweep.stillThere, []);
	assert.deepEqual([...vendor.records.values()].filter((rec) => rec.status !== "deleted").map((rec) => rec.name), [], "every sandbox made was deleted");
});

test("mount.disk-durable fails on a fake whose delete loses what the sandbox wrote at /workspace, naming the file files.write made", async () => {
	const { runConformance } = await import("../dist/conformance/index.js");
	const { vendor, provider } = await setup({}, { loses: true });
	const report = await runConformance(provider, { image: IMAGE, cases: await casesOf(["mount.disk-durable"]), mountFor: (kind) => (kind === "disk" ? vendor.diskFolder() : undefined), caseTimeoutMs: 20_000, cleanupTimeoutMs: 5_000 });
	const [result] = report.results;
	assert.equal(result.status, "fail", JSON.stringify(result));
	assert.match(result.reason, /durable-[0-9a-f]{12}\.txt, written by files\.write, read outside once the computer is released: expected "written inside, then the computer released [0-9a-f]{12}\\n", got undefined/);
	assert.deepEqual([...vendor.records.values()].filter((rec) => rec.status !== "deleted").map((rec) => rec.name), [], "every sandbox made was deleted");
});
