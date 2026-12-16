// HeavenProvider's host on a fake Heaven (fake-heaven.mjs): the REST API as a fetch in the shapes heaven.dev answered, and
// the SSH gateway as ssh2's own Server on loopback, taking the account's key as the Computer's name. What Heaven's host
// decides is tested here: the create's body and Idempotency-Key, the labels stored in the comment and tags within
// Heaven's limits, get's states, list's pages and reads, delete, the error codes, an exec through the gateway, check()'s
// refusals, the exec pre-check, and the provider's Core conformance cases. The adapter's lifecycle is tested once,
// against its fake host (hosted-provider.test.mjs); Heaven's own is proven live.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import ssh2 from "ssh2";
import * as registry from "../dist/providers.js";
import { keyPair } from "./fake-agent37.mjs";
import { fakeHost } from "./fake-host.mjs";
import { API_URL, fakeHeaven, fakeRest, KEY, POOL } from "./fake-heaven.mjs";

const { HeavenProvider, create, poolOf, storedLabels, labelsOf, LABEL_ROOM, LIST_TAG, HEAVEN_HOST_KEY } = await import("../dist/heaven.js");
const { HEAVEN } = await import("../dist/descriptors/index.js");
const { boxImageRef } = await import("../dist/box-image.js");
const { checkExecStream, formatExecStream } = await import("../dist/conformance/exec-stream.js");
const conformanceModule = await import("../dist/conformance/heaven.js");
const { HEAVEN_ENV: ENV, settingsFromEnv, sweepScope } = conformanceModule;

const CTX = { timeoutMs: 10_000 };
const NAME = "computer-0123456789ab";
const IMAGE = "ghcr.io/parcha-ai/agentrun-box:0123456789ab";
const HAS_PROC = existsSync("/proc/self/stat");
const DAY_MS = 24 * 3_600_000;
const BARE = "not-a-secret-bare-heaven-key";
const ACCOUNT = keyPair();
const backstop = (ms = 3_600_000) => new Date(Date.now() + ms).toISOString();
const request = (more = {}) => ({ name: NAME, image: IMAGE, labels: { "agentrun.computer": "1", "agentrun.computer.name": NAME }, lifetimeMs: 600_000, backstopAt: backstop(), egress: false, ...more });
/** The labels a computer of a run carries, at their longest: the adapter's, a run's, an owner's and a caller's. */
const HEAVY = {
	"agentrun.computer": "1",
	"agentrun.computer.name": "computer-0123456789ab",
	"agentrun.computer.deadline": "2026-12-02T20:52:51.123Z",
	"agentrun.run": "06ae72854170",
	"agentrun.run.hash": "sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
	"agentrun.epoch": "1764707571123",
	"agentrun.owner": "run_01JDF6X2Y3Z4A5B6C7D8E9F0GH",
	"agentrun.owner-server": "srv_01JDF6X2Y3Z4A5B6C7D8E9F0GH",
	"agentrun.idle-ttl-ms": "1800000",
	"agentrun.mount": "archil:dsk-00000000000baf76",
	team: "research",
	purpose: "an agent's sandbox for the nightly evaluation of the crawler",
};

const dir = mkdtempSync(join(tmpdir(), "computer-heaven-"));
const DAEMON_PATH = join(dir, "computerd");
writeFileSync(DAEMON_PATH, Buffer.from("a stand-in for computerd, linux/amd64\n"));
test.after(() => rmSync(dir, { recursive: true, force: true }));

const TIMEOUTS = { requestMs: 5_000, createMs: 5_000, uploadMs: 5_000, execMs: 5_000, helloMs: 2_000, probeMs: 2_000, listMs: 5_000, goneMs: 500, pollMs: 5, listedMs: 500, listedStableMs: 0, mountMs: 5_000 };

/** A REST-only provider: no gateway, nothing over SSH. */
function restOnly(restOptions = {}, more = {}) {
	const rest = fakeRest(restOptions);
	const provider = new HeavenProvider({ apiKey: KEY, sshKey: ACCOUNT.private, pool: POOL, ssh2: { Client: class {} }, fetch: rest.fetch, apiUrl: API_URL, timeouts: { pollMs: 1 }, ...more });
	return { rest, provider, host: provider.host };
}

