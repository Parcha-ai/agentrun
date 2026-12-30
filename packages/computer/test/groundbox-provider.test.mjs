// GroundboxProvider's host against a stand-in for Groundbox's API (fake-groundbox.mjs: a fetch that answers in the
// API's shapes, and the command stream as a socket whose commands are real processes here): what the host sends for
// create, get, list, delete, exec, upload and extend, and how it reads the answers back. The adapter's lifecycle is
// tested once, against its fake host (hosted-provider.test.mjs); Groundbox's own is proven live.
import assert from "node:assert/strict";
import { chmodSync, closeSync, constants, createReadStream, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { fakeObjects } from "./fake-archil.mjs";
import { fakeCommands, recorder } from "./fake-groundbox.mjs";
import { refusesHttp } from "./https-refusal.mjs";

const { GroundboxProvider, create } = await import("../dist/groundbox.js");
const { GROUNDBOX, GROUNDBOX_OWN_IMAGE } = await import("../dist/descriptors/index.js");
const { checkExecStream, formatExecStream } = await import("../dist/conformance/exec-stream.js");
const { GROUNDBOX_ENV: ENV, settingsFromEnv, createProvider, createDriftedProvider, createHost, conformanceImage, sweepScope } = await import("../dist/conformance/groundbox.js");

const KEY = "gbx_fake_key_0123456789";
const API = "https://api.example.test/v1";
const CTX = { timeoutMs: 5_000 };
const ID = "sbx_0123456789ab";
const NAME = "computer-0123456789ab";
const LABELS = { "agentrun.computer": "1", "agentrun.computer.name": NAME };
/** The pre-check's probes read /proc/<pid>/status, which a Linux machine has; macOS has no /proc. */
const HAS_PROC = existsSync("/proc/self/stat");
/** The kill runs the shared pid kill as root: as root already, or through passwordless sudo, as in a sandbox. */
const CAN_KILL = HAS_PROC && (process.getuid() === 0 || (() => { try { execFileSync("sudo", ["-n", "true"], { stdio: "ignore" }); return true; } catch { return false; } })());
/**
 * The pids of process group `pgid` still running, from /proc. A killed process is no longer running though kill(-pgid, 0)
 * still finds it until it is reaped: a zombie (Z), or one its reaper has taken and not yet released (X).
 */
const runningIn = (pgid) =>
	readdirSync("/proc").filter((pid) => {
		if (!/^\d+$/.test(pid)) return false;
		try {
			const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
			const [state, , group] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
			return Number(group) === pgid && state !== "Z" && state !== "X";
		} catch {
			return false; // it ended while the scan ran
		}
	});

// Every Sandbox the API answers carries its size (cpus, memory_gb and disk_gb are required in the API's Sandbox schema).
const sandbox = (fields = {}) => ({ id: ID, status: "running", cpus: 2, memory_gb: 4, disk_gb: 20, metadata: LABELS, created_at: "2026-11-18T00:00:00.000Z", stop_reason: null, ...fields });
/** The size sandbox() answers, as the adapter reads it. */
const SIZE = { cpus: 2, memoryMb: 4096, diskGb: 20 };
const refusal = (code, message) => ({ error: { code, message } });

/** Every fake command stream a host here was given: at the end, the directory each start named goes. */
const allStreams = new Set();
after(() => {
	// A command the stand-in killed at a test's end (stopAll) is past removing its own directory, as a sandbox's would be.
	for (const { opened } of allStreams) for (const { sent } of opened) if (sent[0]?.type === "start") rmSync(sent[0].args[4], { recursive: true, force: true });
});

/** A host over a recorder of the API and, for exec, the fake command stream. */
function hostOf(route, streams = fakeCommands(), options = {}) {
	allStreams.add(streams);
	// POST .../exec is the stand-in's own: a write to a command's fifo, or its kill, run for real.
	const { calls, fetch } = recorder((method, path, body, headers) => (method === "POST" && path.endsWith("/exec") && streams.exec ? streams.exec(body) : route(method, path, body, headers)));
	const { host } = new GroundboxProvider({ apiKey: KEY, apiUrl: API, fetch, webSocket: streams.webSocket, daemonPath: "/nonexistent/computerd", ...options });
	return { calls, host, streams };
}

const request = (fields = {}) => ({ name: NAME, image: GROUNDBOX_OWN_IMAGE, labels: LABELS, lifetimeMs: 600_000, backstopAt: new Date(Date.now() + 3_600_000).toISOString(), egress: false, ...fields });

/** What a stream gave, as text. */
const textOf = async (stream) => Buffer.concat(await Array.fromAsync(stream, (chunk) => Buffer.from(chunk))).toString("utf8");

test("the descriptor: a sandbox under GROUNDBOX_API_KEY, every network form through init, the run's folder a synced folder, no default image but the box image prepareImage() answers", async () => {
	assert.deepEqual([GROUNDBOX.id, GROUNDBOX.label, GROUNDBOX.metered], ["groundbox", "Groundbox", true]);
	assert.deepEqual(GROUNDBOX.keys, [
		{ name: "GROUNDBOX_API_KEY", option: "apiKey", required: true },
		{ name: "GROUNDBOX_ARCHIL_MOUNT", option: "archilMount", required: false },
	]);
	assert.equal(GROUNDBOX.defaultImage, undefined);
	assert.equal(GROUNDBOX.prepareImage, true);
	assert.equal(GROUNDBOX_OWN_IMAGE, "default");
	// The box image the release publishes, by its public tag, with no call to Groundbox.
	const prepared = await new GroundboxProvider({ apiKey: KEY, daemonPath: "/nonexistent/computerd", fetch: async () => assert.fail("prepareImage called Groundbox") }).prepareImage();
	assert.equal(prepared.ok, true);
	assert.match(prepared.value, /^ghcr\.io\/parcha-ai\/agentrun-box:[0-9a-f]{12}$/);
	const { host } = hostOf(() => undefined);
	const capabilities = new GroundboxProvider({ apiKey: KEY, daemonPath: "/nonexistent/computerd" }).capabilities();
	assert.deepEqual([capabilities.kind, capabilities.os, capabilities.daemon, capabilities.isolation], ["linux", "linux", "child", "microvm"]);
	assert.deepEqual(capabilities.groups, ["exec", "files", "processes"]);
	assert.deepEqual(capabilities.network, ["none", "open", "allow"]);
	assert.deepEqual(capabilities.mount, ["sync"]);
	// A day unless the provider is given another, up to Groundbox's 30 days less the backstop's margin.
	assert.equal(capabilities.maxLifetimeMs, 24 * 3_600_000);
	assert.deepEqual([host.facts.lifetime, host.facts.arch, host.facts.vendorAgentPorts, host.facts.maxLifetimeMs], ["janitor", "amd64", [], (30 * 24 * 60 - 6) * 60_000]);
});

const ARCHIL_SPEC = {
	image: "agentrun-debian", lifetimeMs: 600_000, network: "none",
	labels: { "agentrun.run": "r1", "agentrun.epoch": "3" },
	mount: { kind: "archil", disk: "dsk-00000000000baf76", region: "aws-us-east-1", folder: "agents/a1/runs/r1/work", token: "tok-groundbox-archil-0123456789abcdef" },
};

test("without the opt-in Groundbox refuses Archil before any request", async () => {
	const { calls, fetch } = recorder(() => undefined);
	const provider = new GroundboxProvider({ apiKey: KEY, fetch });
	const message = "Groundbox uses a synced folder unless the operator sets GROUNDBOX_ARCHIL_MOUNT=1 to allow Archil mounts";
	assert.deepEqual(provider.check(ARCHIL_SPEC), [{ field: "mount", message }]);
	const made = await provider.create(ARCHIL_SPEC, { requestId: "r-archil" });
	assert.equal(made.error.code, "refused");
	assert.ok(made.error.message.includes(message));
	assert.deepEqual(calls, []);
});

test("archilMount enables Archil alongside sync only on the configured Groundbox provider", () => {
	const provider = new GroundboxProvider({ apiKey: KEY, archilMount: "1" });
	assert.deepEqual(provider.capabilities().mount, ["archil", "sync"]);
	assert.deepEqual(provider.host.descriptor.unmounted, {});
	assert.deepEqual(provider.check(ARCHIL_SPEC), []);
	assert.deepEqual(new GroundboxProvider({ apiKey: KEY }).capabilities().mount, ["sync"]);
});

test("Groundbox rejects any archilMount other than the string 1 at construction", () => {
	for (const archilMount of ["", "0", "true", " 1", 1, true, null]) {
		assert.throws(() => new GroundboxProvider({ apiKey: KEY, archilMount }), /archilMount.*GROUNDBOX_ARCHIL_MOUNT.*1/);
	}
});

test("the options are checked in words that never hold the key: the key, the API URL, the disk, and a daemon user that is the sandbox's own", async () => {
	assert.throws(() => new GroundboxProvider({}), /options\.apiKey, the Groundbox API key, is required/);
	assert.throws(() => new GroundboxProvider({ apiKey: KEY, apiUrl: "api.groundbox.dev" }), (error) => /the Groundbox API URL is not a URL/.test(error.message) && !error.message.includes(KEY));
	assert.throws(() => new GroundboxProvider({ apiKey: KEY, diskGb: 500 }), /diskGb is a whole number of GB, 1 to 100/);
	assert.throws(() => new GroundboxProvider({ apiKey: KEY, daemonUser: "1001:1001" }), /the uid of the sandbox's own user/);
	assert.throws(() => new GroundboxProvider({ apiKey: KEY, maxLifetimeMs: 30 * 24 * 3_600_000 }), /at most 2591640000 ms/, "the cap may only lower the fact");
	assert.equal(new GroundboxProvider({ apiKey: KEY, maxLifetimeMs: 7 * 24 * 3_600_000, daemonPath: "/nonexistent/computerd" }).capabilities().maxLifetimeMs, 7 * 24 * 3_600_000);
	assert.equal((await create({ apiKey: KEY, daemonPath: "/nonexistent/computerd" })).id, "groundbox");
});

test("check takes \"default\", a template or a public image, whole CPUs and whole GiB up to 4 a CPU, and labels Groundbox's metadata holds", () => {
	const { host } = hostOf(() => undefined);
	const fields = (spec) => host.check(spec).map((one) => one.field);
	for (const image of ["default", "python-ml", "python-ml:3", "tpl_0123456789ab", "ubuntu:24.04", "ghcr.io/org/image", "ghcr.io/parcha-ai/agentrun-box:87f44537b8b7", "python@sha256:abc"]) assert.deepEqual(fields({ image }), [], image);
	for (const image of ["", "ubuntu 24.04", "a\nb", "x".repeat(513), 7]) assert.deepEqual(fields({ image }), ["image"], String(image));
	assert.deepEqual(fields({ cpus: 16, memoryMb: 65_536 }), []);
	assert.deepEqual(fields({ cpus: 1.5 }), ["cpus"]);
	assert.deepEqual(fields({ cpus: 17 }), ["cpus"]);
	assert.deepEqual(fields({ memoryMb: 1500 }), ["memoryMb"]);
	// With no CPUs named Groundbox gives 2, so 8 GiB at most.
	assert.deepEqual(fields({ memoryMb: 8192 }), []);
	assert.match(host.check({ memoryMb: 16_384 })[0].message, /at most 4 GiB of memory a CPU \(8192 with 2 CPUs\): name more cpus, up to 16/);
	assert.deepEqual(fields({ cpus: 4, memoryMb: 16_384 }), []);
	assert.deepEqual(fields({ labels: { team: "x".repeat(512) } }), []);
	assert.match(host.check({ labels: { team: "x".repeat(513) } })[0].message, /at most 512 characters: team holds 513/);
	assert.match(host.check({ labels: { ["n".repeat(65)]: "1" } })[0].message, /label names of 1 to 64 characters/);
});

test("create posts the labels as metadata, Groundbox's timer at the backstop, a size only when the spec names one, and an Idempotency-Key of the request", async () => {
	const { calls, host } = hostOf((method) => (method === "POST" ? [200, sandbox({ status: "starting" })] : undefined));
	const backstopAt = new Date(Date.now() + 3_600_000).toISOString();
	assert.deepEqual(await host.create(request({ backstopAt }), CTX), { id: ID });
	assert.deepEqual([calls[0].method, calls[0].path], ["POST", "/v1/sandboxes"]);
	assert.deepEqual(calls[0].body, { timeout_minutes: 60, metadata: LABELS });
	assert.equal(calls[0].headers.Authorization, `Bearer ${KEY}`);
	assert.equal(calls[0].headers["Idempotency-Key"], `agentrun-${NAME}-${backstopAt}`);
	// A template, a size and the provider's disk: memory in the whole GB Groundbox takes.
	const sized = hostOf(() => [200, sandbox()], undefined, { diskGb: 40 });
	await sized.host.create(request({ image: "python-ml:3", cpus: 4, memoryMb: 8192, backstopAt }), CTX);
	assert.deepEqual(sized.calls[0].body, { template: "python-ml:3", cpus: 4, memory_gb: 8, disk_gb: 40, timeout_minutes: 60, metadata: LABELS });
	// A second create of the same computer is another request: its backstop, and so its key, differ.
	await sized.host.create(request({ backstopAt: new Date(Date.parse(backstopAt) + 1).toISOString() }), CTX);
	assert.notEqual(sized.calls[1].headers["Idempotency-Key"], sized.calls[0].headers["Idempotency-Key"]);
	// Any image that is not "default" or a template is a public image, sent as image (the box image among them).
	const imaged = hostOf(() => [200, sandbox()]);
	for (const image of ["ghcr.io/parcha-ai/agentrun-box:87f44537b8b7", "ubuntu:24.04", "python@sha256:abc"]) await imaged.host.create(request({ image, backstopAt }), CTX);
	assert.deepEqual(
		imaged.calls.map((call) => call.body),
		["ghcr.io/parcha-ai/agentrun-box:87f44537b8b7", "ubuntu:24.04", "python@sha256:abc"].map((image) => ({ image, timeout_minutes: 60, metadata: LABELS })),
	);
});

test("create is sent again on no answer under the same Idempotency-Key and body, so Groundbox starts one sandbox", async () => {
	let sent = 0;
	const { calls, host } = hostOf(() => (++sent === 1 ? [503, refusal("no_capacity", "No box has room right now")] : [200, sandbox()]));
	assert.deepEqual(await host.create(request(), CTX), { id: ID });
	assert.equal(calls.length, 2);
	assert.deepEqual(calls[1].body, calls[0].body);
	assert.equal(calls[1].headers["Idempotency-Key"], calls[0].headers["Idempotency-Key"]);
});

test("create's refusals: the API's code as the adapter's, in its words and never the key; a sandbox Groundbox could not start; a label its metadata can't hold", async () => {
	const refused = async (status, code, message) => {
		// A 429 is waited out within the call's bound (the tests below): its pauses here are none.
		const { host } = hostOf(() => [status, refusal(code, message)], fakeCommands(), { pause: async () => {} });
		return host.create(request(), CTX).then(
			() => assert.fail("create answered"),
			(error) => error,
		);
	};
	const capped = await refused(429, "concurrency_limit", "This team can run 5 sandboxes at once");
	assert.deepEqual([capped.code, capped.rateLimited], ["limit", undefined]);
	assert.match(capped.message, /^POST \/v1\/sandboxes answered 429 concurrency_limit: This team can run 5 sandboxes at once; still refused after \d+ tries/);
	assert.equal((await refused(402, "insufficient_balance", "Add credits")).code, "limit");
	assert.equal((await refused(401, "unauthorized", "Unknown API key")).code, "denied");
	assert.equal((await refused(402, "paid_plan_required", "Sandboxes need the paid plan")).code, "denied");
	assert.equal((await refused(403, "missing_scope", "This key lacks sandboxes:write")).code, "denied");
	assert.equal((await refused(400, "bad_request", "template: no such template")).code, "invalid");
	assert.equal((await refused(409, "idempotency_key_reused", "This Idempotency-Key was used for a different request")).code, "refused");
	for (const error of [capped, await refused(401, "unauthorized", "Unknown API key")]) assert.doesNotMatch(error.message, new RegExp(KEY));
	const failed = hostOf(() => [200, sandbox({ status: "failed", stop_reason: "error" })]);
	await assert.rejects(failed.host.create(request(), CTX), (error) => error.code === "vendor" && /did not start sbx_0123456789ab: its status is failed \(error\)/.test(error.message));
	const long = hostOf(() => assert.fail("the API was called"));
	await assert.rejects(long.host.create(request({ labels: { ...LABELS, "agentrun.computer.network": `allow:${"a".repeat(600)}` } }), CTX), (error) => error.code === "limit" && /agentrun\.computer\.network holds 606/.test(error.message));
});

test("get reads Groundbox's statuses as the adapter's, an ended sandbox's record as none, and a 404 as not found", async () => {
	const states = { queued: "starting", starting: "starting", resuming: "starting", running: "running", pausing: "stopped", paused: "stopped", shutting_down: "stopped", shut_down: "stopped", stopping: "gone" };
	for (const [status, state] of Object.entries(states)) {
		const { calls, host } = hostOf(() => [200, sandbox({ status })]);
		assert.deepEqual(await host.get(ID, CTX), { id: ID, labels: LABELS, state, createdAt: new Date("2026-11-18T00:00:00.000Z"), resources: SIZE }, status);
		assert.deepEqual([calls[0].method, calls[0].path], ["GET", `/v1/sandboxes/${ID}`]);
	}
	for (const status of ["stopped", "failed"]) assert.equal(await hostOf(() => [200, sandbox({ status })]).host.get(ID, CTX), undefined, `${status} is a record of a sandbox that will not come back`);
	// A status this host does not know is there and not running, so the janitor still ends it.
	const unknown = await hostOf(() => [200, sandbox({ status: "migrating" })]).host.get(ID, CTX);
	assert.deepEqual([unknown.state, unknown.why], ["stopped", "Groundbox reads its status as migrating"]);
	await assert.rejects(hostOf(() => [404, refusal("not_found", "No sandbox sbx_0123456789ab")]).host.get(ID, CTX), (error) => error.code === "not_found");
});

test("a sandbox's size is the one Groundbox says it gave, read from its answer: its computer's time is priced by it, whatever the spec asked", async () => {
	// The spec named no size: Groundbox chose one, and only its answer says which.
	const chosen = await hostOf(() => [200, sandbox({ cpus: 2, memory_gb: 8, disk_gb: 20 })]).host.get(ID, CTX);
	assert.deepEqual(chosen.resources, { cpus: 2, memoryMb: 8192, diskGb: 20 });
	// The answer is read over the request: a size Groundbox gave other than the one asked is the one billed.
	const { host } = hostOf((method) => [200, method === "POST" ? sandbox({ status: "starting" }) : sandbox({ cpus: 4, memory_gb: 16, disk_gb: 40 })]);
	await host.create(request({ cpus: 2, memoryMb: 4096 }), CTX);
	assert.deepEqual((await host.get(ID, CTX)).resources, { cpus: 4, memoryMb: 16_384, diskGb: 40 });
	// A listing's machines carry it too, so a computer found again by its name keeps its size.
	const listed = await hostOf(() => [200, { data: [sandbox({ cpus: 6, memory_gb: 12, disk_gb: 20 })], next_cursor: null }]).host.list(LABELS, CTX);
	assert.deepEqual(listed[0].resources, { cpus: 6, memoryMb: 12_288, diskGb: 20 });
	// A figure the answer does not give, or gives as no whole positive number, is none: never a guess.
	const partial = await hostOf(() => [200, sandbox({ cpus: undefined, memory_gb: "4", disk_gb: 0 })]).host.get(ID, CTX);
	assert.equal(partial.resources, undefined);
	const some = await hostOf(() => [200, sandbox({ memory_gb: null })]).host.get(ID, CTX);
	assert.deepEqual(some.resources, { cpus: 2, diskGb: 20 });
});

test("list is one listing of the live sandboxes that carry every label, the labels as the API's metadata filter, every page", async () => {
	const query = "live=true&limit=200&metadata%5Bagentrun.computer%5D=1&metadata%5Bagentrun.computer.name%5D=computer-0123456789ab";
	const pages = {
		[query]: { data: [sandbox({ id: "sbx_a" }), sandbox({ id: "sbx_starting", status: "starting" })], next_cursor: "page 2" },
		[`${query}&cursor=page%202`]: { data: [sandbox({ id: "sbx_kept", status: "shut_down" }), sandbox({ id: "sbx_going", status: "stopping" })], next_cursor: null },
	};
	const { calls, host } = hostOf((method, path) => [200, pages[path.split("?")[1]]]);
	const listed = await host.list(LABELS, CTX);
	assert.deepEqual(
		listed.map(({ id, state }) => [id, state]),
		[["sbx_a", "running"], ["sbx_starting", "starting"], ["sbx_kept", "stopped"], ["sbx_going", "gone"]],
	);
	assert.deepEqual(calls.map((call) => call.path), [`/v1/sandboxes?${query}`, `/v1/sandboxes?${query}&cursor=page%202`]);
	// With no label asked, every live sandbox of the team; a listing that fails fails the list.
	const all = hostOf(() => [200, { data: [], next_cursor: null }]);
	await all.host.list({}, CTX);
	assert.equal(all.calls[0].path, "/v1/sandboxes?live=true&limit=200");
	await assert.rejects(hostOf(() => [200, { data: "nothing" }]).host.list(LABELS, CTX), /a page that is not a list of sandboxes/);
	await assert.rejects(hostOf(() => [401, refusal("unauthorized", "Unknown API key")]).host.list(LABELS, CTX), (error) => error.code === "denied");
});

test("delete deletes the sandbox, and one Groundbox no longer has is not found, which the adapter reads as done", async () => {
	const { calls, host } = hostOf(() => [200, sandbox({ status: "stopped", stop_reason: "deleted" })]);
	await host.delete(ID, CTX);
	assert.deepEqual([calls[0].method, calls[0].path], ["DELETE", `/v1/sandboxes/${ID}`]);
	await assert.rejects(hostOf(() => [404, refusal("not_found", "No sandbox")]).host.delete(ID, CTX), (error) => error.code === "not_found");
});

test("upload puts the bytes through the files API; extend sends the whole metadata back with the deadline label alone changed", async () => {
	const stored = { ...LABELS, "agentrun.computer.deadline": "2026-11-18T00:30:00.000Z", team: "research" };
	const { calls, host } = hostOf((method) => (method === "PUT" ? [200, { path: "/tmp/agentrun-computerd-0123", size_bytes: 3 }] : [200, sandbox({ metadata: stored })]));
	await host.upload(ID, "/tmp/agentrun-computerd-0123", new Uint8Array([1, 2, 3]), CTX);
	assert.deepEqual([calls[0].method, calls[0].path, [...calls[0].body]], ["PUT", `/v1/sandboxes/${ID}/files?path=%2Ftmp%2Fagentrun-computerd-0123`, [1, 2, 3]]);
	await host.extend(ID, new Date("2026-11-18T00:45:00.000Z"), CTX);
	assert.deepEqual([calls[1].method, calls[2].method, calls[2].path], ["GET", "PATCH", `/v1/sandboxes/${ID}`]);
	assert.deepEqual(calls[2].body, { metadata: { ...stored, "agentrun.computer.deadline": "2026-11-18T00:45:00.000Z" } });
});

test("exec starts argv as a resumable command under the fifo's sh, its output as base64, the key on the upgrade alone; a write is one answered call into the fifo; stderr apart, the exit code", async (t) => {
	const { calls, host, streams } = hostOf(() => undefined);
	t.after(streams.stopAll);
	const proc = await host.exec(ID, ["sh", "-c", 'read -r line; echo "got $line and $1"; echo "to stderr" >&2; exit 7', "sh", "it's"], CTX);
	const [opened] = streams.opened;
	assert.equal(opened.url, `wss://api.example.test/v1/sandboxes/${ID}/exec/stream`);
	assert.deepEqual(opened.headers, { Authorization: `Bearer ${KEY}` });
	const { args, ...start } = opened.sent[0];
	assert.deepEqual(start, { type: "start", resumable: true, encoding: "base64", timeout_s: 30 * 24 * 3600 });
	const dir = args[4];
	assert.match(dir, /^\/tmp\/\.agentrun-exec-[0-9a-f]{16}$/);
	assert.deepEqual([args[0], args[1], args[3], ...args.slice(5)], ["sh", "-c", "sh", "sh", "-c", 'read -r line; echo "got $line and $1"; echo "to stderr" >&2; exit 7', "sh", "it's"]);
	const text = "héllo \r wörld \u{1F600} ﻿ end\n";
	await proc.write(Buffer.from(text));
	// No end of stdin: a fifo held open has none, and end() answers all the same.
	await proc.end();
	assert.deepEqual([await textOf(proc.stdout), await textOf(proc.stderr), await proc.wait()], [`got ${text.trimEnd()} and it's\n`, "to stderr\n", 7]);
	const writes = calls.filter((call) => call.path === `/v1/sandboxes/${ID}/exec`);
	// The write's script, its directory and its bytes, in env alone: Groundbox says it never writes env's values down.
	assert.deepEqual(
		writes.map(({ body: { args, ...rest } }) => [args.slice(0, 2), args.slice(3), rest]),
		[[["sh", "-c"], ["sh", dir], { timeout_s: 60, env: { AGENTRUN_WRITE_B64: Buffer.from(text).toString("base64") } }]],
	);
	assert.equal(existsSync(dir), false, "the sh removed its directory, with its fifo and its pid record");
	assert.doesNotMatch(JSON.stringify(opened.sent), new RegExp(KEY));
	await assert.rejects(proc.write(Buffer.from("a secret line\n")), (error) => !/secret/.test(error.message));
});

test("a write of 64 KiB, the most that rides in env, and one byte more, which is stdin, both reach the command whole", async (t) => {
	for (const [size, inEnv] of [[64 * 1024, true], [64 * 1024 + 1, false]]) {
		const { calls, host, streams } = hostOf(() => undefined);
		t.after(streams.stopAll);
		const bytes = Buffer.alloc(size, "0123456789\n");
		const proc = await host.exec(ID, ["head", "-c", String(size)], CTX);
		await proc.write(bytes);
		const out = Buffer.concat(await Array.fromAsync(proc.stdout, (chunk) => Buffer.from(chunk)));
		assert.ok(out.equals(bytes), `${size} bytes came back as they were written`);
		const { body } = calls.find((call) => call.path.endsWith("/exec"));
		assert.deepEqual([body.env !== undefined, body.stdin_base64 !== undefined], [inEnv, !inEnv]);
	}
});

test("an empty write sends nothing and holds nothing up; a write of NULs, control characters and a character cut in two reaches the command whole", { timeout: 30_000 }, async (t) => {
	const { calls, host, streams } = hostOf(() => undefined);
	t.after(streams.stopAll);
	// A command's input is text (framedExec decodes it for every vendor): every character below U+0080, then one of four bytes.
	const bytes = Buffer.concat([Buffer.from(Array.from({ length: 128 }, (_, at) => at)), Buffer.from("\u{1F600}")]);
	const proc = await host.exec(ID, ["head", "-c", String(bytes.length)], CTX);
	await proc.write(Buffer.alloc(0));
	assert.equal(calls.filter((call) => call.path.endsWith("/exec")).length, 0, "no call for no bytes");
	await proc.write(bytes.subarray(0, 130));
	await proc.write(bytes.subarray(130));
	const out = Buffer.concat(await Array.fromAsync(proc.stdout, (chunk) => Buffer.from(chunk)));
	assert.deepEqual([...out], [...bytes]);
	assert.equal(await proc.wait(), 0);
});

test("a long write goes in calls of at most 256 KiB, one after another, and every byte comes back as it was written", async (t) => {
	const { calls, host, streams } = hostOf(() => undefined);
	t.after(streams.stopAll);
	const text = `x${"\u{1F600}".repeat(100_000)}${"\u0000".repeat(150_000)}\r\n`;
	const bytes = Buffer.from(text);
	const proc = await host.exec(ID, ["head", "-c", String(bytes.length)], CTX);
	await proc.write(bytes);
	const out = Buffer.concat(await Array.fromAsync(proc.stdout, (chunk) => Buffer.from(chunk)));
	assert.ok(out.equals(bytes), "every byte came back as it was written");
	assert.equal(await proc.wait(), 0);
	const sizes = calls.filter((call) => call.path.endsWith("/exec")).map((call) => Buffer.from(call.body.stdin_base64 ?? call.body.env.AGENTRUN_WRITE_B64, "base64").length);
	assert.deepEqual(sizes, [262_144, 262_144, bytes.length - 524_288]);
	// One variable holds 128 KiB on Linux: a long write is the command's stdin, a short one its env.
	assert.deepEqual(calls.filter((call) => call.path.endsWith("/exec")).map((call) => call.body.env === undefined), [true, true, false]);
});

test("a socket that goes while the command runs is no end: another attaches from the position read to, no output lost or read twice, and writes go on meanwhile", { timeout: 30_000 }, async (t) => {
	const { host, streams } = hostOf(() => undefined);
	t.after(streams.stopAll);
	const proc = await host.exec(ID, ["sh", "-c", 'while read -r l; do echo "echo $l"; [ "$l" = end ] && exit 0; done'], CTX);
	let read = "";
	let ended = false;
	let more = () => {};
	const reading = (async () => {
		try {
			for await (const chunk of proc.stdout) {
				read += Buffer.from(chunk).toString();
				more();
			}
		} finally {
			ended = true;
			more();
		}
	})();
	/** Answers once what was read holds text: woken by each chunk and by the stream's end, never by a clock; fails if the stream ends without it. */
	const until = async (text) => {
		while (!read.includes(text)) {
			assert.ok(!ended, `stdout ended without ${JSON.stringify(text)}: it read ${JSON.stringify(read)}`);
			await new Promise((done) => (more = done));
		}
	};
	await proc.write(Buffer.from("a\n"));
	await until("echo a\n");
	streams.drop();
	// Written with no socket at all: the write is its own call, and what it wrote is read once a socket is back.
	await proc.write(Buffer.from("b\n"));
	await until("echo b\n");
	streams.drop();
	await proc.write(Buffer.from("end\n"));
	assert.equal(await proc.wait(), 0);
	await reading;
	assert.equal(read, "echo a\necho b\necho end\n");
	const execId = [...streams.commands.keys()][0];
	// Each position counts the start's mark (a line of 32 bytes on stderr) and the output read before the drop: 32 + 7, then 39 + 7.
	const mark = Buffer.byteLength(markOf(streams.opened[0].sent[0].args[4]));
	assert.equal(mark, 32);
	assert.deepEqual(
		streams.opened.slice(1).map(({ sent }) => sent[0]),
		[
			{ type: "attach", exec_id: execId, seq: mark + 7, encoding: "base64" },
			{ type: "attach", exec_id: execId, seq: mark + 14, encoding: "base64" },
		],
	);
	// A socket dropped to open another is never closed with 1000, which would end the command.
	assert.deepEqual(streams.opened.map(({ closed }) => closed), [1006, 1006, 1000]);
});

test("a stream that cannot be read on because the sandbox is gone fails at once, in words; output Groundbox no longer keeps fails it too", async (t) => {
	let answer = [404, refusal("not_found", `No sandbox ${ID}`)];
	const { host, streams } = hostOf(() => answer);
	t.after(streams.stopAll);
	for (const [code, words] of [["not_found", /No sandbox/], ["gone", /Groundbox reads the sandbox as "stopped"/]]) {
		streams.refuse(false);
		const proc = await host.exec(ID, ["sleep", "600"], CTX);
		if (code === "gone") answer = [200, sandbox({ status: "stopped" })];
		streams.refuse(true);
		streams.drop();
		await assert.rejects(proc.wait(), (error) => error.code === code && words.test(error.message) && !error.message.includes(KEY));
	}
	// A stream whose socket says `skipped`: part of the output is lost, so the stream is broken, never patched over.
	const listeners = {};
	const socket = { readyState: 1, bufferedAmount: 0, addEventListener: (type, listener) => (listeners[type] = listener), send() {}, close() {} };
	const lossy = hostOf(() => undefined, { opened: [], webSocket: () => socket });
	// The listeners are on the socket before the start's first await.
	const starting = lossy.host.exec(ID, ["true"], CTX);
	listeners.open({});
	listeners.message({ data: JSON.stringify({ type: "started", exec_id: "ex_0123456789abcdef" }) });
	const proc = await starting;
	listeners.message({ data: JSON.stringify({ type: "skipped", bytes: 10, seq: 10 }) });
	await assert.rejects(proc.wait(), /no longer keeps 10 bytes of the command's output/);
});

test("a stream that does not start says why: the sandbox read for a refused upgrade, the stream's own error by its code, the call's bound for one that never opens", async (t) => {
	const refused = (route) => {
		const streams = fakeCommands();
		streams.refuse(true);
		return hostOf(route, streams).host.exec(ID, ["true"], CTX);
	};
	await assert.rejects(refused(() => [404, refusal("not_found", `No sandbox ${ID}`)]), (error) => error.code === "not_found" && /the command stream failed/.test(error.message) && !error.message.includes(KEY));
	await assert.rejects(refused(() => [200, sandbox({ status: "paused" })]), /Groundbox reads the sandbox as "paused"/);
	const stub = (onOpen) => {
		const listeners = {};
		const socket = { readyState: 1, bufferedAmount: 0, addEventListener: (type, listener) => (listeners[type] = listener), send: () => onOpen?.(listeners), close() {} };
		const webSocket = () => {
			queueMicrotask(() => listeners.open?.({}));
			return socket;
		};
		return { opened: [], webSocket };
	};
	const saying = stub((listeners) => listeners.message({ data: JSON.stringify({ type: "error", message: "Sandbox sbx_0123456789ab is paused", code: "conflict" }) }));
	await assert.rejects(hostOf(() => undefined, saying).host.exec(ID, ["true"], CTX), (error) => error.code === "refused" && /Groundbox ended the command: Sandbox sbx_0123456789ab is paused/.test(error.message));
	// No `started` within the call's bound (an image with no Node runs no resumable command): the call's timeout. The
	// bound is 10 minutes, past the test's own timeout, so only the mocked clock can reach it.
	t.mock.timers.enable({ apis: ["setTimeout"] });
	clockedTimeouts(t);
	const refusedAtBound = assert.rejects(hostOf(() => undefined, stub()).host.exec(ID, ["true"], { timeoutMs: 600_000 }), (error) => error.name === "TimeoutError");
	await turn();
	t.mock.timers.tick(600_000);
	await firedOnMockedClock(refusedAtBound);
});

test("kill is the shared pid kill of the sh's recorded pid, as root: the command and every process under it end, wait answers, and its directory goes", async (t) => {
	if (!CAN_KILL) return t.skip("needs /proc and root (or passwordless sudo)");
	const { calls, host, streams } = hostOf(() => undefined);
	t.after(streams.stopAll);
	const proc = await host.exec(ID, ["sh", "-c", "sleep 600 & sleep 600"], CTX);
	const dir = streams.opened[0].sent[0].args[4];
	const { child } = [...streams.commands.values()][0];
	await proc.kill();
	assert.equal(await proc.wait(), 137);
	const kill = calls.findLast((call) => call.path.endsWith("/exec")).body;
	assert.deepEqual([kill.args.slice(0, 2), kill.args.slice(3, 5), kill.stdin_base64], [["sh", "-c"], ["sh", dir], undefined]);
	assert.equal(existsSync(dir), false, "the kill removed the command's directory");
	// wait answered once every process of the group had closed the command's output, which a killed process does as it
	// exits. Its parent, or init when the parent died first, reaps it a moment later, and a process that has closed its
	// files can still read as running until it is a zombie: the group gets 2 s, and one the kill missed runs on past it.
	for (let at = 0; at < 100 && runningIn(child.pid).length > 0; at++) await new Promise((done) => setTimeout(done, 20));
	assert.deepEqual(runningIn(child.pid), [], "nothing of the command's process group is left running");
});

test("the exec passes every check of the exec pre-check, over the command stream's own messages", async (t) => {
	if (!CAN_KILL) return t.skip("needs /proc and root (or passwordless sudo)");
	const { host, streams } = hostOf(() => undefined);
	t.after(streams.stopAll);
	const report = await checkExecStream(host, ID, { longMs: 2_000, stepMs: 5_000, largeBytes: 1024 * 1024, largeMs: 30_000, unreadMs: 1_000 });
	assert.equal(report.pass, true, formatExecStream(report));
});

test("Groundbox conformance supplies fresh Archil folders only with the opt-in, live switch and disk settings", async () => {
	const { mountFor } = await import("../dist/conformance/groundbox.js");
	const objects = fakeObjects();
	const disk = {
		COMPUTER_ARCHIL_DISK: ARCHIL_SPEC.mount.disk,
		COMPUTER_ARCHIL_REGION: ARCHIL_SPEC.mount.region,
		COMPUTER_ARCHIL_TOKEN: ARCHIL_SPEC.mount.token,
		COMPUTER_ARCHIL_API_KEY: "fake-test-key",
		COMPUTER_ARCHIL_S3_URL: "https://s3.test.us-east-1.aws.archil.com",
	};
	const options = (env) => ({ env, archil: { objects } });
	const enabled = { [ENV.live]: "1", [ENV.archilMount]: "1" };
	assert.equal(await mountFor("archil", options({ ...disk, [ENV.live]: "1" })), undefined);
	assert.equal(await mountFor("archil", options(enabled)), undefined);
	assert.equal(await mountFor("bind", options({ ...enabled, ...disk })), undefined);
	await assert.rejects(mountFor("archil", options({ ...disk, [ENV.archilMount]: "1" })), /AGENTRUN_COMPUTER_LIVE_GROUNDBOX/);
	const folders = [];
	for (const kind of ["linux", "desktop"]) {
		const folder = await mountFor("archil", options({ ...disk, ...enabled, [ENV.kind]: kind }));
		assert.equal(folder.mount.disk, disk.COMPUTER_ARCHIL_DISK);
		folders.push(folder.mount.folder);
		await folder.write("test.txt", Buffer.from("hello"));
		assert.equal(Buffer.from(await folder.read("test.txt")).toString(), "hello");
		await folder.close();
		assert.equal(objects.objects.size, 0);
	}
	assert.notEqual(folders[0], folders[1]);
});

test("the conformance module reads COMPUTER_GROUNDBOX_* alone, after its live switch; the sweep's host needs none and its scope never shows the key", async () => {
	assert.throws(() => settingsFromEnv({ GROUNDBOX_API_KEY: KEY }), (error) => /set COMPUTER_GROUNDBOX_API_KEY/.test(error.message) && !error.message.includes(KEY));
	const env = { [ENV.key]: KEY };
	assert.deepEqual(settingsFromEnv({ ...env, GROUNDBOX_ARCHIL_MOUNT: "1" }), { apiKey: KEY });
	assert.deepEqual(settingsFromEnv({ ...env, COMPUTER_GROUNDBOX_ARCHIL_MOUNT: "1" }), { apiKey: KEY, archilMount: "1" });
	assert.deepEqual(settingsFromEnv({ ...env, [ENV.apiUrl]: API, [ENV.user]: "3000:3000" }), { apiKey: KEY, apiUrl: API, daemonUser: "3000:3000" });
	assert.deepEqual(settingsFromEnv({ ...env, [ENV.kind]: "desktop" }), { apiKey: KEY, kind: "desktop" });
	await assert.rejects(createProvider({ env }), /set AGENTRUN_COMPUTER_LIVE_GROUNDBOX=1/);
	assert.equal((await createProvider({ env: { ...env, [ENV.live]: "1" } })).capabilities().maxLifetimeMs, 30 * 60_000);
	assert.equal((await createHost({ env })).descriptor.id, "groundbox");
	assert.match(await conformanceImage({ env: {} }), /^ghcr\.io\/parcha-ai\/agentrun-box:[0-9a-f]{12}$/);
	assert.equal(await conformanceImage({ env: { [ENV.image]: "python-ml" } }), "python-ml");
	assert.equal(await conformanceImage({ env: { [ENV.image]: "default" } }), "default");
	assert.match(sweepScope({ env }), /sha256:[0-9a-f]{12} at https:\/\/api\.groundbox\.dev\/v1/);
	assert.doesNotMatch(sweepScope({ env }), new RegExp(KEY));
});

test("kind desktop: the box image's X server and window manager through the daemon, the screen, pointer, keys and apps declared, and Groundbox's own image refused for it", async () => {
	const descriptorKinds = GROUNDBOX.capabilities.map((one) => [one.kind, one.options ?? {}]);
	assert.deepEqual(descriptorKinds, [["linux", {}], ["desktop", { kind: "desktop" }]]);
	const desktop = new GroundboxProvider({ apiKey: KEY, daemonPath: "/nonexistent/computerd", kind: "desktop" });
	const capabilities = desktop.capabilities();
	assert.equal(capabilities.kind, "desktop");
	assert.deepEqual(capabilities.groups, ["exec", "files", "processes", "screen", "input.pointer", "input.keys", "apps"]);
	assert.equal(desktop.host.facts.windowManager, true);
	// The same box image for both kinds.
	assert.match((await desktop.prepareImage()).value, /^ghcr\.io\/parcha-ai\/agentrun-box:[0-9a-f]{12}$/);
	const fields = (provider, spec) => provider.host.check(spec).map((one) => one.field);
	assert.deepEqual(fields(desktop, { image: "default" }), ["image"]);
	assert.match(desktop.host.check({ image: "default" })[0].message, /lacks \(xfwm4\): name the box image, ghcr\.io\/parcha-ai\/agentrun-box:/);
	for (const image of ["ghcr.io/parcha-ai/agentrun-box:87f44537b8b7", "my-desktop", "ghcr.io/org/desktop:1"]) assert.deepEqual(fields(desktop, { image }), [], image);
	// Kind linux still takes Groundbox's own image.
	assert.deepEqual(fields(new GroundboxProvider({ apiKey: KEY, daemonPath: "/nonexistent/computerd" }), { image: "default" }), []);
	assert.throws(() => new GroundboxProvider({ apiKey: KEY, kind: "phone" }), /kind is desktop or linux/);
});

/** Sockets scripted by the test: each records what was sent to it and how it was closed, and never closes on its own. */
function scriptedSockets() {
	const opened = [];
	const webSocket = () => {
		const listeners = {};
		const socket = {
			readyState: 1,
			bufferedAmount: 0,
			sent: [],
			closed: [],
			addEventListener: (type, listener) => (listeners[type] = listener),
			send: (text) => socket.sent.push(JSON.parse(text)),
			// A peer that is gone answers no close frame: the close event never comes unless the test emits it.
			close: (code) => socket.closed.push(code),
			emit: (type, event = {}) => listeners[type]?.(event),
			say: (message) => listeners.message?.({ data: JSON.stringify(message) }),
		};
		opened.push(socket);
		queueMicrotask(() => socket.emit("open"));
		return socket;
	};
	return { opened, webSocket, exec: undefined, stopAll: () => {} };
}

const out = (text, seq) => ({ type: "stdout", data: Buffer.from(text).toString("base64"), seq });
const err = (text, seq) => ({ type: "stderr", data: Buffer.from(text).toString("base64"), seq });
/** START_SCRIPT's mark for the command whose directory is `dir`: one line naming the directory's random hex, put on stderr once its directory, fifo and pid record are made. */
const markOf = (dir) => `agentrun-ready:${dir.slice(dir.lastIndexOf("-") + 1)}\n`;
/** The mark as one stderr chunk, with what follows it. */
const marked = (dir, text = "", seq = Buffer.byteLength(markOf(dir) + text)) => err(markOf(dir) + text, seq);
/** One turn of the event loop: what a promise or a stream moves on to next has run. No clock. */
const turn = () => new Promise(setImmediate);
/**
 * AbortSignal.timeout on the test's clock. Node's mock timers leave it on the real one, so a call's bound (made with it)
 * would wait real time; this one fires at the mocked setTimeout's tick. Enable the mock timers first.
 */
const clockedTimeouts = (t) =>
	t.mock.method(AbortSignal, "timeout", (ms) => {
		const controller = new AbortController();
		setTimeout(() => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), ms);
		return controller.signal;
	});
/** The words a bound left on the real clock fails with. */
const MOCKED_CLOCK = "the stream bound fired on the mocked clock, not real time";
/**
 * Waits on `settled` (the refusal at a bound just ticked past) for at most 5 s of real time. A bound still on the real
 * clock fails here in words, not at the test's timeout. The deadline is a setInterval, which stays real while only
 * setTimeout is mocked.
 */
const firedOnMockedClock = async (settled) => {
	const started = performance.now();
	let deadline;
	try {
		await Promise.race([settled, new Promise((_, fail) => (deadline = setInterval(() => fail(new Error(`${MOCKED_CLOCK}: no refusal within 5 s of real time`)), 5_000)))]);
	} finally {
		clearInterval(deadline);
	}
	assert.ok(performance.now() - started < 5_000, MOCKED_CLOCK);
};

/** What `promise` gives, or a failure naming `what` once `ms` have passed: a process that never ends fails its test. */
const within = async (promise, what, ms = 10_000) => {
	let timer;
	try {
		return await Promise.race([promise, new Promise((_, fail) => (timer = setTimeout(() => fail(new Error(`no ${what} within ${ms} ms`)), ms)))]);
	} finally {
		clearTimeout(timer);
	}
};
/** SIGKILL to the process group `child` leads (spawned detached), so nothing it started outlives a test. */
const stopGroup = (child) => {
	try {
		process.kill(-child.pid, "SIGKILL");
	} catch {
		// Gone already.
	}
};

test("a socket gone silent with no close is let go at once: another attaches from the position read to, once, and the old one's later messages and close are ignored", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const streams = scriptedSockets();
	const { host } = hostOf(() => undefined, streams, { streamBounds: { silenceMs: 100 } });
	const starting = host.exec(ID, ["sh", "-c", "echo a; sleep 1; echo b"], CTX);
	const [first] = streams.opened;
	await turn();
	first.say({ type: "started", exec_id: "ex_0123456789abcdef" });
	const proc = await starting;
	const reading = textOf(proc.stdout);
	first.say(out("a\n", 2));
	t.mock.timers.tick(99);
	assert.equal(streams.opened.length, 1, "not let go before the silence bound");
	// No heartbeat and no close: the watchdog lets the socket go and attaches on a new one without waiting for a close.
	t.mock.timers.tick(1);
	assert.equal(streams.opened.length, 2, "a second socket, with no close from the first");
	assert.deepEqual(first.closed, [4000]);
	const [, second] = streams.opened;
	await turn();
	assert.deepEqual(second.sent, [{ type: "attach", exec_id: "ex_0123456789abcdef", seq: 2, encoding: "base64" }]);
	// The old socket wakes up late: what it says is not read, and its close opens no other socket.
	first.say(out("stale\n", 8));
	first.emit("close", { code: 1006 });
	assert.equal(streams.opened.length, 2, "the late close opened no third socket");
	second.say(out("b\n", 4));
	second.say({ type: "exit", exit_code: 0 });
	assert.equal(await proc.wait(), 0);
	assert.equal(await reading, "a\nb\n");
});

test("a socket silent from its `started` on, with no output, heartbeat or close, is let go too: another attaches from the start of the output", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const streams = scriptedSockets();
	const { host } = hostOf(() => undefined, streams, { streamBounds: { silenceMs: 100 } });
	const starting = host.exec(ID, ["sh", "-c", "sleep 1; echo a"], CTX);
	const [first] = streams.opened;
	await turn();
	first.say({ type: "started", exec_id: "ex_0123456789abcdef" });
	const proc = await starting;
	const reading = textOf(proc.stdout);
	t.mock.timers.tick(100);
	assert.equal(streams.opened.length, 2, "a second socket, after `started` alone and silence");
	assert.deepEqual(first.closed, [4000]);
	const [, second] = streams.opened;
	await turn();
	assert.deepEqual(second.sent, [{ type: "attach", exec_id: "ex_0123456789abcdef", seq: 0, encoding: "base64" }]);
	second.say(out("a\n", 2));
	second.say({ type: "exit", exit_code: 0 });
	assert.equal(await proc.wait(), 0);
	assert.equal(await reading, "a\n");
});