/** A provider on the fake REST API and gateway; the gateway is closed after the test. */
async function setup(t, fakeOptions = {}, more = {}) {
	const fake = await fakeHeaven(fakeOptions);
	t.after(() => fake.sshd.close());
	const provider = new HeavenProvider({ ...fake.options, timeouts: { pollMs: 1 }, ...more });
	return { fake, rest: fake.rest, provider, host: provider.host };
}

/** A Computer made and read once, so it runs: the adapter polls get the same way before its first exec. */
async function running(host, more = {}) {
	const { id } = await host.create(request(more), CTX);
	assert.equal((await host.get(id, CTX)).state, "starting");
	assert.equal((await host.get(id, CTX)).state, "running");
	return id;
}

/** Runs argv to its end: its exit code, stdout and stderr. */
async function run(host, id, argv, input) {
	const proc = await host.exec(id, argv, CTX);
	const out = [];
	const err = [];
	const reading = Promise.all([
		(async () => {
			for await (const chunk of proc.stdout) out.push(Buffer.from(chunk));
		})(),
		(async () => {
			for await (const chunk of proc.stderr) err.push(Buffer.from(chunk));
		})(),
	]);
	if (input !== undefined) await proc.write(Buffer.from(input));
	await proc.end();
	const code = await proc.wait();
	await reading;
	return { code, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() };
}

const codeOf = async (promise) => {
	try {
		await promise;
	} catch (error) {
		return error.code;
	}
	assert.fail("it answered");
};

const refusal = (status, kind, message = "no") => new Response(JSON.stringify({ version: 1, error: { kind, message } }), { status, headers: { "content-type": "application/json" } });

// --- the descriptor and the provider's options ---

test("the descriptor: a sandbox or a desktop under HEAVEN_API_KEY, HEAVEN_SSH_KEY and HEAVEN_POOL, every network form through init, no mount, unmetered, the box image prepared; the host a janitor's VM reached as a child over SSH", () => {
	assert.equal(HEAVEN.id, "heaven");
	assert.equal(HEAVEN.label, "Heaven (legacy Pools)");
	assert.deepEqual(
		HEAVEN.keys.map(({ name, option, required }) => [name, option, required]),
		[
			["HEAVEN_API_KEY", "apiKey", true],
			["HEAVEN_SSH_KEY", "sshKey", true],
			["HEAVEN_POOL", "pool", true],
		],
	);
	assert.deepEqual([HEAVEN.network, HEAVEN.mounts, HEAVEN.defaultImage, HEAVEN.prepareImage, HEAVEN.metered], [["none", "open", "allow"], [], undefined, true, false]);
	const { host, provider } = restOnly();
	assert.deepEqual(host.facts, { daemon: "child", isolation: "vm", lifetime: "janitor", maxLifetimeMs: DAY_MS, arch: "amd64", vendorAgentPorts: [22], windowManager: true });
	const caps = provider.capabilities();
	assert.deepEqual([caps.kind, caps.daemon, caps.lifetime, caps.isolation], ["linux", "child", "janitor", "vm"]);
	assert.equal(typeof host.upload, "undefined", "no upload: the daemon goes through an exec's stdin");
	assert.equal(typeof host.extend, "undefined", "no extend: the janitor ends each Computer at its deadline");
});

test("prepareImage answers the box image's public registry tag with no call", async () => {
	const { rest, provider } = restOnly();
	assert.deepEqual(await provider.prepareImage(), { ok: true, value: boxImageRef() });
	assert.deepEqual(rest.calls, []);
});

test("a project key cannot open the legacy Pools provider or its sweep host", async () => {
	const apiKey = "hprj_example";
	const rest = fakeRest();
	const transport = { ssh2: { Client: class {} }, fetch: rest.fetch };
	const refused = (error) => /legacy Pools/.test(error.message) && /project key/.test(error.message) && !error.message.includes(apiKey);
	await assert.rejects(registry.providerFor("heaven", { apiKey: `  ${apiKey}  `, sshKey: ACCOUNT.private, pool: POOL, ...transport }), refused);
	assert.throws(() => new HeavenProvider({ apiKey, ...transport }), refused);
	const env = { [ENV.key]: apiKey, [ENV.sshKey]: ACCOUNT.private, [ENV.pool]: POOL };
	await assert.rejects(conformanceModule.createHost({ env, ...transport }), refused);
	assert.deepEqual(rest.calls, []);
});

test("the provider takes the keys and the pool as options, checks the SSH key, ssh2, fetch, the API URL and the gateway, and never echoes a key", async () => {
	const ssh2Slice = { Client: class {} };
	const base = { apiKey: KEY, sshKey: ACCOUNT.private, pool: POOL, ssh2: ssh2Slice };
	await assert.rejects(create({ sshKey: ACCOUNT.private, pool: POOL, ssh2: ssh2Slice }), /options\.apiKey, the Heaven API key, is required/);
	assert.throws(() => new HeavenProvider({ ...base, sshKey: undefined }), /options\.sshKey/);
	assert.throws(() => new HeavenProvider({ ...base, sshKey: "~/.ssh/id_ed25519" }), /never a path/);
	assert.throws(() => new HeavenProvider({ ...base, pool: " " }), /options\.pool/);
	assert.throws(() => new HeavenProvider({ ...base, ssh2: {} }), /ssh2 package/);
	assert.throws(() => new HeavenProvider({ ...base, fetch: "no" }), /options\.fetch/);
	assert.throws(() => new HeavenProvider({ ...base, apiUrl: "http://heaven.dev" }), /https/);
	assert.throws(() => new HeavenProvider({ ...base, ssh: { host: "127.0.0.1", port: 0 } }), /options\.ssh/);
	assert.throws(() => new HeavenProvider({ ...base, hostKey: "ssh-ed25519 AAAA" }), /options\.hostKey/);
	// heaven.dev's gateway's host key, as https://pools.heaven.dev/docs/ssh publishes it.
	assert.equal(HEAVEN_HOST_KEY, "SHA256:Fn7e9Zl5/ECAnFgRbuP5FImqXidjTsfu4Ydsc9i1Gfw");
	assert.ok(new HeavenProvider(base));
	for (const bad of [{ ...base, ssh2: {} }, { ...base, sshKey: KEY }]) {
		try {
			new HeavenProvider(bad);
			assert.fail("it was built");
		} catch (error) {
			assert.doesNotMatch(error.message, new RegExp(KEY));
			for (const line of ACCOUNT.private.split("\n").filter((one) => one.length > 20 && !one.startsWith("-----"))) assert.ok(!error.message.includes(line), "the SSH key's contents are never in the words");
		}
	}
});

// --- labels ---

test("labels go as JSON deflated into a comment of at most 200 bytes and tags Heaven takes, beside the tag agentrun, and read back exactly; a map past the room is refused in words", () => {
	for (const labels of [{}, { a: "1" }, HEAVY, { "é ü": "ünïcödé ✓", "": "" }]) {
		const stored = storedLabels(labels);
		assert.ok(!("problem" in stored), JSON.stringify(stored));
		assert.ok(Buffer.byteLength(stored.comment) <= 200 && stored.comment.startsWith("agentrun:") && !/\s/.test(stored.comment), stored.comment);
		assert.ok(stored.tags.length <= 15, String(stored.tags.length));
		for (const tag of stored.tags) assert.match(tag, /^[a-z0-9][a-z0-9-]{0,31}$/);
		assert.ok(!stored.tags.includes(LIST_TAG));
		assert.deepEqual(labelsOf(stored.comment, [LIST_TAG, ...stored.tags.toReversed(), "someone-elses"]), labels);
	}
	assert.ok(storedLabels(HEAVY).tags.length > 0, "the heavy map reaches past the comment into the tags");
	// One whose deflated JSON is past the room: random hex deflates to about half its length.
	const big = { blob: randomBytes(LABEL_ROOM + 200).toString("hex") };
	assert.match(storedLabels(big).problem, new RegExp(`past the ${LABEL_ROOM} a Heaven Computer's comment and 15 tags hold`));
	// Not this provider's: no comment, another's comment, a part missing, or JSON that is not a map of strings.
	const heavy = storedLabels(HEAVY);
	assert.equal(labelsOf(undefined, []), undefined);
	assert.equal(labelsOf("a note of someone's", []), undefined);
	assert.equal(labelsOf(heavy.comment, []), undefined);
	assert.equal(labelsOf(`agentrun:${Buffer.from("not deflate").toString("base64url")}`, []), undefined);
});