test("output the reader has not taken is bounded: past the high mark the socket is let go, and reading resumes from the position read to once the reader catches up", { timeout: 30_000 }, async () => {
	const streams = scriptedSockets();
	const { host } = hostOf(() => undefined, streams, { streamBounds: { queueHighBytes: 200_000, queueLowBytes: 50_000 } });
	const starting = host.exec(ID, ["yes"], CTX);
	const [first] = streams.opened;
	await turn();
	first.say({ type: "started", exec_id: "ex_0123456789abcdef" });
	const proc = await starting;
	// Nobody reads stdout. The first chunks fill the stdout stream's own buffer; then the output queued here passes the
	// 200 kB mark with the chunk that ends at 350 kB, and the socket is let go there with the command running: the last
	// chunk it then says is not queued.
	const chunks = Array.from({ length: 8 }, (_, i) => String.fromCharCode(97 + i).repeat(50_000));
	chunks.slice(0, 3).forEach((text, i) => first.say(out(text, (i + 1) * 50_000)));
	// One turn: the events move the chunks the stdout stream's buffer takes.
	await turn();
	assert.deepEqual(first.closed, []);
	// The queue's mark is checked as each chunk comes, so the socket is let go at once.
	chunks.slice(3).forEach((text, i) => first.say(out(text, (i + 4) * 50_000)));
	assert.deepEqual(first.closed, [4000]);
	// Anything the dropped socket still says is not queued, and its close opens no other.
	first.say(out("late", 400_004));
	first.emit("close", { code: 1006 });
	assert.equal(streams.opened.length, 1, "no socket while the reader is behind");
	// The reader catches up: a new socket attaches from the last position queued, and nothing is lost or read twice.
	const reading = textOf(proc.stdout);
	let second;
	// Bounded in turns, not time: a reconnect that never comes fails here in words instead of stalling the run.
	for (let turns = 0; (second = streams.opened[1]) === undefined || second.sent.length === 0; turns++) {
		assert.ok(turns < 1_000, "the reader caught up and no socket attached");
		await turn();
	}
	assert.deepEqual(second.sent, [{ type: "attach", exec_id: "ex_0123456789abcdef", seq: 350_000, encoding: "base64" }]);
	// The new socket reads on from there: the chunk the old one said after it was let go comes again, once.
	second.say(out(chunks[7], 400_000));
	second.say(out("end", 400_003));
	second.say({ type: "exit", exit_code: 0 });
	assert.equal(await proc.wait(), 0);
	assert.equal(await reading, `${chunks.join("")}end`);
});