test("create stores the labels where Heaven takes them, and the provider's get and list read them back exactly; a map past the room is refused before any call", async () => {
	const { rest, host } = restOnly();
	await host.create(request({ labels: HEAVY }), CTX);
	const [call] = rest.calls;
	assert.equal(call.body.tags[0], LIST_TAG);
	assert.deepEqual((await host.get(NAME, CTX)).labels, HEAVY);
	assert.deepEqual((await host.list({ "agentrun.computer": "1" }, CTX)).map(({ labels }) => labels), [HEAVY]);
	const calls = rest.calls.length;
	const big = { blob: randomBytes(LABEL_ROOM + 200).toString("hex") };
	assert.equal(await codeOf(host.create(request({ name: "computer-000000000001", labels: big }), CTX)), "refused");
	assert.equal(rest.calls.length, calls, "no call for labels that do not fit");
});

// --- create, get, list, delete ---

test("create posts the name, the pool, the image, the tags and comment, the size Heaven's way, and no wait, under an Idempotency-Key of this request; it answers the name", async () => {
	const { rest, host } = restOnly();
	const at = backstop(3_600_000);
	const { id } = await host.create(request({ backstopAt: at }), CTX);
	assert.equal(id, NAME);
	const [call] = rest.calls;
	assert.deepEqual([call.method, call.path], ["POST", "/v1/computer/create"]);
	assert.equal(call.headers.Authorization, `Bearer ${KEY}`);
	assert.equal(call.headers["Idempotency-Key"], `agentrun-${NAME}-${at}`);
	const { comment, tags, ...body } = call.body;
	assert.deepEqual(body, { name: NAME, pool: POOL, image: IMAGE, wait: false });
	assert.deepEqual(labelsOf(comment, tags), request().labels);
	// A size: whole vCPUs as a number of Heaven's, memory in MiB.
	await host.create(request({ name: "computer-000000000001", cpus: 2, memoryMb: 4096 }), CTX);
	assert.deepEqual([rest.calls[1].body.cpu, rest.calls[1].body.memory], ["2", "4096MiB"]);
	// The provider holds a name to Heaven's form before any call.
	assert.equal(await codeOf(host.create(request({ name: "Not_A_Name" }), CTX)), "not_found");
	assert.equal(rest.calls.length, 2);
});

test("a create sent again on no answer goes under the same Idempotency-Key, so Heaven makes one Computer", async () => {
	const { rest, host } = restOnly();
	rest.fail("POST", /^\/v1\/computer\/create$/, async () => {
		// Heaven takes the create, and the answer is lost.
		await rest.fetch(`${API_URL}/v1/computer/create`, { method: "POST", headers: { Authorization: `Bearer ${KEY}`, "Idempotency-Key": `agentrun-${NAME}-${at}` }, body: JSON.stringify({ name: NAME, pool: POOL, image: IMAGE, wait: false }) });
		return refusal(503, "unavailable", "try again");
	});
	const at = backstop();
	assert.deepEqual(await host.create(request({ backstopAt: at }), CTX), { id: NAME });
	const creates = rest.calls.filter(({ path }) => path === "/v1/computer/create");
	assert.equal(new Set(creates.map(({ headers }) => headers["Idempotency-Key"])).size, 1);
	assert.equal(rest.computers.size, 1);
});

test("a name the account or another holds is exists (Heaven's 409 conflict); Heaven's error kinds are the adapter's codes, in Heaven's words", async () => {
	const { rest, host } = restOnly();
	await host.create(request(), CTX);
	assert.equal(await codeOf(host.create(request({ backstopAt: backstop(7_200_000) }), CTX)), "exists");
	for (const [status, kind, code] of [
		[401, "unauthenticated", "denied"],
		[403, "denied", "denied"],
		[402, "payment_required", "limit"],
		[429, "rate_limited", "limit"],
		[400, "invalid", "invalid"],
	]) {
		for (let i = 0; i < 3; i++) rest.fail("POST", /^\/v1\/computer\/create$/, refusal(status, kind, "Heaven's own words."));
		try {
			await host.create(request({ name: "computer-000000000009", backstopAt: backstop(status) }), CTX);
			assert.fail("it answered");
		} catch (error) {
			assert.equal(error.code, code, kind);
			assert.match(error.message, new RegExp(`${status} ${kind}: Heaven's own words\\.`));
		}
		rest.unfail();
	}
	// A pool the key can't use is Heaven's 404, not_found.
	const other = restOnly({}, { pool: "someone-elses" });
	assert.equal(await codeOf(other.host.create(request(), CTX)), "not_found");
});

test("get reads a Computer by name: Heaven's states are the adapter's, a failed one says why in Heaven's words, a state it does not know is stopped with why; a 404 is none", async () => {
	const { rest, host } = restOnly({ startingReads: 1 });
	await host.create(request(), CTX);
	assert.deepEqual((await host.get(NAME, CTX)).state, "starting");
	assert.deepEqual((await host.get(NAME, CTX)).state, "starting");
	const machine = await host.get(NAME, CTX);
	assert.equal(machine.state, "running");
	assert.equal(machine.id, NAME);
	assert.ok(machine.createdAt instanceof Date || typeof machine.createdAt === "string" || typeof machine.createdAt === "number");
	const one = rest.computers.get(NAME);
	for (const [state, adapter] of [
		["preparing_image", "starting"],
		["restarting", "starting"],
		["moving", "starting"],
		["stopped", "stopped"],
		["paused", "stopped"],
		["held", "stopped"],
		["deleting", "gone"],
	]) {
		one.state = state;
		one.deletingReads = 5;
		assert.equal((await host.get(NAME, CTX)).state, adapter, state);
	}
	one.state = "failed";
	assert.deepEqual(await host.get(NAME, CTX).then(({ state, why }) => [state, why]), ["stopped", "Heaven reads it failed: It kept stopping."]);
	one.state = "teleporting";
	assert.match((await host.get(NAME, CTX)).why, /"teleporting", which this provider does not know/);
	assert.equal(await host.get("computer-ffffffffffff", CTX), undefined);
	assert.equal(await codeOf(host.get("../v1/admin", CTX)), "not_found");
	assert.ok(rest.calls.every(({ path }) => path.startsWith("/v1/computer/")));
});

test("list asks for the pool and the tag agentrun, every page, and reads each Computer for its labels; another's Computer is left out, and a listing by name reads that one alone", async () => {
	const { rest, host } = restOnly({ pageSize: 2 });
	const names = ["computer-000000000001", "computer-000000000002", "computer-000000000003", "computer-000000000004", "computer-000000000005"];
	for (const name of names) await host.create(request({ name, labels: { "agentrun.computer": "1", "agentrun.computer.name": name } }), CTX);
	// A Computer in the pool without the tag: someone's own, never this provider's.
	await rest.fetch(`${API_URL}/v1/computer/create`, { method: "POST", headers: { Authorization: `Bearer ${KEY}` }, body: JSON.stringify({ name: "my-own-computer", pool: POOL, image: "debian", tags: ["web"] }) });
	rest.calls.length = 0;
	const listed = await host.list({ "agentrun.computer": "1" }, CTX);
	assert.deepEqual(listed.map(({ id }) => id).sort(), names);
	assert.deepEqual(listed.map(({ labels }) => labels["agentrun.computer.name"]).sort(), names);
	const pages = rest.calls.filter(({ query }) => query.computer === undefined);
	assert.equal(pages.length, 3, "five Computers in pages of two");
	assert.ok(pages.every(({ query }) => query.pool === POOL && query.tag === LIST_TAG), JSON.stringify(pages.map(({ query }) => query)));
	assert.deepEqual(pages.map(({ query }) => query.after), [undefined, "computer-000000000002", "computer-000000000004"]);
	assert.equal(rest.calls.filter(({ query }) => query.computer !== undefined).length, 5, "one read each");
	rest.calls.length = 0;
	const one = await host.list({ "agentrun.computer.name": "computer-000000000003" }, CTX);
	assert.deepEqual(one.map(({ id }) => id), ["computer-000000000003"]);
	assert.deepEqual(rest.calls.map(({ query }) => query), [{ computer: "computer-000000000003" }]);
	assert.deepEqual(await host.list({ "agentrun.computer.name": "computer-ffffffffffff" }, CTX), []);
});