/** A fifo the test holds open to read and write: a write into it never blocks, and read() answers what it was given. */
function heldFifo(path) {
	execFileSync("mkfifo", ["-m", "666", path]);
	const fd = openSync(path, constants.O_RDWR | constants.O_NONBLOCK);
	return {
		read: () => {
			const bytes = Buffer.alloc(4096);
			try {
				return bytes.subarray(0, readSync(fd, bytes)).toString();
			} catch (error) {
				if (error.code === "EAGAIN") return "";
				throw error;
			}
		},
		close: () => closeSync(fd),
	};
}

/** A process of the test's own and the pid record that names it, as a command's sh writes one: what a planted record would aim the kill at. */
function victim() {
	const child = spawn("sleep", ["600"], { stdio: "ignore" });
	const stat = readFileSync(`/proc/${child.pid}/stat`, "utf8");
	return { child, line: `${child.pid} ${stat.slice(stat.lastIndexOf(") ") + 2).split(" ")[19]}\n` };
}

/** Whether a process runs: its /proc stat is there and its state is no zombie, which a killed process is until it is reaped. */
function running(pid) {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		return !/^[ZX]/.test(stat.slice(stat.lastIndexOf(") ") + 2));
	} catch {
		return false;
	}
}

/**
 * A command whose sh made its directory and has since ended, removing it: the stream said `started` and the mark, and
 * whatever is at the path its start names now is the tool user's. Its writes and its kill run for real here (the
 * stand-in's POST .../exec).
 */