test("delete asks by name under a fresh Idempotency-Key; the Computer reads deleting, then none; a Computer Heaven no longer has is done", async () => {
	const { rest, host } = restOnly({ deletingReads: 1 });
	await host.create(request(), CTX);
	await host.delete(NAME, CTX);
	await host.delete(NAME, CTX);
	const deletes = rest.calls.filter(({ path }) => path === "/v1/computer/delete");
	assert.deepEqual(deletes.map(({ body }) => body), [{ computers: [NAME] }, { computers: [NAME] }]);
	assert.notEqual(deletes[0].headers["Idempotency-Key"], deletes[1].headers["Idempotency-Key"]);
	assert.equal((await host.get(NAME, CTX)).state, "gone");
	assert.equal(await host.get(NAME, CTX), undefined);
	await host.delete(NAME, CTX);
	assert.equal(rest.calls.at(-1).path, "/v1/computer/delete");
});

// --- exec through the gateway ---

test("exec logs in to the gateway as the Computer's name with the account's key and runs argv with stdin, stdout, stderr and the exit code; the API key never goes over SSH", async (t) => {
	const { fake, host } = await setup(t);
	const id = await running(host);
	const [a, b] = await Promise.all([run(host, id, ["sh", "-c", "cat; echo err >&2; exit 3"], "héllo"), run(host, id, ["echo", "two words"])]);
	assert.deepEqual(a, { code: 3, stdout: "héllo", stderr: "err\n" });
	assert.deepEqual(b, { code: 0, stdout: "two words\n", stderr: "" });
	// ssh2 asks with none first, then the key.
	assert.ok(fake.gateway.logins.some((login) => login.method === "publickey"), JSON.stringify(fake.gateway.logins));
	assert.ok(fake.gateway.logins.every((login) => login.username === id && ["none", "publickey"].includes(login.method)), JSON.stringify(fake.gateway.logins));
	assert.ok(!JSON.stringify(fake.gateway.logins).includes(KEY));
});

test("a key the gateway refuses is denied, once the Computer's first minute is past", async (t) => {
	const fake = await fakeHeaven();
	t.after(() => fake.sshd.close());
	const stranger = new HeavenProvider({ ...fake.options, sshKey: keyPair().private, timeouts: { pollMs: 1 } });
	const owner = new HeavenProvider({ ...fake.options, timeouts: { pollMs: 1 } });
	// Made by the owner's provider, so the stranger's has no first minute to wait out.
	const id = await running(owner.host);
	const refused = await run(stranger.host, id, ["true"]).then(
		() => assert.fail("it ran"),
		(error) => error,
	);
	assert.equal(stranger.host.errorCode(refused), "denied", refused.message);
	assert.deepEqual(await run(owner.host, id, ["true"]), { code: 0, stdout: "", stderr: "" });
});

test("a gateway whose host key is not the pinned one is refused in the handshake, before any login: the gateway never reads a username or a key", async (t) => {
	const fake = await fakeHeaven();
	t.after(() => fake.sshd.close());
	const owner = new HeavenProvider({ ...fake.options, timeouts: { pollMs: 1 } });
	const id = await running(owner.host);
	// The default pin is heaven.dev's, which the loopback gateway is not.
	const { hostKey: _, ...unpinned } = fake.options;
	const posing = new HeavenProvider({ ...unpinned, timeouts: { pollMs: 1 } });
	await assert.rejects(run(posing.host, id, ["true"]));
	assert.ok(fake.sshd.state.connections > 0, "the connection was made");
	assert.deepEqual(fake.gateway.logins, [], "and no login was sent");
});