async function endedCommand() {
	const streams = { ...scriptedSockets(), exec: fakeCommands().exec };
	const { host } = hostOf(() => undefined, streams);
	const starting = host.exec(ID, ["cat"], CTX);
	await turn();
	const path = streams.opened[0].sent[0].args[4];
	streams.opened[0].say({ type: "started", exec_id: "ex_0123456789abcdef" });
	streams.opened[0].say(marked(path));
	return { path, proc: await starting };
}

test("a write and the kill wait for the mark the start's sh puts on stderr once its directory, fifo and pid record are made: none runs before it, the mark is no output, and a stream that ends with none lets them through", async () => {
	const steps = [];
	const streams = scriptedSockets();
	const { host } = hostOf((method, path, body) => (method === "POST" && path.endsWith("/exec") ? (steps.push(body.env === undefined ? "kill" : "write"), [200, { exit_code: 0, timed_out: false }]) : undefined), streams);
	const exec = async () => {
		const starting = host.exec(ID, ["cat"], CTX);
		const socket = streams.opened.at(-1);
		await turn();
		socket.say({ type: "started", exec_id: "ex_0123456789abcdef" });
		return { socket, proc: await starting };
	};
	const { socket, proc } = await exec();
	const stderr = textOf(proc.stderr);
	const wrote = proc.write(Buffer.from("x"));
	await turn();
	assert.deepEqual(steps, [], "a write before the mark waits for it");
	// The mark and the command's own stderr in one chunk: the mark is taken off, the rest is the command's.
	socket.say(marked(socket.sent[0].args[4], "its own\n"));
	await wrote;
	assert.deepEqual(steps, ["write"]);
	socket.say({ type: "exit", exit_code: 0 });
	assert.equal(await proc.wait(), 0);
	assert.equal(await stderr, "its own\n");

	// A start whose sh refused its path ends with no mark: its words are stderr whole, and the kill waiting then goes on
	// to its script, which finds no record.
	steps.length = 0;
	const refused = await exec();
	const words = textOf(refused.proc.stderr);
	const killing = refused.proc.kill();
	await turn();
	assert.deepEqual(steps, [], "a kill before the mark waits for it");
	refused.socket.say({ type: "stderr", data: Buffer.from("agentrun: it is already there\n").toString("base64"), seq: 30 });
	refused.socket.say({ type: "exit", exit_code: 126 });
	await killing;
	assert.deepEqual(steps, ["kill"]);
	assert.equal(await words, "agentrun: it is already there\n");
});