test("kill ends the process, and wait answers; delete ends the Computer's SSH connections", async (t) => {
	if (!HAS_PROC) return t.skip("no /proc here");
	const { fake, host } = await setup(t);
	const id = await running(host);
	const proc = await host.exec(id, ["sleep", "600"], CTX);
	await proc.kill();
	assert.ok((await proc.wait()) !== 0);
	assert.ok(fake.sshd.state.live > 0);
	await host.delete(id, CTX);
	for (let i = 0; i < 100 && fake.sshd.state.live > 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(fake.sshd.state.live, 0);
});

test("check takes a registry reference or an image of Heaven's and whole vCPUs and MiB; anything else is refused before any call", () => {
	const { rest, provider } = restOnly();
	const spec = { lifetimeMs: 600_000, network: "none" };
	for (const image of [IMAGE, "debian", "ubuntu:24.04", "registry.example.com:5000/team/box@sha256:" + "a".repeat(64)]) assert.deepEqual(provider.check({ ...spec, image }), [], image);
	for (const image of ["a b", "-x", "$(id)", "https://example.com/box"]) assert.deepEqual(provider.check({ ...spec, image }).map((one) => one.field), ["image"], image);
	assert.deepEqual(provider.check({ ...spec, image: IMAGE, cpus: 2, memoryMb: 4096 }), []);
	assert.deepEqual(provider.check({ ...spec, image: IMAGE, cpus: 1.5 }).map((one) => one.field), ["cpus"]);
	assert.deepEqual(provider.check({ ...spec, image: IMAGE, cpus: 0 }).map((one) => one.field), ["cpus"]);
	assert.deepEqual(provider.check({ ...spec, image: IMAGE, memoryMb: 512.5 }).map((one) => one.field), ["memoryMb"]);
	assert.equal(rest.calls.length, 0);
});

test("the exec passes every check of the exec pre-check, over real processes behind the gateway", { timeout: 120_000 }, async (t) => {
	if (!HAS_PROC) return t.skip("no /proc here");
	const { host } = await setup(t);
	const id = await running(host);
	const report = await checkExecStream(host, id, { longMs: 2_000, stepMs: 10_000, largeBytes: 1024 * 1024, largeMs: 30_000, unreadMs: 1_000 });
	assert.equal(report.pass, true, formatExecStream(report));
});

test("the provider's Core conformance cases pass through the Heaven REST calls and the SSH gateway, the daemon uploaded through stdin, and leave nothing behind", { timeout: 120_000 }, async (t) => {
	const { conformanceCases, runConformance } = await import("../dist/conformance/index.js");
	const cases = conformanceCases.filter((one) => one.group === "provider" && one.level === "core" && one.id !== "provider.deadline");
	const machines = fakeHost();
	const { rest, provider } = await setup(t, { backend: machines.host, deletingReads: 0 }, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	const report = await runConformance(provider, { image: IMAGE, cases, caseTimeoutMs: 30_000, cleanupTimeoutMs: 10_000 });
	assert.ok(report.results.length >= 3, report.results.map(({ id }) => id).join(" "));
	assert.deepEqual(
		report.results.filter(({ status }) => status !== "pass").map(({ id, status, reason }) => `${id} ${status}: ${reason}`),
		[],
	);
	assert.deepEqual(report.cleanup.sweep.stillThere, []);
	assert.equal(rest.computers.size, 0, "every Computer made was deleted");
	assert.ok(machines.uploads.length > 0 && machines.uploads.every(({ through }) => through === "exec"), "the daemon went through the exec's stdin");
});

// --- the registry and the conformance module ---

test("the registry builds Heaven from its options alone, and its source reads no environment and writes nowhere", async () => {
	const rest = fakeRest();
	const provider = await registry.providerFor("heaven", { apiKey: KEY, sshKey: ACCOUNT.private, pool: POOL, ssh2: { Client: class {} }, fetch: rest.fetch, apiUrl: API_URL });
	assert.equal(provider.id, "heaven");
	assert.deepEqual(rest.calls, []);
	const source = readFileSync(new URL("../dist/heaven.js", import.meta.url), "utf8");
	assert.doesNotMatch(source, /process\.env/);
	assert.doesNotMatch(source, /COMPUTER_HEAVEN_/);
	assert.doesNotMatch(source, /\bconsole\.|process\.(stdout|stderr)/);
	assert.doesNotMatch(source, /^\s*import\s[^(]*from\s+["']ssh2["']/m, "no static import of ssh2");
	assert.equal(poolOf(KEY, POOL), poolOf(KEY, POOL, "https://heaven.dev/"));
	assert.doesNotMatch(poolOf(KEY, POOL), new RegExp(KEY));
	assert.notEqual(poolOf(KEY, POOL), poolOf(KEY, "another"));
});

test("the conformance module reads COMPUTER_HEAVEN_* alone, needs its live switch first, and its sweep's host and scope need none", async () => {
	const { live, ...names } = ENV;
	assert.equal(live, "AGENTRUN_COMPUTER_LIVE_HEAVEN");
	for (const name of Object.values(names)) assert.match(name, /^COMPUTER_HEAVEN_[A-Z0-9_]+$/);
	const env = { [ENV.key]: KEY, [ENV.sshKey]: ACCOUNT.private, [ENV.pool]: POOL };
	assert.deepEqual(settingsFromEnv(env), { apiKey: KEY, sshKey: ACCOUNT.private, pool: POOL });
	assert.deepEqual(settingsFromEnv({ ...env, [ENV.apiUrl]: API_URL, [ENV.daemon]: "/tmp/computerd", [ENV.kind]: "desktop", HEAVEN_API_KEY: BARE }), { apiKey: KEY, sshKey: ACCOUNT.private, pool: POOL, apiUrl: API_URL, daemonPath: "/tmp/computerd", kind: "desktop" });
	for (const missing of [ENV.key, ENV.sshKey, ENV.pool]) {
		const { [missing]: _, ...without } = env;
		assert.throws(
			() => settingsFromEnv({ ...without, HEAVEN_API_KEY: BARE }),
			(error) => error.message.includes(`set ${missing}`) && !error.message.includes(BARE) && !error.message.includes(KEY),
		);
	}
	const rest = fakeRest();
	const doubles = { ssh2: { Client: class {} }, fetch: rest.fetch };
	await assert.rejects(conformanceModule.createProvider({ env, ...doubles }), /set AGENTRUN_COMPUTER_LIVE_HEAVEN=1/);
	await assert.rejects(conformanceModule.createDriftedProvider({ env, ...doubles }), /set AGENTRUN_COMPUTER_LIVE_HEAVEN=1/);
	const provider = await conformanceModule.createProvider({ env: { ...env, [ENV.live]: "1" }, ...doubles });
	assert.equal(provider.capabilities().maxLifetimeMs, 30 * 60_000, "a conformance computer lives at most 30 minutes");
	assert.equal(await conformanceModule.conformanceImage({ env: { ...env, [ENV.live]: "1" }, ...doubles }), boxImageRef());
	assert.equal(await conformanceModule.conformanceImage({ env: { [ENV.image]: "ghcr.io/me/box:1" } }), "ghcr.io/me/box:1");
	const host = await conformanceModule.createHost({ env, ...doubles });
	assert.equal(host.descriptor.id, "heaven");
	assert.equal(sweepScope({ env }), poolOf(KEY, POOL));
	assert.doesNotMatch(sweepScope({ env }), new RegExp(KEY));
	assert.deepEqual(rest.calls, []);
	// The real ssh2 is what create() loads when none is given.
	assert.equal((await create({ apiKey: KEY, sshKey: ACCOUNT.private, pool: POOL, fetch: rest.fetch })).id, "heaven");
	assert.equal(typeof ssh2.Client, "function");
});