test("the mark is one whole line naming the command's own directory: stderr before it (a wrapper's warning, another command's mark) passes through and lets nothing go; a mark split across chunks, or sharing one with output after it, is taken off whole", async () => {
	const steps = [];
	const streams = scriptedSockets();
	const { host } = hostOf((method, path, body) => (method === "POST" && path.endsWith("/exec") ? (steps.push(body.env === undefined ? "kill" : "write"), [200, { exit_code: 0, timed_out: false }]) : undefined), streams);
	const exec = async () => {
		steps.length = 0;
		const starting = host.exec(ID, ["cat"], CTX);
		const socket = streams.opened.at(-1);
		await turn();
		socket.say({ type: "started", exec_id: "ex_0123456789abcdef" });
		return { socket, mark: markOf(socket.sent[0].args[4]), proc: await starting };
	};

	// A wrapper's warning first, then the mark split across two chunks, the second carrying the command's own stderr.
	const one = await exec();
	const stderr = textOf(one.proc.stderr);
	const wrote = one.proc.write(Buffer.from("x"));
	one.socket.say(err("sudo: unable to resolve host sbx\n", 32));
	await turn();
	assert.deepEqual(steps, [], "a warning before the mark lets no write go");
	one.socket.say(err(one.mark.slice(0, 20), 52));
	await turn();
	assert.deepEqual(steps, [], "half a mark lets no write go");
	one.socket.say(err(`${one.mark.slice(20)}its own\n`, 52 + one.mark.length - 20 + 8));
	await wrote;
	assert.deepEqual(steps, ["write"]);
	one.socket.say({ type: "exit", exit_code: 0 });
	assert.equal(await one.proc.wait(), 0);
	assert.equal(await stderr, "sudo: unable to resolve host sbx\nits own\n");

	// Another command's mark is no mark of this one's, and passes through; this one's, sharing a chunk with output after it, lets the kill go.
	const two = await exec();
	const words = textOf(two.proc.stderr);
	const killing = two.proc.kill();
	two.socket.say(err("agentrun-ready:0000000000000000\n", 32));
	await turn();
	assert.deepEqual(steps, [], "another command's mark lets no kill go");
	two.socket.say(err(`${two.mark}after\n`, 32 + two.mark.length + 6));
	await killing;
	assert.deepEqual(steps, ["kill"]);
	two.socket.say({ type: "exit", exit_code: 0 });
	await two.proc.wait();
	assert.equal(await words, "agentrun-ready:0000000000000000\nafter\n");

	// A stream that ends partway into what could have been the mark keeps those bytes: they are stderr, whole.
	const three = await exec();
	const cut = textOf(three.proc.stderr);
	three.socket.say(err("agentrun-re", 11));
	three.socket.say({ type: "exit", exit_code: 1 });
	assert.equal(await three.proc.wait(), 1);
	assert.equal(await cut, "agentrun-re");
});

test("a write never reaches a fifo the tool user planted at the path a command's start names: stdin of a command that ended goes nowhere", async (t) => {
	const plants = {
		// The fifo's own path before this fix: free for anyone in /tmp once the command's sh removed its fifo.
		"a fifo at the path": (path) => heldFifo(path),
		"a directory open to all, a fifo in it": (path) => {
			mkdirSync(path);
			chmodSync(path, 0o755);
			return heldFifo(join(path, "in"));
		},
		"a link to a 0700 directory of the same user, a fifo in it": (path) => {
			const target = mkdtempSync("/tmp/agentrun-planted-");
			t.after(() => rmSync(target, { recursive: true, force: true }));
			symlinkSync(target, path);
			return heldFifo(join(target, "in"));
		},
	};
	for (const [what, plant] of Object.entries(plants)) {
		const { path, proc } = await endedCommand();
		t.after(() => rmSync(path, { recursive: true, force: true }));
		const planted = plant(path);
		t.after(planted.close);
		await assert.rejects(proc.write(Buffer.from("a disk token\n")), (error) => !/token/.test(error.message), what);
		assert.equal(planted.read(), "", `${what}: the planted fifo was written to`);
	}
});

test("a kill never takes its target from a pid record the tool user planted at a command's path: the process it names lives on", async (t) => {
	if (!CAN_KILL) return t.skip("needs /proc and root (or passwordless sudo)");
	const plants = {
		// The record's own path before this fix: beside the fifo, in /tmp.
		"a record beside the path": (path, line) => writeFileSync(`${path}.pid`, line),
		"a directory open to all, a record in it": (path, line) => {
			mkdirSync(path);
			chmodSync(path, 0o755);
			writeFileSync(join(path, "pid"), line);
		},
		"a link to a 0700 directory of the same user, a record in it": (path, line) => {
			const target = mkdtempSync("/tmp/agentrun-planted-");
			t.after(() => rmSync(target, { recursive: true, force: true }));
			writeFileSync(join(target, "pid"), line);
			symlinkSync(target, path);
		},
	};
	for (const [what, plant] of Object.entries(plants)) {
		const { path, proc } = await endedCommand();
		t.after(() => rmSync(path, { recursive: true, force: true }));
		t.after(() => rmSync(`${path}.pid`, { force: true }));
		const { child, line } = victim();
		t.after(() => child.kill("SIGKILL"));
		plant(path, line);
		// The kill answers once its script has ended: a kill it sent has landed by then.
		await proc.kill();
		assert.ok(running(child.pid), `${what}: the planted record's process was killed`);
	}
});

/** The start, write and kill scripts as the host sends them (its write and its kill answered here, never run), and PID_KILL. */
async function sentScripts() {
	const steps = [];
	const streams = scriptedSockets();
	const { host } = hostOf((method, path, body) => (method === "POST" && path.endsWith("/exec") ? (steps.push(body.args), [200, { exit_code: 0, timed_out: false }]) : undefined), streams);
	const starting = host.exec(ID, ["true"], CTX);
	await turn();
	const startScript = streams.opened[0].sent[0].args[2];
	streams.opened[0].say({ type: "started", exec_id: "ex_0123456789abcdef" });
	streams.opened[0].say(marked(streams.opened[0].sent[0].args[4]));
	const proc = await starting;
	await proc.write(Buffer.from("x"));
	await proc.kill();
	const [[, , writeScript], [, , killScript, , , pidKill]] = steps;
	return { startScript, writeScript, killScript, pidKill };
}

/**
 * A directory of the test's under /tmp, gone at its end; bin(name, stand-ins) makes a directory in it of commands
 * (name: sh lines) to put first on PATH, and answers its path.
 */
function scratch(t) {
	const root = realpathSync(mkdtempSync("/tmp/agentrun-groundbox-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const bin = (name, commands) => {
		const dir = join(root, name);
		mkdirSync(dir);
		for (const [command, body] of Object.entries(commands)) writeFileSync(join(dir, command), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
		return dir;
	};
	return { root, bin };
}

/** Where a command is found on PATH now, before a stand-in of the same name shadows it. */
const real = (name) => execFileSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).trim();

test("the scripts, run by sh against paths of the test's: the start refuses a path already there; the write and the kill take only a directory the command's user owns with mode 0700, not through a link, and a fifo or record there of that user's", async (t) => {
	if (!HAS_PROC) return t.skip("needs /proc");
	const { startScript, writeScript, killScript, pidKill } = await sentScripts();
	// `id` answering another uid stands in for a directory and files of another user's, which this test can't make.
	const { root, bin } = scratch(t);
	const others = bin("other-user", { id: "echo 4242" });
	const sh = (script, args, { input = "", otherUser = false } = {}) =>
		spawnSync("sh", ["-c", script, "sh", ...args], { input, encoding: "utf8", timeout: 20_000, env: { ...process.env, ...(otherUser ? { PATH: `${others}:${process.env.PATH}` } : {}) } });
	let n = 0;
	const fresh = () => join(root, `c${++n}`);

	// The start: a path already there is never its own, and no mark; a path it makes is a 0700 directory holding the fifo
	// and the pid record before the mark, gone once the command ends.
	const taken = fresh();
	mkdirSync(taken, { mode: 0o700 });
	const refused = sh(startScript, [taken, "sh", "-c", "echo ran"]);
	assert.deepEqual([refused.status, refused.stdout], [126, ""]);
	assert.match(refused.stderr, /^agentrun: .* is already there/);
	const own = fresh();
	const ran = sh(startScript, [own, "sh", "-c", 'stat -c "%u %a" "$1"; [ -p "$1/in" ] && [ -s "$1/pid" ] && echo made', "sh", own]);
	assert.deepEqual([ran.status, ran.stdout, ran.stderr], [0, `${process.getuid()} 700\nmade\n`, markOf(own)]);
	assert.equal(existsSync(own), false, "the start removed its directory");

	/** A directory at a fresh path the way the tool user might leave it, with `file` made in it by make(path). */
	const planted = (shape, file, make) => {
		const dir = fresh();
		const real = shape === "link" ? `${dir}-target` : dir;
		mkdirSync(real, { mode: 0o700 });
		if (shape === "open") chmodSync(real, 0o755);
		if (shape === "link") symlinkSync(real, dir);
		if (shape === "linked file") {
			make(`${dir}-file`);
			symlinkSync(`${dir}-file`, join(real, file));
		} else make(join(real, file));
		return dir;
	};
	const shapes = { open: {}, link: {}, "linked file": {}, "another user's": { otherUser: true } };

	// The write: into the fifo of its own directory, and nowhere else.
	const fifos = [];
	const fifo = (path) => fifos.push(heldFifo(path));
	t.after(() => fifos.forEach((one) => one.close()));
	const written = sh(writeScript, [planted("own", "in", fifo)], { input: "abc" });
	assert.equal(written.status, 0, written.stderr);
	assert.equal(fifos.at(-1).read(), "abc");
	for (const [shape, options] of Object.entries(shapes)) {
		const wrote = sh(writeScript, [planted(shape, "in", fifo)], { input: "a disk token", ...options });
		assert.equal(wrote.status, 4, `${shape}: ${wrote.stderr}`);
		assert.match(wrote.stderr, /is not the command's own/, shape);
		assert.equal(fifos.at(-1).read(), "", `${shape}: the planted fifo was written to`);
	}

	// The kill: refused before it reads a record that is not its own (exit 4, which comes before its kill line), so the
	// process the record names lives on.
	const { child, line } = victim();
	t.after(() => child.kill("SIGKILL"));
	for (const [shape, options] of Object.entries(shapes)) {
		const killed = sh(killScript, [planted(shape, "pid", (path) => writeFileSync(path, line)), pidKill], options);
		assert.equal(killed.status, 4, `${shape}: ${killed.stderr}`);
		assert.match(killed.stderr, /is not the command's own/, shape);
	}
	assert.ok(running(child.pid), "a planted record's process was killed");
	// With nothing at the path (the command ended): the write is exit 3 and the kill exit 0, at once, with no wait.
	assert.equal(sh(writeScript, [fresh()], { input: "x" }).status, 3);
	assert.equal(sh(killScript, [fresh(), pidKill]).status, 0);
});

test("a start whose fifo cannot be opened refuses with exit 126, like its other refusals, and leaves no directory behind", async (t) => {
	const { startScript } = await sentScripts();
	const { root, bin } = scratch(t);
	// A mkfifo that makes a directory where the fifo goes: the open of it for reading and writing fails.
	const broken = bin("broken-mkfifo", { mkfifo: 'mkdir "$3"' });
	const dir = join(root, "c1");
	const ran = spawnSync("sh", ["-c", startScript, "sh", dir, "sh", "-c", "echo ran"], { encoding: "utf8", timeout: 20_000, env: { ...process.env, PATH: `${broken}:${process.env.PATH}` } });
	assert.deepEqual([ran.status, ran.stdout], [126, ""]);
	assert.equal(existsSync(dir), false, "the refused start removed its directory");
});

test("a write whose bytes went in went through, however soon the command ends after: an end after `cat` answers 0; a fifo gone before the write's open answers 3 and leaves nothing; a directory gone before it, or a `cat` that failed, answers 3", async (t) => {
	if (!HAS_PROC) return t.skip("needs /proc");
	const { writeScript } = await sentScripts();
	const { root, bin } = scratch(t);
	const [cat, stat, rm] = ["cat", "stat", "rm"].map(real);
	let n = 0;
	/** A command's own directory as its sh made it, with the fifo held open here (as the command holds it), so a write's open never waits. */
	const command = () => {
		const dir = join(root, `c${++n}`);
		mkdirSync(dir, { mode: 0o700 });
		const fifo = heldFifo(join(dir, "in"));
		t.after(fifo.close);
		return { dir, fifo };
	};
	/** The write script against dir, with the stand-ins first on PATH: what ends the command lands inside the script. */
	const write = (dir, commands) => spawnSync("sh", ["-c", writeScript, "sh", dir], { input: "abc", encoding: "utf8", timeout: 20_000, env: { ...process.env, PATH: `${bin(`b${++n}`, commands)}:${process.env.PATH}` } });

	// The command takes the bytes and exits, and its sh removes the directory, after `cat` and before the write answers: 0.
	const took = command();
	const ended = write(took.dir, { cat: `${cat} "$@"; s=$?; ${rm} -rf "$(pwd -P)"; exit $s` });
	assert.equal(ended.status, 0, ended.stderr);
	assert.equal(took.fifo.read(), "abc");
	assert.equal(existsSync(took.dir), false);

	// The fifo went after the checks and before the write's open, which then made a file of its own: 3, and nothing is left.
	const gone = command();
	const late = write(gone.dir, { stat: `${stat} "$@"; s=$?; [ "$3" = in ] && ${rm} -f in; exit $s` });
	assert.equal(late.status, 3, late.stderr);
	assert.equal(existsSync(gone.dir), false, "the write's own file and the directory are removed");
	assert.equal(gone.fifo.read(), "");

	// The whole directory went before the write's open, which then failed: 3.
	const left = command();
	const failed = write(left.dir, { stat: `${stat} "$@"; s=$?; [ "$3" = in ] && ${rm} -rf "$(pwd -P)"; exit $s` });
	assert.equal(failed.status, 3, failed.stderr);
	assert.equal(existsSync(left.dir), false);

	// `cat` failed with the fifo still there (the command went mid-write): 3, never a write that went through.
	const cut = command();
	const broke = write(cut.dir, { cat: `${cat} >/dev/null; exit 1` });
	assert.equal(broke.status, 3, broke.stderr);
});

test("a write after the command ended and before its sh removed the fifo never waits on the fifo's open: the sh holds it to the end", async (t) => {
	if (!HAS_PROC) return t.skip("needs /proc");
	const { startScript, writeScript } = await sentScripts();
	const { root, bin } = scratch(t);
	const [reached, gate] = [join(root, "reached"), join(root, "gate")];
	execFileSync("mkfifo", [reached, gate]);
	// The sh's rm says it was reached and waits for the gate: the command (true) has ended, and its directory is still there.
	const held = bin("held-rm", { rm: `echo >"${reached}"; read -r x <"${gate}"; exec ${real("rm")} "$@"` });
	const dir = join(root, "c1");
	const start = spawn("sh", ["-c", startScript, "sh", dir, "true"], { stdio: "ignore", env: { ...process.env, PATH: `${held}:${process.env.PATH}` } });
	const exited = once(start, "close");
	const at = createReadStream(reached);
	await once(at, "data");
	at.destroy();
	assert.equal(existsSync(join(dir, "in")), true, "the sh is at its rm with the fifo still there");
	const wrote = spawnSync("sh", ["-c", writeScript, "sh", dir], { input: "late", encoding: "utf8", timeout: 20_000 });
	writeFileSync(gate, "go\n");
	assert.equal(wrote.status, 0, `the write ${wrote.status === null ? "waited on the fifo's open" : `exited ${wrote.status}: ${wrote.stderr}`}`);
	assert.deepEqual(await exited, [0, null]);
	assert.equal(existsSync(dir), false, "the sh removed its directory");
});

test("a write is made once its bytes are in the command's fifo, though the command reads them and ends, and its directory goes, before the write answers; a fifo gone before the write opens it takes nothing, and the write leaves no file of its own", async (t) => {
	if (!HAS_PROC) return t.skip("needs /proc");
	const { startScript, writeScript } = await sentScripts();
	const root = realpathSync(mkdtempSync("/tmp/agentrun-groundbox-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));

	// A command that ends on the line it reads, as a shell ends on `exit`; its sh then removes the directory. The command
	// and the write each lead a process group, and every wait on them is bounded: a write that never reaches the command
	// leaves it waiting in `read`, and the test then fails and stops both groups instead of waiting with them.
	const dir = join(root, "c1");
	const command = spawn("sh", ["-c", startScript, "sh", dir, "sh", "-c", 'read -r line; echo "read $line"'], { stdio: ["ignore", "pipe", "pipe"], detached: true });
	t.after(() => stopGroup(command));
	let said = "";
	command.stdout.on("data", (bytes) => (said += bytes));
	const ended = new Promise((done) => command.on("close", done));
	// START_SCRIPT's mark, its first byte on stderr: the directory and the fifo are made.
	await within(once(command.stderr, "data"), "mark from the start script");
	// The write's stdin stays open past the line, so the write answers only after the command has read it and gone.
	const write = spawn("sh", ["-c", writeScript, "sh", dir], { stdio: ["pipe", "ignore", "pipe"], detached: true });
	t.after(() => stopGroup(write));
	let complaint = "";
	write.stderr.on("data", (bytes) => (complaint += bytes));
	const wrote = new Promise((done) => write.on("close", done));
	write.stdin.write("end\n");
	assert.equal(await within(ended, "end of the command after the write's line"), 0);
	assert.equal(said, "read end\n");
	assert.equal(existsSync(dir), false, "the command's sh removed its directory");
	write.stdin.end();
	assert.equal(await within(wrote, "answer from the write"), 0, `the command read the line, so the write was made: ${complaint}`);

	// A fifo that goes between the write's checks and its open, as when the command ends then: `stat`, asked for the fifo's
	// owner (the last check), answers and then removes it.
	const bin = join(root, "bin");
	mkdirSync(bin);
	const realStat = execFileSync("sh", ["-c", "command -v stat"], { encoding: "utf8" }).trim();
	writeFileSync(join(bin, "stat"), `#!/bin/sh\n"${realStat}" "$@"; s=$?\n[ "$3" = in ] && rm -f in\nexit $s\n`, { mode: 0o755 });
	const gone = join(root, "c2");
	mkdirSync(gone, { mode: 0o700 });
	execFileSync("mkfifo", ["-m", "600", join(gone, "in")]);
	const late = spawnSync("sh", ["-c", writeScript, "sh", gone], { input: "a disk token", encoding: "utf8", timeout: 20_000, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
	assert.equal(late.status, 3, late.stderr);
	assert.equal(existsSync(join(gone, "in")), false, "the write left no file of its own");
});

test("a start that does not hear `started` within its bound ends the command: its socket closes with 1000, so a late `started` leaves nothing running", async (t) => {
	const streams = fakeCommands();
	t.after(streams.stopAll);
	streams.holdStarted();
	t.mock.timers.enable({ apis: ["setTimeout"] });
	clockedTimeouts(t);
	const { host } = hostOf(() => undefined, streams);
	// A 10-minute bound, past the test's own timeout: only the mocked clock reaches it.
	const starting = host.exec(ID, ["sleep", "600"], { timeoutMs: 600_000 });
	const refused = assert.rejects(starting, (error) => error.name === "TimeoutError");
	await turn();
	t.mock.timers.tick(600_000);
	await firedOnMockedClock(refused);
	// The sandbox's late `started`, said after the bound: the socket is closed, so it reaches nothing.
	streams.releaseStarted();
	const [opened] = streams.opened;
	assert.equal(opened.closed, 1000, "a close that is not 1000 leaves the command running");
	const [command] = streams.commands.values();
	if (command.exit === undefined) await once(command.child, "close");
	assert.notEqual(command.exit, undefined, "the command ended in the sandbox");
});

test("the API URL is https alone, loopback included, so the key never crosses in the clear", () => {
	for (const apiUrl of ["http://api.groundbox.dev/v1", "http://10.0.0.5:8080/v1", "http://127.0.0.1:8080/v1", "http://[::1]:8080/v1", "http://localhost:8080/v1", "ws://api.groundbox.dev/v1"]) {
		assert.throws(() => new GroundboxProvider({ apiKey: KEY, apiUrl, daemonPath: "/nonexistent/computerd" }), refusesHttp("the Groundbox API URL", apiUrl, KEY));
	}
	assert.doesNotThrow(() => new GroundboxProvider({ apiKey: KEY, apiUrl: "https://api.groundbox.dev/v1", daemonPath: "/nonexistent/computerd" }));
});

test("a peer that takes every attach and then says nothing fails wait() in words within the give-up bound, never hangs", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const streams = scriptedSockets();
	const { host } = hostOf((method) => (method === "GET" ? [200, sandbox()] : undefined), streams, { streamBounds: { silenceMs: 100, resumeGiveUpMs: 500 } });
	const starting = host.exec(ID, ["sleep", "600"], CTX);
	await turn();
	streams.opened[0].say({ type: "started", exec_id: "ex_0123456789abcdef" });
	const proc = await starting;
	// The first socket goes; the next opens, takes its attach, and never says a word.
	streams.opened[0].emit("close", { code: 1006 });
	await turn();
	assert.deepEqual(streams.opened[1].sent.map((one) => one.type), ["attach"]);
	t.mock.timers.tick(100);
	const outcome = await proc.wait().catch((error) => error);
	assert.ok(outcome instanceof Error, `wait() is ${outcome}`);
	assert.match(outcome.message, /could not be read on again within 0\.5 s: the command stream said nothing for 0\.1 s after its attach/);
	assert.equal(streams.opened.length, 2, "no try that would start past the bound");
});

test("the conformance module hands the caller's onNote to the provider: a release whose run folder was not let go cleanly is said through it", async () => {
	// A running Archil computer: release lets go of its folder first, through an exec that cannot start here.
	const labels = { ...LABELS, "agentrun.run": "r1", "agentrun.mount": JSON.stringify({ kind: "archil", disk: "dsk-00000000000baf76", region: "aws-us-east-1", agent: "a1" }) };
	let deleted = false;
	const { fetch } = recorder((method, path) => {
		if (path !== `/v1/sandboxes/${ID}`) return undefined;
		if (method === "DELETE") {
			deleted = true;
			return [200, sandbox({ status: "stopped", stop_reason: "deleted", metadata: labels })];
		}
		if (method === "GET") return deleted ? [404, refusal("not_found", `No sandbox ${ID}`)] : [200, sandbox({ metadata: labels })];
		return undefined;
	});
	const notes = [];
	const provider = await createProvider({
		env: { [ENV.key]: KEY, [ENV.apiUrl]: API, [ENV.live]: "1" },
		fetch,
		webSocket: () => {
			throw new Error("no command stream here");
		},
		timeouts: { pollMs: 1 },
		onNote: (note) => notes.push(note),
	});
	const released = await provider.release({ id: ID, name: NAME }, "delete");
	assert.equal(released.ok, true, JSON.stringify(released));
	assert.equal(deleted, true);
	assert.equal(notes.length, 1, JSON.stringify(notes));
	assert.equal(notes[0].computer, NAME);
	assert.match(notes[0].note, /was deleted, and the run's folder was not let go cleanly/);
});

test("the conformance module's daemon: an option's path over COMPUTER_GROUNDBOX_DAEMON, and the drifted twin uploads the one it built", async () => {
	const { fetch } = recorder((method, path) => (method === "GET" && path.startsWith("/v1/sandboxes?") ? [200, { data: [], next_cursor: null }] : undefined));
	const env = { [ENV.key]: KEY, [ENV.apiUrl]: API, [ENV.live]: "1", [ENV.daemon]: "/nonexistent/untangle-env/computerd" };
	const spec = { image: "alpine:3.20", lifetimeMs: 600_000, network: "none" };
	const options = { env, fetch, daemonPath: "/nonexistent/untangle-option/computerd", buildDaemon: async () => "/nonexistent/untangle-drift/computerd" };
	const made = await (await createProvider(options)).create(spec, { requestId: "req-untangle-groundbox-1" });
	assert.equal(made.ok, false);
	assert.match(made.error.message, /no daemon binary at \/nonexistent\/untangle-option\/computerd/);
	const drifted = await (await createDriftedProvider(options)).create(spec, { requestId: "req-untangle-groundbox-2" });
	assert.equal(drifted.ok, false);
	assert.match(drifted.error.message, /no daemon binary at \/nonexistent\/untangle-drift\/computerd/);
});

// Groundbox's rate limit: a 429 is waited out within the call's bound, never a lost machine.
const RATE = (reset = "24") => [429, refusal("rate_limited", "Too many requests for this API key"), { "x-ratelimit-limit": "10000", "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset }];
/** A host whose pauses are recorded, not waited, and whose jitter is none, so a test reads each wait. */
function pacedHostOf(route, streams = fakeCommands(), onPause = () => {}) {
	const pauses = [];
	const pause = async (ms) => {
		pauses.push(ms);
		onPause(pauses.length);
	};
	return { pauses, ...hostOf(route, streams, { pause, jitter: () => 0 }) };
}

test("a create Groundbox's rate limit refuses waits out its window (x-ratelimit-reset) and is sent again under the same Idempotency-Key, past the three tries", async () => {
	let sent = 0;
	const { calls, host, pauses } = pacedHostOf(() => (++sent <= 4 ? RATE() : [200, sandbox()]));
	assert.deepEqual(await host.create(request(), { timeoutMs: 120_000 }), { id: ID });
	assert.equal(calls.length, 5);
	assert.deepEqual(pauses, [24_000, 24_000, 24_000, 24_000]);
	assert.equal(new Set(calls.map((call) => call.headers["Idempotency-Key"])).size, 1);
	// A reset given as a Unix time is waited until then; Retry-After, when longer, wins.
	let again = 0;
	const at = String(Math.floor(Date.now() / 1000) + 30);
	const timed = pacedHostOf(() => (++again === 1 ? RATE(at) : [200, sandbox()]));
	await timed.host.create(request(), { timeoutMs: 120_000 });
	assert.ok(timed.pauses[0] > 28_000 && timed.pauses[0] <= 31_000, String(timed.pauses[0]));
});

test("a rate limit that outlasts the call's bound fails it as the rate limit, code limit and rateLimited, never as capacity; a concurrency_limit is waited out too but stays capacity", async () => {
	const { calls, host, pauses } = pacedHostOf(() => RATE());
	const error = await host.create(request(), { timeoutMs: 60_000 }).then(() => assert.fail("create answered"), (thrown) => thrown);
	assert.deepEqual([error.code, error.status, error.rateLimited], ["limit", 429, true]);
	assert.match(error.message, /POST \/v1\/sandboxes answered 429 rate_limited: Too many requests for this API key; still refused after 3 tries and 48 s of waits for its rate limit/);
	assert.deepEqual(pauses, [24_000, 24_000]);
	assert.equal(calls.length, 3);
	// The waits add up to the bound at most, jitter and all.
	const jittered = hostOf(() => RATE("20"), fakeCommands(), { pause: async (ms) => void jitteredPauses.push(ms) });
	const jitteredPauses = [];
	await assert.rejects(jittered.host.create(request(), { timeoutMs: 60_000 }), (thrown) => thrown.rateLimited === true);
	assert.ok(jitteredPauses.reduce((sum, ms) => sum + ms, 0) <= 60_000, String(jitteredPauses));
	assert.ok(jitteredPauses.every((ms) => ms >= 20_000 && ms <= 25_000), String(jitteredPauses));
	// The team's sandboxes at once: waited out as well (one may end meanwhile), and past the bound it is capacity.
	let free = 0;
	const capped = pacedHostOf(() => (++free <= 2 ? [429, refusal("concurrency_limit", "This team can run 5 sandboxes at once")] : [200, sandbox()]));
	assert.deepEqual(await capped.host.create(request(), { timeoutMs: 120_000 }), { id: ID });
	const full = await pacedHostOf(() => [429, refusal("concurrency_limit", "This team can run 5 sandboxes at once")]).host.create(request(), { timeoutMs: 5_000 }).then(() => assert.fail("create answered"), (thrown) => thrown);
	assert.deepEqual([full.code, full.rateLimited], ["limit", undefined]);
});

test("a get, a delete and an upload wait out a 429 as a create does", async () => {
	let read = 0;
	const reads = pacedHostOf(() => (++read === 1 ? RATE("2") : [200, sandbox()]));
	assert.equal((await reads.host.get(ID, { timeoutMs: 30_000 })).state, "running");
	assert.deepEqual(reads.pauses, [2_000]);
	let gone = 0;
	const deletes = pacedHostOf(() => (++gone === 1 ? RATE("2") : [200, sandbox({ status: "stopping" })]));
	await deletes.host.delete(ID, { timeoutMs: 30_000 });
	assert.equal(deletes.calls.length, 2);
	let put = 0;
	const uploads = pacedHostOf(() => (++put === 1 ? RATE("2") : [200, {}]));
	await uploads.host.upload(ID, "/tmp/x", new Uint8Array([1]), { timeoutMs: 30_000 });
	assert.equal(uploads.calls.length, 2);
});

test("a write's POST .../exec refused for the rate limit is sent again once its window resets, so the command reads its stdin; a 5xx, which may have run it, is never sent again", async (t) => {
	const streams = fakeCommands();
	t.after(streams.stopAll);
	const real = streams.exec;
	let posts = 0;
	streams.exec = (body) => (++posts === 1 ? RATE("3") : real(body));
	const { calls, host, pauses } = pacedHostOf(() => undefined, streams);
	const proc = await host.exec(ID, ["sh", "-c", 'read -r line; echo "got $line"'], CTX);
	await proc.write(Buffer.from("one\n"));
	assert.deepEqual([await textOf(proc.stdout), await proc.wait()], ["got one\n", 0]);
	assert.deepEqual(pauses, [3_000]);
	const writes = calls.filter((call) => call.path === `/v1/sandboxes/${ID}/exec`);
	assert.equal(writes.length, 2);
	assert.deepEqual(writes[1].body, writes[0].body);
	// A 5xx: the write may have gone in, so it is never sent twice.
	const other = fakeCommands();
	t.after(other.stopAll);
	other.exec = () => [503, refusal("internal", "upstream hiccup")];
	const once = pacedHostOf(() => undefined, other);
	const failing = await once.host.exec(ID, ["sh", "-c", "read -r line"], CTX);
	await assert.rejects(failing.write(Buffer.from("two\n")), /503/);
	assert.equal(once.calls.filter((call) => call.path === `/v1/sandboxes/${ID}/exec`).length, 1);
	assert.deepEqual(once.pauses, []);
	await failing.kill().catch(() => {});
});

test("a stream whose upgrade is refused on a sandbox that reads running is opened again, nothing sent before, and the command runs once; the sandbox read waits out a 429", async (t) => {
	const streams = fakeCommands();
	t.after(streams.stopAll);
	streams.refuse(true);
	let read = 0;
	// The second refused upgrade's read is refused for the rate limit, then answers; the upgrade goes through on the third open.
	const { host, pauses } = pacedHostOf(() => (++read === 2 ? RATE("2") : [200, sandbox()]), streams, (count) => {
		if (count === 3) streams.refuse(false);
	});
	const proc = await host.exec(ID, ["sh", "-c", "echo ran"], { timeoutMs: 60_000 });
	assert.deepEqual([await textOf(proc.stdout), await proc.wait()], ["ran\n", 0]);
	assert.equal(streams.opened.length, 3);
	assert.deepEqual(streams.opened.map((one) => one.sent.length), [0, 0, 1]);
	assert.deepEqual(pauses, [1_000, 2_000, 2_000]);
	// A sandbox that stays refused fails within the start's bound, in the read's words.
	const stuck = fakeCommands();
	stuck.refuse(true);
	const never = pacedHostOf(() => [200, sandbox()], stuck);
	await assert.rejects(never.host.exec(ID, ["true"], { timeoutMs: 20_000 }), /the command stream failed.*Groundbox reads the sandbox as "running"/);
	assert.ok(stuck.opened.length >= 2 && stuck.opened.length <= 6, String(stuck.opened.length));
});

test("through the provider's create: a daemon upload Groundbox's rate limit keeps refusing past its waits fails the create code limit, rateLimited, its sandbox deleted", async (t) => {
	const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "gbx-rate-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const daemonPath = join(dir, "computerd");
	writeFileSync(daemonPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	// One sandbox: made with the create's labels, read back as they were given, gone once deleted.
	let metadata;
	let deleted = false;
	const { calls, fetch } = recorder((method, path, body) => {
		if (method === "POST" && path === "/v1/sandboxes") return [200, sandbox({ metadata: (metadata = body.metadata) })];
		if (method === "PUT" && path.startsWith(`/v1/sandboxes/${ID}/files`)) return RATE();
		if (method === "DELETE") return (deleted = true), [200, sandbox({ metadata, status: "stopping" })];
		if (method === "GET" && path.startsWith("/v1/sandboxes?")) return [200, { data: deleted || !metadata ? [] : [sandbox({ metadata })], next_cursor: null }];
		if (method === "GET") return [200, sandbox({ metadata, status: deleted ? "stopped" : "running" })];
		return undefined;
	});
	const pauses = [];
	const streams = fakeCommands();
	t.after(streams.stopAll);
	allStreams.add(streams);
	const provider = new GroundboxProvider({ apiKey: KEY, apiUrl: API, fetch, webSocket: streams.webSocket, daemonPath, pause: async (ms) => void pauses.push(ms), jitter: () => 0, timeouts: { uploadMs: 60_000 } });
	const made = await provider.create({ image: GROUNDBOX_OWN_IMAGE, lifetimeMs: 600_000, network: "open" }, { requestId: "rate-limited-upload" });
	assert.equal(made.ok, false, JSON.stringify(made));
	assert.deepEqual([made.error.code, made.error.rateLimited, made.error.status], ["limit", true, 429], JSON.stringify(made.error));
	assert.ok(pauses.length >= 2 && pauses.every((ms) => ms === 24_000), String(pauses));
	assert.ok(calls.some((call) => call.method === "DELETE"), "the sandbox the create made is deleted");
});

test("a daemon handshake whose stdin write the rate limit refused past its waits fails as that limit, its status and flag kept, never as a daemon not listening yet", async () => {
	const { openBridge } = await import("../dist/hosted/process.js");
	const { HostError } = await import("../dist/host.js");
	// A bridge whose stdout stays open (a daemon that would answer) and whose stdin writes the vendor's rate limit refuses.
	let release;
	const open = new Promise((done) => (release = done));
	const stream = async function* () {
		await open;
	};
	const proc = { stdout: stream(), stderr: stream(), write: async () => { throw new HostError("limit", "POST /v1/sandboxes/sbx_1/exec answered 429 rate_limited: Too many requests; still refused after 3 tries", 429, true); }, end: async () => {}, wait: async () => 0, kill: async () => void release() };
	const host = { descriptor: { id: "groundbox", label: "Groundbox" }, exec: async () => proc };
	const opened = await openBridge(host, "sbx_1", { argv: ["computerd", "stdio"], name: "computer-1", version: "0", requestMs: 5_000, helloMs: 5_000 });
	assert.equal(opened.ok, false);
	assert.deepEqual([opened.error.code, opened.error.status, opened.error.rateLimited, opened.notListening], ["limit", 429, true, undefined], JSON.stringify(opened));
	assert.match(opened.error.message, /hello to the daemon in computer-1 could not be written: .*429 rate_limited/);
	// Any other refused write is a bridge with no daemon yet, as before: tried again.
	let releaseOther;
	const other = new Promise((done) => (releaseOther = done));
	const ending = async function* () {
		await other;
	};
	const plain = { stdout: ending(), stderr: ending(), write: async () => { releaseOther(); throw new Error("the process has ended"); }, end: async () => {}, wait: async () => 0, kill: async () => void releaseOther() };
	const before = await openBridge({ descriptor: { id: "groundbox", label: "Groundbox" }, exec: async () => plain }, "sbx_1", { argv: ["computerd", "stdio"], name: "computer-1", version: "0", requestMs: 5_000, helloMs: 5_000 });
	assert.deepEqual([before.ok, before.error.rateLimited, before.notListening], [false, undefined, true], JSON.stringify(before));
});

test("a command stream opened again after refused upgrades is given what is left of the start's bound, its sandbox read too, never the whole bound again", async (t) => {
	const streams = fakeCommands();
	t.after(streams.stopAll);
	streams.refuse(true);
	// The first read of the sandbox answers running after 1.5 s; the second never answers, so only its bound ends it.
	let reads = 0;
	const fetch = (url, init) => {
		reads += 1;
		if (reads === 1) return new Promise((done) => setTimeout(() => done(new Response(JSON.stringify(sandbox()), { status: 200 })), 1_500));
		return new Promise((_, fail) => init.signal.addEventListener("abort", () => fail(init.signal.reason), { once: true }));
	};
	const { host } = hostOf(() => undefined, streams, { fetch, pause: async () => {}, jitter: () => 0 });
	const began = Date.now();
	await assert.rejects(host.exec(ID, ["true"], { timeoutMs: 5_000 }));
	const took = Date.now() - began;
	assert.equal(reads, 2);
	// The second try had what the first left (about 3.5 s), not the whole 5 s again (which would end near 6.5 s).
	assert.ok(took < 5_800, `ended within the start's bound and some slack: ${took} ms`);
});
