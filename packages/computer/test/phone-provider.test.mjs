// The phone kind's provider (src/phone-harness.ts) on the phone harness's cloud Android, against a fake of its HTTPS API
// (an injected fetch) and of the phone it rents (an injected adb transport), test/fake-phone-harness.mjs: the phone's
// phoned there is a stand-in, so these tests are the provider's own (the API, the ledger, adb, and phoned's start and
// end); phoned's answers are its JVM tests' (daemon-android/) and test/phoned/'s. No port is opened, no adb runs, and no
// test waits on the wall clock: the fake's clock moves on when the provider sleeps.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import test, { after } from "node:test";
import { computerNameFor, kindRefusals, PHONE_GROUPS } from "../dist/index.js";
import { PROTOCOL_VERSION } from "../dist/protocol.js";
import { ADB_CODE, ADB_HOST, fakeClock, fakePhoneHarness, KEY, PHONED_JAR, PHONED_SERVICE } from "./fake-phone-harness.mjs";
import { refusesHttp } from "./https-refusal.mjs";

const phone = await import("../dist/phone-harness.js");
const { create, memoryLedger, adbCli } = phone;
const conformance = await import("../dist/conformance/phone-harness.js");

const dir = mkdtempSync(join(tmpdir(), "computer-phone-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const SPEC = { image: "android", lifetimeMs: 10 * 60_000, network: "open" };
let requests = 0;
/** A create's context: a new request each time. */
const req = () => ({ requestId: `phone-provider-${++requests}` });
/** Where the provider puts phoned on a phone: its jar, named by the jar's sha256. */
const REMOTE = `/data/local/tmp/phoned-${createHash("sha256").update(readFileSync(PHONED_JAR)).digest("hex").slice(0, 16)}.jar`;

/** A provider over a fresh fake, with its ledger. */
async function setup(fakeOptions = {}, options = {}) {
	const fake = fakePhoneHarness(fakeOptions);
	const ledger = options.ledger ?? memoryLedger();
	const provider = await create({ apiKey: KEY, fetch: fake.fetch, adb: fake.adb, ledger, now: fake.clock.now, sleep: fake.clock.sleep, phoned: PHONED_JAR, ...options });
	return { fake, provider, ledger };
}

const noKey = (value) => assert.ok(!JSON.stringify(value).includes(KEY), `the key is not in ${JSON.stringify(value).slice(0, 300)}`);

test("create(options) builds the phone-harness provider from its options alone: an Android phone the provider answers for, no daemon, no mount", async () => {
	assert.equal(phone.MOUNT, undefined, "its mounts are its descriptor's, exported nowhere else");
	assert.equal(phone.ENV, undefined, "the provider file names no environment variable");
	assert.equal(phone.fromEnv, undefined);
	const { provider } = await setup();
	assert.equal(provider.id, "phone-harness");
	const caps = provider.capabilities();
	assert.deepEqual(
		{ kind: caps.kind, os: caps.os, daemon: caps.daemon, lifetime: caps.lifetime, network: caps.network, release: caps.release, groups: caps.groups, isolation: caps.isolation },
		{ kind: "android", os: "android", daemon: "none", lifetime: "vendor", network: ["open"], release: ["delete"], groups: PHONE_GROUPS, isolation: "vm" },
	);
	assert.deepEqual(PHONE_GROUPS, ["exec", "screen", "input.keys", "input.touch", "apps", "ui"]);
	assert.equal(caps.maxLifetimeMs, 30 * 60_000, "30 min by default");
	assert.deepEqual(kindRefusals(caps), []);
	assert.equal(provider.extend, undefined, "the phone harness has no extend");
	await assert.rejects(create({ fetch: () => assert.fail("no call") }), /options\.apiKey/);
	await assert.rejects(create({ apiKey: KEY, platform: "ios" }), /^Error: platform "ios" is not offered yet: the phone-harness provider rents a cloud Android; an iPhone is a later change$/);
	await assert.rejects(create({ apiKey: KEY, platform: "windows" }), /platform "windows"/);
});

test("the API URL is https alone, loopback included, so the key never crosses in the clear: the provider refuses another before any call", async () => {
	const heard = [];
	const fetch = async (url) => (heard.push(url), new Response("[]", { status: 200 }));
	for (const baseUrl of ["http://api.phone-harness.com", "http://10.0.0.5:8080", "http://127.0.0.1:8080", "http://[::1]:8080", "http://localhost:8080", "ws://api.phone-harness.com"]) {
		await assert.rejects(create({ apiKey: KEY, baseUrl, fetch }), refusesHttp("the phone harness URL", baseUrl, KEY));
	}
	await assert.rejects(create({ apiKey: KEY, baseUrl: "api.phone-harness.com", fetch }), (error) => /the phone harness URL is not a URL/.test(error.message) && !error.message.includes(KEY));
	assert.deepEqual(heard, [], "no call went out");
	// An https base with a trailing slash is taken, the slash dropped.
	const fake = fakePhoneHarness();
	const redirects = [];
	const provider = await create({ apiKey: KEY, baseUrl: "https://api.phone-harness.com/", fetch: (url, init) => (heard.push(url), redirects.push(init?.redirect), fake.fetch(url, init)), adb: fake.adb, now: fake.clock.now, sleep: fake.clock.sleep, phoned: PHONED_JAR });
	const made = await provider.create(SPEC, req());
	assert.equal(made.ok, true, JSON.stringify(made.error));
	assert.ok(heard.length > 0 && heard.every((url) => url.startsWith("https://api.phone-harness.com/") && !url.startsWith("https://api.phone-harness.com//")), heard.join(", "));
	// A redirect is never followed, so the key's header never goes on to another URL, as rest.ts's client does.
	assert.ok(redirects.every((redirect) => redirect === "error"), JSON.stringify(redirects));
});

test("a create answered by a redirect keeps its request key and is looked up by it", async () => {
	const heard = [];
	// The service acts on each call, then answers some with a redirect (a 303 after a create is the usual POST answer).
	// fetch, told never to follow one, rejects it as undici does: "fetch failed", caused by "unexpected redirect".
	const redirecting = (fake, redirected) => async (url, init = {}) => {
		const call = `${init.method ?? "GET"} ${new URL(url).pathname}`;
		heard.push(call);
		const answer = await fake.fetch(url, init);
		if (!redirected(call)) return answer;
		assert.equal(init.redirect, "error", "a redirect is never followed: it would carry the key");
		throw new TypeError("fetch failed", { cause: new Error("unexpected redirect") });
	};
	const made = (fake, ledger, redirected) => create({ apiKey: KEY, fetch: redirecting(fake, redirected), adb: fake.adb, ledger, now: fake.clock.now, sleep: fake.clock.sleep, phoned: PHONED_JAR });
	const fake = fakePhoneHarness();
	const ledger = memoryLedger();
	const provider = await made(fake, ledger, (call) => call === "POST /sessions");
	const created = await provider.create(SPEC, req());
	const key = fake.requests()[0].headers["idempotency-key"];
	assert.deepEqual(heard.slice(0, 2), ["POST /sessions", `GET /sessions/requests/${key}`], "a redirect is no refusal: the service may have made the phone, so create asks for it by the request's key");
	assert.equal(created.ok, true, JSON.stringify(created));
	assert.deepEqual([...fake.sessions.keys()], [created.value.id], "the phone the service made is the one create answers");
	assert.equal(heard.filter((call) => call === "POST /sessions").length, 1, "never posted again");
	assert.deepEqual((await ledger.list()).map((entry) => [entry.id, entry.request]), [[created.value.id, undefined]]);
	noKey(created);
	// The lookup meets a redirect too: create fails in the client's words for both, and the ledger keeps the key, so
	// list() finds the phone the service made.
	heard.length = 0;
	const lost = fakePhoneHarness();
	const kept = memoryLedger();
	const both = await made(lost, kept, (call) => call === "POST /sessions" || call.startsWith("GET /sessions/requests/"));
	const failed = await both.create(SPEC, req());
	const lostKey = lost.requests()[0].headers["idempotency-key"];
	assert.deepEqual(heard, ["POST /sessions", `GET /sessions/requests/${lostKey}`]);
	assert.equal(failed.ok, false, JSON.stringify(failed));
	assert.deepEqual([failed.error.code, failed.error.vendor], ["vendor", "phone-harness"]);
	assert.match(
		failed.error.message,
		/^POST \/sessions: the API answered with a redirect, which is never followed: it would carry the key; and the service has no session for the request: GET \/sessions\/requests\/[0-9a-f]+: the API answered with a redirect, which is never followed: it would carry the key; the ledger keeps the request's key/,
	);
	assert.deepEqual((await kept.list()).map((entry) => entry.request), [lostKey], "the request's key is kept");
	noKey(failed);
});

test("an error answer keeps its status's code when its words break off, and one with no words says its status's name", async () => {
	const listed = async (status, body) => (await create({ apiKey: KEY, fetch: async () => new Response(body, { status }), phoned: PHONED_JAR })).list({});
	const broken = () => new ReadableStream({ start: (controller) => controller.error(new Error("socket hang up")) });
	assert.deepEqual((await listed(401, broken())).error, { code: "denied", message: "GET /sessions: the phone harness refused the API key (401): Unauthorized" });
	assert.deepEqual((await listed(403, broken())).error, { code: "denied", message: "GET /sessions: Forbidden (403)" });
	assert.deepEqual((await listed(404, broken())).error, { code: "not_found", message: "GET /sessions: Not Found (404)" });
	assert.deepEqual((await listed(502, "")).error, { code: "vendor", vendor: "phone-harness", message: "GET /sessions: Bad Gateway (502)" });
});

test("check() refuses in words what a cloud phone cannot be, with no call", async () => {
	const { provider, fake } = await setup();
	assert.deepEqual(provider.check(SPEC), []);
	const field = (spec) => provider.check(spec).map((r) => r.field);
	assert.deepEqual(field({ ...SPEC, network: "none" }), ["network"]);
	assert.deepEqual(field({ ...SPEC, network: { allow: ["example.com"] } }), ["network"]);
	assert.deepEqual(field({ ...SPEC, lifetimeMs: 30 * 60_000 + 1 }), ["lifetimeMs"]);
	assert.deepEqual(field({ ...SPEC, user: "0" }), ["user"]);
	assert.deepEqual(field({ ...SPEC, cpus: 2, memoryMb: 1024, pids: 10, workdir: "/x" }), ["cpus", "memoryMb", "pids", "workdir"]);
	assert.deepEqual(field({ ...SPEC, mount: { kind: "bind", path: "/tmp" } }), ["mount"]);
	assert.ok(provider.check({ ...SPEC, network: "none" })[0].message.length > 0);
	const refused = await provider.create({ ...SPEC, network: "none" }, req());
	assert.equal(refused.ok, false);
	assert.equal(refused.error.code, "refused");
	assert.deepEqual(fake.requests(), []);
});

test("create rents a cloud Android for the lifetime, waits until it is ready, and keeps its labels in the ledger; list, attach and release read them back", async () => {
	const { provider, fake, ledger } = await setup({ readyAfter: 3 });
	const created = await provider.create({ ...SPEC, lifetimeMs: 90_500, labels: { run: "r1", role: "a" } }, { requestId: "phone-rents" });
	assert.equal(created.ok, true, JSON.stringify(created));
	const { id, name } = created.value;
	assert.equal(id, "sess_0001", "the session's id");
	assert.equal(name, computerNameFor("phone-rents"), "the request's name");
	const [post, ...gets] = fake.requests();
	assert.deepEqual([post.method, post.path, post.body], ["POST", "/sessions", { platform: "android", kind: "emulator", timeout_seconds: 91 }]);
	assert.equal(post.headers["idempotency-key"], createHash("sha256").update("phone-rents").digest("hex"), "the request's key, the same for every create of it");
	assert.equal(post.headers.authorization, `Bearer ${KEY}`);
	assert.deepEqual(gets.map((r) => `${r.method} ${r.path}`), [`GET /sessions/${id}`, `GET /sessions/${id}`, `GET /sessions/${id}`], "polled until ready");
	const entry = await ledger.get(id);
	assert.deepEqual(entry.labels, { run: "r1", role: "a" });
	assert.equal(entry.image, "android");
	assert.equal(entry.deadline, new Date(fake.sessions.get(id).expires_at * 1000).toISOString());

	// Another session on the account, which this provider did not make, is never listed, attached or released.
	fake.sessions.set("sess_other", { id: "sess_other", state: "ready", platform: "android", kind: "emulator", expires_at: fake.clock.now() / 1000 + 600 });
	const listed = await provider.list({ run: "r1" });
	assert.equal(listed.ok, true, JSON.stringify(listed));
	assert.deepEqual(
		listed.value.map((info) => [info.ref.id, info.ref.name, info.state, info.network, info.labels.role, info.deadline?.toISOString()]),
		[[id, name, "running", "open", "a", entry.deadline]],
	);
	assert.deepEqual((await provider.list({ run: "r2" })).value, []);
	const attached = await provider.attach({ labels: { run: "r1" } });
	assert.equal(attached.ok, true, JSON.stringify(attached));
	assert.deepEqual(attached.value.spec, { image: "android", user: "2000:2000", network: "open", deadline: new Date(entry.deadline), kind: "android" });
	assert.equal((await provider.attach({ id })).ok, true);
	const foreign = await provider.attach({ id: "sess_other" });
	assert.equal(foreign.error.code, "not_found");
	assert.match(foreign.error.message, /sess_other is not a phone this provider made/);

	const stop = await provider.release(created.value, "stop");
	assert.equal(stop.error.code, "unsupported");
	assert.match(stop.error.message, /no stop/);
	assert.deepEqual(await provider.release(created.value, "delete"), { ok: true, value: undefined });
	assert.equal(fake.sessions.has(id), false);
	assert.equal(await ledger.get(id), undefined, "the ledger forgets it");
	assert.deepEqual(await provider.release(created.value, "delete"), { ok: true, value: undefined }, "a delete of one already gone is ok");
	assert.equal(fake.sessions.has("sess_other"), true);
	assert.deepEqual((await provider.list({ run: "r1" })).value, []);
});

test("release ends only a phone the ledger names: another session on the account is refused not_found with no DELETE, and one already gone is ok", async () => {
	const { provider, fake } = await setup();
	fake.sessions.set("sess_other", { id: "sess_other", state: "ready", platform: "android", kind: "emulator", expires_at: fake.clock.now() / 1000 + 600 });
	const foreign = await provider.release({ id: "sess_other", name: "sess_other" }, "delete");
	assert.equal(foreign.ok, false, JSON.stringify(foreign));
	assert.equal(foreign.error.code, "not_found");
	assert.match(foreign.error.message, /^sess_other is not a phone this provider made: it is not ended$/);
	assert.equal(fake.sessions.has("sess_other"), true, "the other session still runs");
	assert.deepEqual(await provider.release({ id: "sess_gone", name: "sess_gone" }, "delete"), { ok: true, value: undefined }, "a phone no one holds any more is ok to release");
	assert.deepEqual(fake.requests().filter((r) => r.method === "DELETE"), [], "no DELETE for an id the ledger does not name");
});

test("two servers can create a phone for the same run and epoch on one account", async () => {
	const fake = fakePhoneHarness();
	const fetch = (url, init) => {
		if (init?.method === "POST" && new URL(url).pathname === "/sessions") {
			const key = new Headers(init.headers).get("idempotency-key");
			const held = [...fake.sessions.values()].find((row) => row.request_key === key);
			if (held) return fake.fetch(new URL(`/sessions/${held.id}`, url), { headers: init.headers });
		}
		return fake.fetch(url, init);
	};
	const make = (ledger) => create({ apiKey: KEY, fetch, adb: fake.adb, ledger, now: fake.clock.now, sleep: fake.clock.sleep, phoned: PHONED_JAR });
	const ledgers = [memoryLedger(), memoryLedger()];
	const request = { requestId: "same-run#3" };
	const servers = ["0123456789ab", "abcdef012345"];
	const ids = [];
	for (const [i, ledger] of ledgers.entries()) {
		const labels = { "agentrun.run": "same-run", "agentrun.epoch": "3", "agentrun.run.server": servers[i] };
		const made = await (await make(ledger)).create({ ...SPEC, labels }, request);
		assert.equal(made.ok, true, JSON.stringify(made));
		ids.push(made.value.id);
		assert.deepEqual((await ledger.list()).map((row) => [row.id, row.labels]), [[made.value.id, labels]]);
		assert.deepEqual(await (await make(ledger)).create({ ...SPEC, labels }, request), made);
	}
	assert.notEqual(...ids, "each store holds a different vendor session");
	assert.equal(fake.sessions.size, 2);
});

test("gone says a released phone is gone only once its own GET is a 404: closing is not gone, and a service that fails is no answer", async () => {
	const { provider, fake } = await setup({ endLag: 3 });
	const { value: ref } = await provider.create(SPEC, { requestId: "phone-gone" });
	assert.deepEqual(await provider.gone(ref), { ok: true, value: false }, "a phone that is up");
	assert.equal((await provider.release(ref, "delete")).ok, true);
	assert.deepEqual((await provider.list({})).value, [], "the listing leaves it out at once");
	assert.deepEqual(await provider.gone(ref), { ok: true, value: false }, "still closing");
	for (let more = 0; more < 5 && fake.sessions.has(ref.id); more++) await provider.gone(ref);
	assert.deepEqual(await provider.gone(ref), { ok: true, value: true });
	assert.equal((await provider.gone(ref, { signal: AbortSignal.abort() })).ok, false);
	assert.equal(fake.requests().filter((one) => one.method === "DELETE").length, 1, "asking ends nothing");
});

test("a pending phone request keeps its recorded identity after a server upgrade", async () => {
	for (const posted of [true, false]) {
		const { provider, fake, ledger } = await setup();
		const request = { requestId: "pending-run#3" };
		const labels = { "agentrun.run": "pending-run", "agentrun.epoch": "3" };
		const spec = { ...SPEC, labels };
		const key = createHash("sha256").update(request.requestId).digest("hex");
		const name = computerNameFor(request.requestId);
		if (posted) {
			const initial = await provider.create(spec, request);
			assert.equal(initial.ok, true, JSON.stringify(initial));
			await ledger.remove(initial.value.id);
		}
		await ledger.put({ id: `pending-${key}`, name, labels, image: SPEC.image, deadline: new Date(fake.clock.now() + 600_000).toISOString(), request: key });
		const restarted = await create({ apiKey: KEY, fetch: fake.fetch, adb: fake.adb, ledger, now: fake.clock.now, sleep: fake.clock.sleep, phoned: PHONED_JAR });
		const stamped = { ...SPEC, labels: { ...labels, "agentrun.run.server": "0123456789ab" } };
		const found = await restarted.create(stamped, request);
		assert.equal(found.ok, true, JSON.stringify(found));
		assert.deepEqual(found.value, { id: "sess_0001", name });
		assert.deepEqual(fake.requests().filter((r) => r.method === "POST").map((r) => r.headers["idempotency-key"]), [key]);
		assert.deepEqual((await ledger.list()).map((row) => row.labels), [labels]);
		assert.deepEqual(await restarted.release(found.value, "delete"), { ok: true, value: undefined });
		assert.deepEqual(await ledger.list(), []);
		const spent = await restarted.create(stamped, request);
		assert.equal(spent.error?.code, "exists", "a spent legacy request cannot rent another phone");
		assert.equal(fake.requests().filter((r) => r.method === "POST").length, 1);
	}
});

test("create is once per request: a retry at once, once it is ready, and from another provider on the same ledger answers the phone the first rented; other labels or another image are exists", async () => {
	const { provider, fake, ledger } = await setup({ readyAfter: 3 });
	const spec = { ...SPEC, labels: { run: "r1" } };
	const context = { requestId: "phone-retried" };
	const [first, early] = await Promise.all([provider.create(spec, context), provider.create(spec, context)]);
	assert.equal(first.ok, true, JSON.stringify(first));
	assert.deepEqual(first.value, { id: "sess_0001", name: computerNameFor("phone-retried") });
	assert.deepEqual(early, first, "a retry while the first starts shares its answer");
	assert.deepEqual(await provider.create(spec, context), first, "a retry once it is ready");
	const other = await create({ apiKey: KEY, fetch: fake.fetch, adb: fake.adb, ledger, now: fake.clock.now, sleep: fake.clock.sleep, phoned: PHONED_JAR });
	assert.deepEqual(await other.create(spec, context), first, "a retry from another provider on the same ledger");
	assert.equal(fake.requests().filter((r) => r.method === "POST" && r.path === "/sessions").length, 1, "one phone rented");
	for (const [asked, words] of [
		[{ ...spec, labels: { run: "r2" } }, /label run: asked "r2", read back "r1"/],
		[{ ...spec, labels: { run: "r1", role: "a" } }, /label role: asked "a", read back nothing/],
		[{ ...spec, image: "android-15" }, /image: asked android-15, read back android/],
	]) {
		const refused = await other.create(asked, context);
		assert.equal(refused.error?.code, "exists", JSON.stringify(refused));
		assert.match(refused.error.message, new RegExp(`^${first.value.name} was made for this request with another spec, so it is not returned: `));
		assert.match(refused.error.message, words);
	}
	const flying = await Promise.all([provider.create({ ...spec, labels: { run: "r3" } }, { requestId: "phone-flying" }), provider.create(spec, { requestId: "phone-flying" })]);
	assert.equal(flying[0].ok, true);
	assert.match(flying[1].error?.message ?? "", /is being made for this request with another spec, so it is not returned: label run: asked "r1", in flight "r3"/);
});

test("a request whose phone was released or ended is spent: the same request id again is exists, in words, and rents nothing", async () => {
	const { provider, fake, ledger } = await setup({ endLag: 3 });
	const ended = /^computer-[0-9a-f]{12} was made for this request and has ended: create with a new request id$/;
	const made = await provider.create(SPEC, { requestId: "phone-released" });
	assert.deepEqual(await provider.release(made.value, "delete"), { ok: true, value: undefined });
	// From this provider, and from another on the same ledger while the service is still ending the phone.
	const other = await create({ apiKey: KEY, fetch: fake.fetch, adb: fake.adb, ledger, now: fake.clock.now, sleep: fake.clock.sleep, phoned: PHONED_JAR });
	for (const one of [provider, other]) {
		const again = await one.create(SPEC, { requestId: "phone-released" });
		assert.equal(again.error?.code, "exists", JSON.stringify(again));
		assert.match(again.error.message, ended);
	}
	// A phone the service ended on its own: its session is gone.
	const lost = await provider.create(SPEC, { requestId: "phone-lost" });
	fake.sessions.delete(lost.value.id);
	const gone = await other.create(SPEC, { requestId: "phone-lost" });
	assert.equal(gone.error?.code, "exists");
	assert.match(gone.error.message, ended);
	assert.equal(fake.requests().filter((r) => r.method === "POST" && r.path === "/sessions").length, 2, "nothing rented for a spent request");
});

test("a retry of a request whose create lost both its answer and its recovery finds the phone by the request's key, and rents no second one", async () => {
	const { provider, fake, ledger } = await setup();
	const key = createHash("sha256").update("phone-recovered").digest("hex");
	const name = computerNameFor("phone-recovered");
	// What the lost create left: the service made the phone under the key, and the ledger holds the key alone.
	fake.sessions.set("sess_lost", { id: "sess_lost", state: "ready", platform: "android", kind: "emulator", expires_at: fake.clock.now() / 1000 + 600, request_key: key });
	await ledger.put({ id: `pending-${key}`, name, labels: { run: "r1" }, image: "android", deadline: new Date(fake.clock.now() + 600_000).toISOString(), request: key });
	const again = await provider.create({ ...SPEC, labels: { run: "r1" } }, { requestId: "phone-recovered" });
	assert.deepEqual(again, { ok: true, value: { id: "sess_lost", name } });
	assert.equal(fake.requests().some((r) => r.method === "POST" && r.path === "/sessions"), false, "no POST");
	assert.deepEqual((await ledger.list()).map((entry) => [entry.id, entry.name]), [["sess_lost", name]], "the key swapped for the phone's entry");
});

// The hang guard only bounds a failure: on a pass nothing waits on a timer.
test("a retry that finds its request's phone still starting waits as a fresh create does: each read bounded by what readyMs has left, and a phone ready only past its deadline is spent", { timeout: 10_000 }, async () => {
	const held = async (requestId, session, deadlineMs, fakeOptions, options = {}) => {
		const name = computerNameFor(requestId);
		const made = await setup(fakeOptions, { readyMs: 10_000, pollMs: 2000, requestMs: 30_000, ...options });
		const now = made.fake.clock.now();
		made.fake.sessions.set(session, { id: session, state: "provisioning", gets: 0, platform: "android", kind: "emulator", expires_at: (now + deadlineMs) / 1000 });
		await made.ledger.put({ id: session, name, labels: {}, image: SPEC.image, deadline: new Date(now + deadlineMs).toISOString() });
		return { ...made, name, create: () => made.provider.create(SPEC, { requestId }) };
	};
	// A read that stalls is cut off by what readyMs has left, not by requestMs, and the phone is left to the create that
	// rented it.
	const { timeout, made } = testTimers();
	let stalledNow;
	const stalled = new Promise((resolve) => (stalledNow = resolve));
	let reads = 0;
	const stall = ({ method, path }) => method === "GET" && path === "/sessions/sess_held" && ++reads === 3 && (stalledNow(), true);
	const slow = await held("phone-held-slow", "sess_held", 600_000, { readyAfter: 10, stall }, { timeout });
	const pending = slow.create();
	await stalled;
	assert.deepEqual(made.map((one) => one.ms), [10_000, 8_000, 6_000], "two reads and two polls of 2 s: the third read may take the 6 s readyMs has left");
	made.at(-1).fire();
	const late = await pending;
	assert.equal(late.error?.code, "timeout", JSON.stringify(late));
	assert.match(late.error.message, /^the phone sess_held was not ready within 10 s: GET \/sessions\/sess_held did not answer within 6 s$/);
	assert.equal(slow.fake.requests().some((r) => r.method === "DELETE" || r.method === "POST"), false, "nothing ended, nothing rented");
	// Ready only once its deadline passed (the second read, 2 s on, of a phone with 1 s left): spent, never answered.
	const expired = await held("phone-held-expired", "sess_expired", 1000, { readyAfter: 2 });
	const spent = await expired.create();
	assert.equal(spent.error?.code, "exists", JSON.stringify(spent));
	assert.match(spent.error.message, /^computer-[0-9a-f]{12} was made for this request and has ended: create with a new request id$/);
	assert.equal(expired.fake.sessions.get("sess_expired")?.state, "ready", "it did come up, past its deadline");
	assert.equal(expired.fake.requests().some((r) => r.method === "POST"), false, "nothing rented");
});

test("a phone whose end is still in flight: a second release is ok, it is neither listed nor attached, and the ledger forgets it once its GET is a 404", async () => {
	// As the live service did in run 7: after the DELETE the session is still there, closing, for a few reads.
	const { provider, fake, ledger } = await setup({ endLag: 3 });
	const { value: ref } = await provider.create({ ...SPEC, labels: { run: "r1" } }, req());
	assert.deepEqual(await provider.release(ref, "delete"), { ok: true, value: undefined });
	assert.equal(fake.sessions.get(ref.id)?.state, "closing", "the service is still ending it");
	assert.deepEqual(await provider.release(ref, "delete"), { ok: true, value: undefined }, "a second delete of the same phone is ok");
	assert.ok(await ledger.get(ref.id), "the ledger keeps it while it ends");
	assert.deepEqual((await provider.list({ run: "r1" })).value, [], "a phone being ended is not listed");
	assert.equal((await provider.attach({ id: ref.id })).error?.code, "not_found", "as for a deleted computer");
	assert.equal((await provider.attach({ labels: { run: "r1" } })).error?.code, "not_found");
	assert.equal((await provider.connect(ref)).error?.code, "not_found");
	// Once its own GET is a 404, a release forgets it, and is still ok.
	for (let i = 0; i < 5 && (await ledger.get(ref.id)); i++) assert.deepEqual(await provider.release(ref, "delete"), { ok: true, value: undefined });
	assert.equal(await ledger.get(ref.id), undefined, "forgotten once gone");
	assert.equal(fake.sessions.has(ref.id), false);
	// Another session on the account, live, is still refused with no DELETE.
	fake.sessions.set("sess_other", { id: "sess_other", state: "ready", platform: "android", kind: "emulator", expires_at: fake.clock.now() / 1000 + 600 });
	assert.equal((await provider.release({ id: "sess_other", name: "sess_other" }, "delete")).error?.code, "not_found");
	assert.equal(fake.requests().some((r) => r.method === "DELETE" && r.path === "/sessions/sess_other"), false);
});

test("a session the service ended is gone to attach and list, and the ledger forgets it; its request stays spent", async () => {
	const { provider, fake, ledger } = await setup();
	const spec = { ...SPEC, labels: { run: "r1" } };
	const created = await provider.create(spec, { requestId: "phone-gone-attach" });
	const other = await provider.create(spec, { requestId: "phone-gone-list" });
	fake.sessions.delete(created.value.id);
	fake.sessions.delete(other.value.id);
	assert.equal((await provider.attach({ id: created.value.id })).error.code, "gone");
	assert.deepEqual((await ledger.list()).map((e) => e.id), [other.value.id], "attach forgot the one it found gone");
	assert.deepEqual((await provider.list({ run: "r1" })).value, []);
	assert.deepEqual(await ledger.list(), [], "and list the other");
	// A retry of either request after its entry was forgotten is exists, never a second POST /sessions.
	for (const requestId of ["phone-gone-attach", "phone-gone-list"]) {
		const again = await provider.create(spec, { requestId });
		assert.equal(again.error?.code, "exists", requestId);
		assert.match(again.error.message, /^computer-[0-9a-f]{12} was made for this request and has ended: create with a new request id$/);
	}
	assert.equal(fake.requests().filter((r) => r.method === "POST" && r.path === "/sessions").length, 2, "nothing rented for a spent request");
});

test("two providers on one ledger: a create of the request with another spec while the first is in flight is refused exists before it can POST the request's key; one of the same spec after shares its phone", async () => {
	const fake = fakePhoneHarness();
	const base = memoryLedger();
	const make = (ledger) => create({ apiKey: KEY, fetch: fake.fetch, adb: fake.adb, ledger, now: fake.clock.now, sleep: fake.clock.sleep, phoned: PHONED_JAR });
	const spec = { ...SPEC, labels: { run: "a" } };
	const context = { requestId: "phone-two-providers" };
	// Another process's provider, on the same ledger: it creates the request while this one's claim is just made.
	const other = await make(base);
	let during;
	let same;
	const ledger = {
		...base,
		claim: async (entry) => {
			const claimed = await base.claim(entry);
			if (claimed && during === undefined) {
				during = await Promise.all([other.create({ ...spec, labels: { run: "b" } }, context), other.create({ ...SPEC }, context)]);
				// The same spec waits for this create's phone, never sending the key itself.
				same = other.create(spec, context);
			}
			return claimed;
		},
	};
	const provider = await make(ledger);
	const created = await provider.create(spec, context);
	assert.equal(created.ok, true, JSON.stringify(created));
	assert.deepEqual(await same, created, "the same spec, in flight on the other provider, answers the phone this one made");
	for (const refused of during) {
		assert.equal(refused.error?.code, "exists", JSON.stringify(refused));
		assert.match(refused.error.message, /^computer-[0-9a-f]{12} is being made for this request with another spec, so it is not returned: label/);
	}
	assert.match(during[0].error.message, /label run: asked "b", in flight "a"/);
	assert.match(during[1].error.message, /labels run: in flight, never asked for/);
	assert.equal(fake.requests().filter((r) => r.method === "POST" && r.path === "/sessions").length, 1, "only the first POSTed the request's key");
	assert.deepEqual((await base.list()).map((e) => [e.id, e.labels]), [[created.value.id, { run: "a" }]], "the phone keeps the labels it was made with");
	assert.deepEqual(await other.create(spec, context), created, "the same spec from the other provider answers the same phone");
	assert.equal(fake.requests().some((r) => r.method === "DELETE"), false, "and nothing ended it");
});

test("a create that recovers its request's phone by the key never writes over the entry another create recorded, nor its release", async () => {
	const fake = fakePhoneHarness();
	const { consume: _consume, swap: _swap, ...base } = memoryLedger();
	const make = (ledger) => create({ apiKey: KEY, fetch: fake.fetch, adb: fake.adb, ledger, now: fake.clock.now, sleep: fake.clock.sleep, phoned: PHONED_JAR });
	const spec = { ...SPEC, labels: { run: "a" } };
	const requestId = "phone-recovered-released";
	const made = await (await make(base)).create(spec, { requestId });
	assert.equal(made.ok, true, JSON.stringify(made));
	// As if that create's answer was lost: the ledger holds only the request's pending key.
	const key = createHash("sha256").update(requestId).digest("hex");
	const entry = await base.get(made.value.id);
	await base.remove(made.value.id);
	await base.put({ ...entry, id: `pending-${key}`, request: key });
	// While this create asks the service by the key, another create records the phone, and its caller releases it.
	const released = { ...entry, released: new Date(fake.clock.now()).toISOString() };
	const ledger = {
		...base,
		claim: async (one) => {
			if (one.id === made.value.id) await base.put(released);
			return base.claim(one);
		},
	};
	const again = await (await make(ledger)).create(spec, { requestId });
	assert.equal(again.error?.code, "exists", JSON.stringify(again));
	assert.match(again.error.message, /was made for this request and has ended/);
	assert.deepEqual(await base.get(made.value.id), released, "the release stands");
	assert.equal(await base.get(`pending-${key}`), undefined, "and the key is let go");
});

test("a pending claim of the request's spec that no create here made, and no phone answers, is waited for; once stale, this create sends the key", async () => {
	const { provider, fake, ledger } = await setup();
	const spec = { ...SPEC, labels: { run: "a" } };
	const requestId = "phone-stale-claim";
	const key = createHash("sha256").update(requestId).digest("hex");
	// A create in a process that died between its claim and its POST.
	await ledger.put({ id: `pending-${key}`, name: computerNameFor(requestId), labels: { run: "a" }, image: SPEC.image, deadline: new Date(fake.clock.now() + 600_000).toISOString(), request: key });
	const start = fake.clock.now();
	const created = await provider.create(spec, { requestId });
	assert.equal(created.ok, true, JSON.stringify(created));
	// readyMs (240 s) and twice requestMs (30 s): past any create's POST and its recovery.
	assert.ok(fake.clock.now() - start >= 300_000, `it waited for the claim's create first: ${fake.clock.now() - start} ms`);
	assert.equal(fake.requests().filter((r) => r.method === "POST" && r.path === "/sessions").length, 1);
	assert.deepEqual((await ledger.list()).map((e) => [e.id, e.labels]), [[created.value.id, { run: "a" }]]);
});

test("phone creation and release keep ledger row bytes and the vendor write trace", async () => {
	const clock = fakeClock(Date.parse("2026-01-01T00:00:00Z"));
	const { consume: _consume, swap: _swap, ...base } = memoryLedger();
	const changes = [];
	const ledger = {
		...base,
		claim: (row) => (changes.push(["claim", JSON.stringify(row)]), base.claim(row)),
		put: (row) => (changes.push(["put", JSON.stringify(row)]), base.put(row)),
		remove: (id) => (changes.push(["remove", id]), base.remove(id)),
	};
	const { provider, fake } = await setup({ clock, endLag: 3 }, { ledger });
	const requestId = "phone-ledger-write-trace";
	const request = createHash("sha256").update(requestId).digest("hex");
	const name = computerNameFor(requestId);
	const labels = { run: "r1", role: "first" };
	const deadline = "2026-01-01T00:10:00.000Z";
	const id = "sess_0001";
	const pending = { id: `pending-${request}`, name, labels, image: "android", deadline, request };
	const active = { id, name, labels, image: "android", deadline };
	const released = { ...active, released: "2026-01-01T00:00:00.000Z" };

	const created = await provider.create({ ...SPEC, labels }, { requestId });
	assert.deepEqual(created, { ok: true, value: { id, name } });
	assert.deepEqual(await provider.release(created.value, "delete"), { ok: true, value: undefined });
	assert.deepEqual(changes, [
		["claim", JSON.stringify(pending)],
		["put", JSON.stringify(active)],
		["remove", pending.id],
		["put", JSON.stringify(active)],
		["put", JSON.stringify(released)],
	]);
	const writes = fake.requests().filter(({ method }) => method === "POST" || method === "DELETE");
	assert.equal(
		JSON.stringify(writes),
		JSON.stringify([
			{
				method: "POST",
				path: "/sessions",
				headers: { authorization: `Bearer ${KEY}`, accept: "application/json", "idempotency-key": request, "content-type": "application/json" },
				body: { platform: "android", kind: "emulator", timeout_seconds: 600 },
			},
			{ method: "DELETE", path: "/sessions/sess_0001", headers: { authorization: `Bearer ${KEY}`, accept: "application/json" } },
		]),
	);
});

test("a paired pending row leaves the recorded phone or its release intact after restart", async () => {
	for (const released of [false, true]) {
		const clock = fakeClock(Date.parse("2026-01-01T00:00:00Z"));
		const { fake, ledger, provider } = await setup({ clock });
		const requestId = "phone-paired-rows";
		const request = createHash("sha256").update(requestId).digest("hex");
		const name = computerNameFor(requestId);
		const id = "sess_0001";
		const labels = { run: "r1" };
		const deadline = "2026-01-01T00:10:00.000Z";
		const pending = { id: `pending-${request}`, name, labels, image: "android", deadline, request };
		const assigned = { id, name, labels, image: "android", deadline, ...(released ? { released: "2026-01-01T00:00:00.000Z" } : {}) };
		await ledger.put(pending);
		await ledger.put(assigned);
		fake.sessions.set(id, { id, state: released ? "closing" : "ready", platform: "android", kind: "emulator", request_key: request, expires_at: Date.parse(deadline) / 1000 });

		const replay = await provider.create({ ...SPEC, labels }, { requestId });
		if (released) assert.equal(replay.error?.code, "exists");
		else assert.deepEqual(replay, { ok: true, value: { id, name } });
		const listed = await provider.list(labels);
		assert.equal(listed.ok, true, JSON.stringify(listed));
		assert.deepEqual(listed.value.map((one) => one.ref.id), released ? [] : [id]);
		assert.equal(JSON.stringify(await ledger.list()), JSON.stringify([assigned]));
		assert.deepEqual(fake.requests().filter(({ method }) => method === "POST" || method === "DELETE"), []);
	}
});

test("list names a phone once while create swaps its pending key for the session's entry", async () => {
	// The list runs inside create's put of the session's entry: the ledger holds the entry and the pending key at once.
	const { consume: _consume, swap: _swap, ...base } = memoryLedger();
	let provider;
	let during;
	let listing = false;
	const ledger = {
		...base,
		put: async (entry) => {
			await base.put(entry);
			// Once, at create's first put of a session's entry: the list's own puts come back here and pass through.
			if (entry.request === undefined && !listing) {
				listing = true;
				during = await provider.list({ run: "r1" });
			}
		},
	};
	provider = (await setup({}, { ledger })).provider;
	const created = await provider.create({ ...SPEC, labels: { run: "r1" } }, req());
	assert.equal(created.ok, true, JSON.stringify(created));
	assert.equal(during.ok, true, JSON.stringify(during));
	assert.deepEqual(
		during.value.map((info) => info.ref.id),
		[created.value.id],
		"one phone, once",
	);
	assert.deepEqual((await provider.list({ run: "r1" })).value.map((info) => info.ref.id), [created.value.id]);
});

test("list loses no phone a create records while list runs, and forgets one only once its own GET says it is gone", async () => {
	// A create finishes between list's GET /sessions and its read of the ledger.
	let provider;
	let made;
	let lists = 0;
	const onList = async (snapshot) => {
		if (++lists === 1) made = await provider.create({ ...SPEC, labels: { run: "r1" } }, req());
		return snapshot;
	};
	const raced = await setup({ onList });
	provider = raced.provider;
	const listed = await provider.list({ run: "r1" });
	assert.equal(listed.ok, true, JSON.stringify(listed));
	assert.equal(made.ok, true, JSON.stringify(made));
	assert.ok(await raced.ledger.get(made.value.id), "the ledger still names the phone made during the list");
	assert.deepEqual((await provider.list({ run: "r1" })).value.map((info) => info.ref.id), [made.value.id], "and the next list shows it");

	// A listing that leaves out a live phone: list asks for it by its id, and keeps it.
	let hide;
	const lagging = await setup({ onList: (snapshot) => snapshot.filter((one) => one.id !== hide) });
	const kept = await lagging.provider.create({ ...SPEC, labels: { run: "r2" } }, req());
	hide = kept.value.id;
	const seen = await lagging.provider.list({ run: "r2" });
	assert.deepEqual(seen.value.map((info) => [info.ref.id, info.state]), [[hide, "running"]], "listed by its own GET");
	assert.ok(await lagging.ledger.get(hide), "and kept");
	assert.ok(lagging.fake.requests().some((r) => r.method === "GET" && r.path === `/sessions/${hide}`), "its own GET was asked");
	// Once its own GET is a 404, the ledger forgets it.
	lagging.fake.sessions.delete(hide);
	assert.deepEqual((await lagging.provider.list({ run: "r2" })).value, []);
	assert.equal(await lagging.ledger.get(hide), undefined);
});

test("the service's refusals are words with a code, and never the key", async () => {
	for (const [start, code, words] of [
		["busy", "limit", /every phone is busy; try again in 30 s/],
		["limit", "limit", /the account's sessions are full \(session_limit\)/],
		["credit", "denied", /insufficient credits/],
	]) {
		const { provider } = await setup({ start });
		const created = await provider.create(SPEC, req());
		assert.equal(created.ok, false, start);
		assert.equal(created.error.code, code, start);
		assert.match(created.error.message, words);
		assert.equal(created.error.sessionLimit, start === "limit" ? 1 : undefined);
		noKey(created);
	}
	const fake = fakePhoneHarness();
	const wrongKey = await create({ apiKey: "not-a-secret", fetch: fake.fetch, adb: fake.adb, now: fake.clock.now, sleep: fake.clock.sleep });
	const denied = await wrongKey.create(SPEC, req());
	assert.equal(denied.error.code, "denied");
	assert.match(denied.error.message, /^POST \/sessions: the phone harness refused the API key \(401\): invalid API key$/);
	assert.ok(!denied.error.message.includes("not-a-secret"));
});

test("a phone that fails or is not ready within readyMs is ended, in words", async () => {
	const failed = await setup({ start: "error" });
	const broke = await failed.provider.create(SPEC, req());
	assert.deepEqual([broke.error.code, broke.error.vendor], ["vendor", "phone-harness"]);
	assert.match(broke.error.message, /^the phone sess_0001 did not start: the emulator did not boot; it was ended$/);
	assert.equal(failed.fake.sessions.size, 0);
	assert.deepEqual(await failed.ledger.list(), []);

	const slow = await setup({ readyAfter: 1000 }, { readyMs: 10_000 });
	const late = await slow.provider.create(SPEC, req());
	assert.equal(late.error.code, "timeout");
	assert.match(late.error.message, /^the phone sess_0001 was not ready within 10 s; it was ended$/);
	assert.equal(slow.fake.sessions.size, 0);
});

/** A timer the test fires: each request's bound, as the provider asked for it, with no wall clock. */
function testTimers() {
	const made = [];
	const timeout = (ms) => {
		const controller = new AbortController();
		made.push({ ms, fire: () => controller.abort(new DOMException("The operation timed out.", "TimeoutError")) });
		return controller.signal;
	};
	return { timeout, made };
}

// The hang guard only bounds a failure: on a pass nothing waits on a timer.
test("each API request has its own bound: a stalled readiness read is cut off by what readyMs has left, and the phone is ended", { timeout: 10_000 }, async () => {
	const { timeout, made } = testTimers();
	let stalledNow;
	const stalled = new Promise((resolve) => (stalledNow = resolve));
	let reads = 0;
	const stall = ({ method, path }) => method === "GET" && path === "/sessions/sess_0001" && ++reads === 3 && (stalledNow(), true);
	const { provider, fake } = await setup({ readyAfter: 10, stall }, { readyMs: 10_000, pollMs: 2000, requestMs: 30_000, timeout });
	const pending = provider.create(SPEC, req());
	await stalled;
	// Two reads and two polls of 2 s: the third read may take the 6 s readyMs has left, not the 30 s of any request.
	assert.deepEqual(made.map((one) => one.ms), [30_000, 10_000, 8_000, 6_000]);
	made.at(-1).fire();
	const late = await pending;
	assert.equal(late.ok, false, JSON.stringify(late));
	assert.equal(late.error.code, "timeout");
	assert.match(late.error.message, /^the phone sess_0001 was not ready within 10 s: GET \/sessions\/sess_0001 did not answer within 6 s; it was ended$/);
	assert.equal(fake.sessions.size, 0, "the phone was ended");
	assert.equal(made.at(-1).ms, 30_000, "the DELETE has a bound of its own");
});

// The hang guard only bounds a failure: on a pass nothing waits on a timer.
test("a readiness read cut off by its own bound, with readyMs time left, is asked again: the phone comes back ready, never ended", { timeout: 10_000 }, async () => {
	const { timeout, made } = testTimers();
	let stalledNow;
	const stalled = new Promise((resolve) => (stalledNow = resolve));
	let reads = 0;
	const stall = ({ method, path }) => method === "GET" && path === "/sessions/sess_0001" && ++reads === 2 && (stalledNow(), true);
	// readyAfter 2: the first read answers provisioning, the second stalls (the fake counts no stalled read), the third
	// answers ready.
	const { provider, fake, ledger } = await setup({ readyAfter: 2, stall }, { readyMs: 240_000, pollMs: 2000, requestMs: 30_000, timeout });
	const pending = provider.create(SPEC, req());
	await stalled;
	assert.equal(made.at(-1).ms, 30_000, "the stalled read's bound is requestMs: readyMs has 238 s left");
	made.at(-1).fire();
	const created = await pending;
	assert.equal(created.ok, true, JSON.stringify(created));
	assert.equal(fake.sessions.get(created.value.id)?.state, "ready");
	assert.equal(fake.requests().some((r) => r.method === "DELETE"), false, "never ended");
	assert.ok(await ledger.get(created.value.id), "and recorded");
	assert.equal(fake.requests().filter((r) => r.method === "GET" && r.path === "/sessions/sess_0001").length, 3, "asked again after the cut-off read");
});

test("a POST that stalls is cut off by its bound and recovered by its Idempotency-Key, never posted again", { timeout: 10_000 }, async () => {
	const { timeout, made } = testTimers();
	let stalledNow;
	const stalled = new Promise((resolve) => (stalledNow = resolve));
	const stall = ({ method, path }) => method === "POST" && path === "/sessions" && (stalledNow(), true);
	const { provider, fake } = await setup({ stall }, { requestMs: 30_000, timeout });
	const pending = provider.create(SPEC, req());
	await stalled;
	// The stalled POST never reached the fake's sessions: recovery finds nothing, and says so in words.
	made.at(-1).fire();
	const created = await pending;
	assert.equal(created.ok, false, JSON.stringify(created));
	assert.match(created.error.message, /^POST \/sessions did not answer within 30 s; and the service has no session for the request/);
	const key = fake.requests()[0].headers["idempotency-key"];
	assert.deepEqual(fake.requests().map((r) => `${r.method} ${r.path}`), ["POST /sessions", `GET /sessions/requests/${key}`]);
	assert.ok(made.every((one) => one.ms === 30_000), "the POST and the recovery each have a bound");
});

test("a create answered 5xx, or 2xx with no session, is uncertain: recovered by its Idempotency-Key and recorded, never posted again", async () => {
	for (const postAnswer of ["503", "empty"]) {
		const { provider, fake, ledger } = await setup({ postAnswer });
		const created = await provider.create({ ...SPEC, labels: { run: "r1" } }, req());
		assert.equal(created.ok, true, `${postAnswer}: ${JSON.stringify(created)}`);
		const posts = fake.requests().filter((r) => r.method === "POST" && r.path === "/sessions");
		assert.equal(posts.length, 1, `${postAnswer}: one POST`);
		assert.ok(fake.requests().some((r) => r.path === `/sessions/requests/${posts[0].headers["idempotency-key"]}`), `${postAnswer}: recovered by its key`);
		assert.deepEqual((await ledger.list()).map((entry) => [entry.id, entry.request]), [[created.value.id, undefined]], `${postAnswer}: the ledger names the phone, and no pending key`);
		assert.deepEqual([...fake.sessions.keys()], [created.value.id]);
	}
	// A 503 after which the service has no session for the key: a failure in words, and the ledger keeps the key, so
	// list() finds the phone if the service makes it yet.
	const unmade = await setup({ postAnswer: "503-unmade" });
	const failed = await unmade.provider.create(SPEC, req());
	assert.equal(failed.ok, false);
	assert.deepEqual([failed.error.code, failed.error.vendor], ["vendor", "phone-harness"]);
	assert.match(failed.error.message, /^POST \/sessions: the gateway timed out \(503\); and the service has no session for the request: .*; the ledger keeps the request's key/);
	const key = unmade.fake.requests()[0].headers["idempotency-key"];
	assert.deepEqual((await unmade.ledger.list()).map((entry) => entry.request), [key]);
	// phones_busy is the service's word that nothing was made: a refusal, with no recovery.
	const busy = await setup({ start: "busy" });
	assert.equal((await busy.provider.create(SPEC, req())).error.code, "limit");
	assert.equal(busy.fake.requests().some((r) => r.path.startsWith("/sessions/requests/")), false);
	assert.deepEqual(await busy.ledger.list(), []);
});

test("a create whose answer was lost is recovered by its Idempotency-Key, never by a second POST", async () => {
	const { provider, fake } = await setup({ loseAnswer: true });
	const created = await provider.create(SPEC, req());
	assert.equal(created.ok, true, JSON.stringify(created));
	const posts = fake.requests().filter((r) => r.method === "POST" && r.path === "/sessions");
	assert.equal(posts.length, 1);
	const key = posts[0].headers["idempotency-key"];
	assert.ok(fake.requests().some((r) => r.path === `/sessions/requests/${key}`));
	assert.equal(fake.sessions.size, 1);
});

test("a create whose answer and whose recovery were both lost leaves no orphan: list finds the phone by its Idempotency-Key, and release ends it", async () => {
	const { provider, fake, ledger } = await setup({ loseAnswer: true, loseRecovery: true });
	// Another session on the account, under another request key: never adopted.
	fake.sessions.set("sess_other", { id: "sess_other", state: "ready", platform: "android", kind: "emulator", expires_at: fake.clock.now() / 1000 + 600, request_key: "b".repeat(32) });
	const created = await provider.create({ ...SPEC, labels: { run: "r1" } }, req());
	assert.equal(created.ok, false, "the create could not be told about");
	const [made] = [...fake.sessions.values()].filter((s) => s.id !== "sess_other");
	assert.ok(made, "the phone harness made the phone all the same");
	const posted = fake.requests().find((r) => r.method === "POST" && r.path === "/sessions");
	assert.equal(made.request_key, posted.headers["idempotency-key"]);

	// The sweep's view: list finds it under the run's labels, by the key the ledger kept before the POST.
	const listed = await provider.list({ run: "r1" });
	assert.equal(listed.ok, true, JSON.stringify(listed));
	assert.deepEqual(listed.value.map((info) => info.ref.id), [made.id]);
	assert.deepEqual((await ledger.list()).map((entry) => entry.id), [made.id], "the ledger now names the phone by its id");
	assert.deepEqual(await provider.release(listed.value[0].ref, "delete"), { ok: true, value: undefined });
	assert.deepEqual([...fake.sessions.keys()], ["sess_other"], "the orphan is ended; the other session is untouched");
	assert.deepEqual(await ledger.list(), []);
});

test("a create cancelled after the service admitted its POST recovers the phone by its Idempotency-Key and ends it: none is left running", async () => {
	const controller = new AbortController();
	const { provider, fake, ledger } = await setup({ cancelPost: () => controller.abort() });
	const created = await provider.create({ ...SPEC, labels: { run: "r1" } }, { ...req(), signal: controller.signal });
	assert.equal(created.ok, false, JSON.stringify(created));
	assert.equal(created.error.code, "aborted");
	assert.match(created.error.message, /sess_0001/, "the words name the phone that was made");
	assert.match(created.error.message, /it was ended$/);
	const key = fake.requests().find((r) => r.method === "POST").headers["idempotency-key"];
	assert.deepEqual(
		fake.requests().map((r) => `${r.method} ${r.path}`),
		["POST /sessions", `GET /sessions/requests/${key}`, "DELETE /sessions/sess_0001", "GET /sessions/sess_0001"],
		"recovered by its key, never posted again, ended, and its end confirmed by its own GET",
	);
	assert.equal(fake.sessions.size, 0, "no phone is left running");
	assert.deepEqual(await ledger.list(), [], "and the ledger names none");
});

test("connect unlocks the phone, pushes phoned to it, starts it over exec: and answers with phoned's hello; no result or error holds the unlock code", async () => {
	const { provider, fake } = await setup();
	const { value: ref } = await provider.create(SPEC, req());
	const connected = await provider.connect(ref);
	assert.equal(connected.ok, true, JSON.stringify(connected));
	// The phone harness's own link: a DNS name, a port, and a ph_ code (OpenAPI SessionAdb), as a live run gave it.
	// The endpoint goes to the adb server over its socket; the unlock is the shell service `shell:unlock <code>` on a
	// socket the server bound to the phone (the fake's record keeps the code out); every spawned adb names the phone by
	// its transport id.
	const endpoint = `${ADB_HOST}:${22220 + 1}`;
	// connect asks first (shell:echo ph-ok), unlocks only a transport that answers locked, then probes, and reads which
	// phone it is; then phoned: the phone lacks its jar, so it is pushed beside its name, checked, moved there, and started; its pid and start time,
	// which sh wrote to a file of this start's own before app_process took its place, are read back after hello, for the
	// next start's wait.
	const calls = fake.serverCalls();
	assert.deepEqual(calls.slice(0, 8), [
		`host:connect:${endpoint}`,
		"host:devices-l",
		"host:transport-id:1 shell:echo ph-ok",
		"host:transport-id:1 shell:unlock [code]",
		`host:transport-id:1 shell:echo "mark $(cat /proc/sys/kernel/random/boot_id 2>/dev/null):$(cut -d ' ' -f 22 /proc/1/stat)"`,
		`host:transport-id:1 shell:sha256sum ${REMOTE} 2>/dev/null`,
		`host:transport-id:1 shell:sha256sum ${REMOTE}.part`,
		`host:transport-id:1 shell:mv ${REMOTE}.part ${REMOTE} && echo moved`,
	]);
	const base = REMOTE.replace(/\.jar$/, "");
	const started = new RegExp(`^host:transport-id:1 exec:s=\\$\\(cat /proc/\\$\\$/stat\\); s=\\$\\{s##\\*"\\) "\\}; set -- \\$s; echo \\$\\$ \\$\\{20\\} >(${base}-[0-9a-f]{8}\\.pid); CLASSPATH=${REMOTE} exec app_process / ai\\.agentrun\\.phoned\\.android\\.Main 2>${base}\\.log$`).exec(calls[8]);
	assert.ok(started, calls[8]);
	assert.match(calls[8].slice("host:transport-id:1 ".length), PHONED_SERVICE);
	assert.equal(calls[9], `host:transport-id:1 shell:head -c 64 ${started[1]} && rm -f ${started[1]}`);
	assert.equal(fake.phone.text.size, 0, "and the pid file is gone from the phone");
	assert.deepEqual(fake.adbCalls(), [
		["-t", "1", "shell", "echo ph-ok"],
		["-t", "1", "push", PHONED_JAR, `${REMOTE}.part`],
	]);
	assert.deepEqual(fake.shells().slice(0, 3), ["echo ph-ok", `unlock ${ADB_CODE}`, "echo ph-ok"]);
	// phoned's own hello, as it said it; the provider checked its version and protocol.
	assert.deepEqual(connected.value.hello, { protocol: PROTOCOL_VERSION, version: provider.version, os: "android", osVersion: "15", kind: "android", arch: "amd64", groups: [...PHONE_GROUPS] });
	assert.equal(fake.phone.calls[0].method, "hello");
	assert.match(fake.phone.calls[0].params.client, /^@parcha\/agentrun-computer /);
	assert.deepEqual((await connected.value.client.call("hello", { client: "test" })).value, connected.value.hello);
	assert.deepEqual(await connected.value.client.call("ping", {}), { ok: true, value: {} });
	await connected.value.close();
	assert.equal((await connected.value.client.call("ping", {})).error.code, "gone");
	assert.deepEqual(fake.running(), [], "closing the last connection ends phoned");
	assert.equal(fake.phone.connected.size, 0, "and lets the transport go");

	const locked = await setup({ code: "ph_aaaaaaaaaaaaaaaaaaaaaaaaaa" });
	const lockedRef = (await locked.provider.create(SPEC, req())).value;
	const refused = await locked.provider.connect(lockedRef);
	assert.equal(refused.ok, false);
	assert.match(refused.error.message, /refused its unlock code: wrong code$/);
	assert.ok(!JSON.stringify(refused).includes(ADB_CODE), "the unlock code is never in an error");
	assert.ok(!JSON.stringify(refused).includes("ph_"), "nor any part of it");
	assert.deepEqual(locked.fake.phone.phoned, [], "no phoned starts on a phone that stayed locked");

	// A reply that echoes the code twice: both are redacted.
	const echo = await setup({ code: "ph_aaaaaaaaaaaaaaaaaaaaaaaaaa", unlockEcho: true });
	const echoed = await echo.provider.connect((await echo.provider.create(SPEC, req())).value);
	assert.equal(echoed.ok, false);
	assert.match(echoed.error.message, /refused its unlock code: wrong code \[code\]: \[code\] is not this phone's$/);
	assert.ok(!JSON.stringify(echoed).includes(ADB_CODE), "neither echo of the code is in the error");
});

test("a phone that holds phoned's jar already is not pushed it again: the jar's name on the phone is its sha256", async () => {
	const { provider, fake } = await setup();
	const { value: ref } = await provider.create(SPEC, req());
	await (await provider.connect(ref)).value.close();
	const again = await provider.connect(ref);
	assert.equal(again.ok, true, JSON.stringify(again));
	assert.equal(fake.adbCalls().filter((argv) => argv[2] === "push").length, 1, "one push, by the first connect");
	assert.deepEqual([...fake.phone.files.keys()], [REMOTE], "and only the whole jar is left under its name");
	assert.equal(fake.phone.phoned.length, 2, "each connect after the last close starts phoned afresh");
	await again.value.close();
});

test("a push that fails or lands changed is refused in words, no phoned starts, and the transport is let go", async () => {
	for (const [fault, words] of [
		["pushFails", /^adb push of phoned to the phone failed: adb: error: failed to copy/],
		["pushCorrupts", /^phoned reached the phone changed: its sha256 there is not the file's/],
	]) {
		const { provider, fake } = await setup({ [fault]: true });
		const refused = await provider.connect((await provider.create(SPEC, req())).value);
		assert.equal(refused.ok, false, fault);
		assert.deepEqual([refused.error.code, refused.error.vendor], ["vendor", "phone-harness"], fault);
		assert.match(refused.error.message, words, fault);
		assert.deepEqual(fake.phone.phoned, [], `${fault}: phoned never starts from a jar that is not whole`);
		assert.equal(fake.phone.files.has(REMOTE), false, `${fault}: nothing is left under the jar's own name`);
		assert.equal(fake.phone.connected.size, 0, fault);
	}
});

test("the apks option's APKs install once per phone before phoned starts, pushed under their sha256; a refused one fails connect in words", async () => {
	const apk = join(dir, "fixture.apk");
	writeFileSync(apk, "an APK's bytes, which the fake phone never opens");
	const sha = createHash("sha256").update(readFileSync(apk)).digest("hex");
	const remote = `/data/local/tmp/apk-${sha.slice(0, 16)}.apk`;
	const { provider, fake } = await setup({}, { apks: [{ path: apk, sha256: sha }] });
	const { value: ref } = await provider.create(SPEC, req());
	const first = await provider.connect(ref);
	assert.equal(first.ok, true, JSON.stringify(first));
	assert.deepEqual(fake.phone.installed, [sha], "the APK, whole, installed");
	const shells = fake.shells();
	assert.ok(shells.indexOf(`pm install -r ${remote} 2>&1`) < shells.indexOf(`sha256sum ${REMOTE} 2>/dev/null`), `installed before phoned's jar is placed: ${shells.join(" | ")}`);
	assert.equal(fake.phone.phoned.length, 1);
	await first.value.close();
	const again = await provider.connect(ref);
	assert.equal(again.ok, true, JSON.stringify(again));
	assert.equal(fake.adbCalls().filter((argv) => argv[2] === "push" && argv[3] === apk).length, 1, "the phone held the APK under its name: one push");
	assert.deepEqual(fake.phone.installed, [sha], "the phone's marker says it installed those bytes: a phoned started afresh installs nothing again");
	assert.ok(fake.phone.files.has(`${remote}.installed`), "the marker beside the APK on the phone");
	assert.equal(fake.phone.phoned.length, 2);
	await again.value.close();

	const refusing = await setup({ installFails: true }, { apks: [{ path: apk, sha256: sha }] });
	const refused = await refusing.provider.connect((await refusing.provider.create(SPEC, req())).value);
	assert.equal(refused.ok, false);
	assert.deepEqual([refused.error.code, refused.error.vendor], ["vendor", "phone-harness"]);
	assert.match(refused.error.message, /^the APK fixture\.apk did not install on the phone: Failure \[INSTALL_FAILED_UPDATE_INCOMPATIBLE: /);
	assert.deepEqual(refusing.fake.phone.phoned, [], "no phoned starts on a phone that refused an APK");
	assert.equal(refusing.fake.phone.connected.size, 0, "and the transport is let go");

	const corrupt = await setup({ pushCorrupts: true }, { apks: [{ path: apk, sha256: sha }] });
	const changed = await corrupt.provider.connect((await corrupt.provider.create(SPEC, req())).value);
	assert.match(changed.error.message, /^the APK fixture\.apk reached the phone changed: /);
	assert.deepEqual(corrupt.fake.phone.installed, [], "an APK that landed changed is never installed");
});

test("an APK that is not there, or whose bytes are not its pinned sha256, is refused in words before a phone is rented; PHONE_HARNESS_APKS names them as the option does", async () => {
	const apk = join(dir, "wikipedia.apk");
	writeFileSync(apk, "the Wikipedia app's bytes, which the fake phone never opens");
	const sha = createHash("sha256").update(readFileSync(apk)).digest("hex");
	const other = "0".repeat(64);

	const gone = join(dir, "no-such.apk");
	const missing = await setup({}, { apks: [{ path: gone, sha256: sha }] });
	const notThere = await missing.provider.create(SPEC, req());
	assert.equal(notThere.ok, false);
	assert.equal(notThere.error.code, "not_found");
	assert.equal(notThere.error.message, `the APK no-such.apk is not at ${gone} (ENOENT): no phone was rented`);
	assert.deepEqual(missing.fake.requests(), [], "nothing was asked of the phone harness");

	const pinned = await setup({}, { apks: [{ path: apk, sha256: other }] });
	const mismatch = await pinned.provider.create(SPEC, req());
	assert.equal(mismatch.ok, false);
	assert.equal(mismatch.error.code, "refused");
	assert.equal(mismatch.error.message, `the APK wikipedia.apk at ${apk} is not the one pinned: its sha256 is ${sha}, not ${other}: no phone was rented`);
	assert.deepEqual(pinned.fake.requests(), [], "nothing was asked of the phone harness");

	// A refused APK is read again on the next create: the right bytes put in its place since are taken, with no restart.
	const fixable = join(dir, "fixable.apk");
	writeFileSync(fixable, "not yet the pinned bytes");
	const reused = await setup({}, { apks: [{ path: fixable, sha256: sha }] });
	assert.equal((await reused.provider.create(SPEC, req())).error.code, "refused");
	writeFileSync(fixable, readFileSync(apk));
	const fixed = await reused.provider.create(SPEC, req());
	assert.equal(fixed.ok, true, JSON.stringify(fixed));

	// The server's setting (the descriptor's hostEnv): a comma list of <absolute path>@sha256:<hex>, the option's APKs.
	const named = await setup({}, { env: { PHONE_HARNESS_APKS: ` ${apk}@sha256:${sha} ,` } });
	const made = await named.provider.create(SPEC, req());
	assert.equal(made.ok, true, JSON.stringify(made));
	const connected = await named.provider.connect(made.value);
	assert.equal(connected.ok, true, JSON.stringify(connected));
	assert.deepEqual(named.fake.phone.installed, [sha], "the APK the setting names, installed");
	await connected.value.close();
	const wrong = await setup({}, { env: { PHONE_HARNESS_APKS: `${apk}@sha256:${other}` } });
	assert.equal((await wrong.provider.create(SPEC, req())).error.code, "refused");
	assert.deepEqual(wrong.fake.requests(), []);

	// A phone another provider made (a runner's restart) is held to the pin at connect, as its create was.
	writeFileSync(apk, "other bytes, put there since the phone was made");
	const later = await create({ apiKey: KEY, fetch: named.fake.fetch, adb: named.fake.adb, ledger: named.ledger, now: named.fake.clock.now, sleep: named.fake.clock.sleep, phoned: PHONED_JAR, apks: [{ path: apk, sha256: sha }] });
	const refused = await later.connect(made.value);
	assert.equal(refused.ok, false);
	assert.equal(refused.error.code, "refused");
	assert.match(refused.error.message, /^the APK wikipedia\.apk at .* is not the one pinned: its sha256 is [0-9a-f]{64}, not [0-9a-f]{64}$/);

	for (const [given, words] of [
		[{ apks: [apk] }, /^Error: options\.apks .* is not a list of \{ path, sha256 \}: an APK file's absolute path and its sha256, 64 lowercase hex digits$/],
		[{ apks: [{ path: "wikipedia.apk", sha256: sha }] }, /options\.apks .* is not a list of \{ path, sha256 \}/],
		[{ env: { PHONE_HARNESS_APKS: apk } }, /^Error: PHONE_HARNESS_APKS is a comma list of <absolute path>@sha256:<64 hex digits>, the APKs every phone installs: .*wikipedia\.apk" is not one$/],
		[{ env: { PHONE_HARNESS_APKS: `wikipedia.apk@sha256:${sha}` } }, /^Error: PHONE_HARNESS_APKS is a comma list/],
		[{ env: { PHONE_HARNESS_APKS: `${apk}@sha256:${sha.toUpperCase()}` } }, /^Error: PHONE_HARNESS_APKS is a comma list/],
	]) await assert.rejects(create({ apiKey: KEY, ...given }), words, JSON.stringify(given));
});

test("the phone's live view asks phoned for JPEG frames at most 720 wide, the frames the viewer and the run's video take; a caller's maxWidth wins", async () => {
	const { provider, fake } = await setup();
	const { value: ref } = await provider.create(SPEC, req());
	const watchOf = async (options) => {
		const frames = [];
		const watched = await provider.watch(ref, { frame: (frame) => frames.push(frame), ended: (error) => assert.fail(`ended: ${error.message}`) }, options);
		assert.equal(watched.ok, true, JSON.stringify(watched));
		for (let i = 0; i < 50 && frames.length === 0; i++) await new Promise((resolve) => setImmediate(resolve));
		await watched.value.close();
		return frames[0];
	};
	const frame = await watchOf();
	assert.deepEqual([frame.format, frame.frameWidth, frame.frameHeight, frame.width, frame.height], ["jpeg", 720, 1600, 1080, 2400], "720 wide, the screen's own pixels unchanged for input");
	assert.equal(fake.phone.calls.filter((call) => call.method === "screen.watch")[0].params.maxWidth, 720);
	const asked = await watchOf({ maxWidth: 1280, quality: 80 });
	assert.equal(asked.frameWidth, 1080, "a caller that asks a width gets it");
	assert.deepEqual(fake.phone.calls.filter((call) => call.method === "screen.watch").at(-1).params, { after: 0, maxWidth: 1280, quality: 80 });
});

test("without phoned's jar, connect is not_found in words naming the build; a phoned that never says hello is refused naming its log on the phone", async () => {
	const missing = join(dir, "no-such-phoned.jar");
	const { provider, fake } = await setup({}, { phoned: missing });
	const refused = await provider.connect((await provider.create(SPEC, req())).value);
	assert.equal(refused.error.code, "not_found");
	assert.equal(refused.error.message, `phoned, the phone's driver, is not at ${missing} (ENOENT): build it with npm run build:phoned, or give the provider's phoned option`);
	assert.equal(fake.phone.connected.size, 0);

	// app_process that starts nothing: the stream closes with no hello.
	const silent = await setup({
		startPhoned: () => {
			const [provider, phone] = duplexPair();
			phone.end("Error: Could not find class 'ai.agentrun.phoned.android.Main'\n");
			phone.resume();
			return provider;
		},
	});
	const quiet = await silent.provider.connect((await silent.provider.create(SPEC, req())).value);
	assert.equal(quiet.ok, false);
	assert.deepEqual([quiet.error.code, quiet.error.vendor, quiet.error.unaskedSent?.lines], ["vendor", "phone-harness", 1], "its words are kept, and the line it brought counts");
	assert.match(quiet.error.message, new RegExp(`^phoned did not say hello on the phone \\(gone: .+\\); its log on the phone is ${REMOTE.replace(/\.jar$/, ".log").replaceAll(".", "\\.")}$`));
	assert.equal(silent.fake.phone.connected.size, 0);
});

test("two connections to one phone share its transport and its one phoned: closing one cancels only its own calls, and the last close ends phoned, then disconnects", async () => {
	// Live run 4: a second connect reused the adb server's transport, already unlocked; its `unlock` reached the phone's
	// own sh ("not found"), and the disconnect after that failure dropped the transport the first connection used.
	// phoned shares the transport's life: UiAutomation is one per phone, so one phoned answers every connection.
	const endpoint = `${ADB_HOST}:${22220 + 1}`;
	let runningAtDisconnect;
	const onServer = (service, stage) => {
		if (service === `host:disconnect:${endpoint}` && stage === "before") runningAtDisconnect = fake.running().length;
	};
	const { provider, fake } = await setup({ onServer });
	const { value: ref } = await provider.create(SPEC, req());
	const first = await provider.connect(ref);
	assert.equal(first.ok, true, JSON.stringify(first));
	const second = await provider.connect(ref);
	assert.equal(second.ok, true, JSON.stringify(second));
	assert.deepEqual(
		fake.shells().filter((command) => /^unlock /.test(command)),
		[`unlock ${ADB_CODE}`],
		"the transport is unlocked once: the second connection finds it unlocked",
	);
	assert.equal(fake.phone.phoned.length, 1, "one phoned for both");
	assert.deepEqual(second.value.hello, first.value.hello);

	// A call of the first connection that phoned holds; closing the first cancels it, and only it.
	const held = first.value.client.call("exec.run", { argv: ["sleep", "30"], timeoutMs: 60_000 });
	const theirs = second.value.client.call("exec.run", { argv: ["sleep", "30"], timeoutMs: 60_000 });
	await new Promise((resolve) => setImmediate(resolve));
	const disconnects = () => fake.serverCalls().filter((call) => call === `host:disconnect:${endpoint}`).length;
	await first.value.close();
	const cancelled = await held;
	assert.equal(cancelled.error.code, "aborted", JSON.stringify(cancelled));
	await new Promise((resolve) => setImmediate(resolve));
	const cancels = fake.phone.calls.filter((call) => call.method === "$/cancelRequest");
	assert.equal(cancels.length, 1, "phoned is told to cancel the first connection's call alone");
	assert.equal(disconnects(), 0, "the second connection still holds the transport");
	assert.equal(fake.running().length, 1, "and phoned");
	const still = await second.value.client.call("apps.list", {});
	assert.equal(still.ok, true, JSON.stringify(still));
	await second.value.close();
	assert.equal((await theirs).error.code, "aborted", "the last close cancels its own call too");
	assert.equal(disconnects(), 1, "the last holder lets it go, once");
	assert.equal(runningAtDisconnect, 0, "phoned ended before the transport was dropped");
	assert.equal(fake.phone.connected.size, 0);
	// A connection made after that connects and unlocks afresh (the vendor's lock is per connection) and starts phoned.
	const third = await provider.connect(ref);
	assert.equal(third.ok, true, JSON.stringify(third));
	assert.equal(fake.shells().filter((command) => /^unlock /.test(command)).length, 2);
	assert.equal(fake.phone.phoned.length, 2);
	await third.value.close();
});

test("a phoned that ends on its own fails its connections' calls with gone, and the next connect starts another", async () => {
	const { provider, fake } = await setup();
	const { value: ref } = await provider.create(SPEC, req());
	const first = (await provider.connect(ref)).value;
	// The phone kills phoned: its stream closes.
	fake.phone.phoned[0].stream.destroy();
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal((await first.client.call("ping", {})).error.code, "gone");
	const second = await provider.connect(ref);
	assert.equal(second.ok, true, JSON.stringify(second));
	assert.equal(fake.phone.phoned.length, 2, "a fresh phoned for the next connection");
	assert.deepEqual(await second.value.client.call("ping", {}), { ok: true, value: {} });
	await first.close();
	assert.equal(fake.phone.connected.size, 1, "the second connection still holds the transport");
	await second.value.close();
	assert.equal(fake.phone.connected.size, 0);
	assert.deepEqual(fake.running(), []);
});

test("a connection to the phone that dies under the adb server is made anew by the next connect, while the dead one is still held: one new transport, unlocked again, the same phone", async () => {
	const { provider, fake } = await setup();
	const { value: ref } = await provider.create(SPEC, req());
	const first = (await provider.connect(ref)).value;
	const [endpoint] = fake.phone.connected;
	fake.dropConnection(endpoint);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal((await first.client.call("ping", {})).error.code, "gone");
	const second = await provider.connect(ref);
	assert.equal(second.ok, true, JSON.stringify(second));
	assert.deepEqual(await second.value.client.call("ping", {}), { ok: true, value: {} });
	await first.close();
	assert.deepEqual(await second.value.client.call("ping", {}), { ok: true, value: {} }, "the dead one's close leaves the new transport up");
	assert.equal(fake.serverCalls().filter((call) => call.startsWith("host:disconnect:")).length, 1, "the dead transport was dropped once");
	await second.value.close();
	assert.equal(fake.phone.connected.size, 0);
	assert.deepEqual(fake.running(), []);
});

/** A phone connected to once, whose line then died and whose endpoint takes no connection any more. */
async function refusing(options) {
	const { provider, fake } = await setup(options);
	const { value: ref } = await provider.create(SPEC, req());
	const first = (await provider.connect(ref)).value;
	const [endpoint] = fake.phone.connected;
	fake.dropConnection(endpoint);
	fake.phone.refusing = true;
	await new Promise((resolve) => setImmediate(resolve));
	// A ready session carries its adb access (OpenAPI Session), as the POST gives it.
	fake.sessions.get(ref.id).adb = { host: ADB_HOST, port: Number(endpoint.split(":")[1]), code: ADB_CODE };
	const from = fake.requests().length;
	const adbAsked = () => fake.requests().slice(from).filter((one) => one.path.endsWith("/adb")).map((one) => one.method);
	return { provider, fake, ref, first, adbAsked, session: fake.sessions.get(ref.id) };
}

test("a phone whose endpoint refuses gets a new way in: its adb is turned off and on once, the next connect takes the new code, and it is the same phone and session", async () => {
	const { provider, fake, ref, first, adbAsked } = await refusing();
	const refused = await provider.connect(ref);
	assert.deepEqual([refused.error.code, refused.error.refusal, refused.error.standing], ["vendor", "connection", undefined]);
	assert.deepEqual(adbAsked(), [], "a refused connect turns nothing off");
	assert.deepEqual(await provider.renewLine(ref), { ok: true, value: undefined });
	assert.deepEqual(adbAsked(), ["DELETE", "POST"]);
	const again = await provider.connect(ref);
	assert.equal(again.ok, true, JSON.stringify(again));
	assert.deepEqual(await again.value.client.call("ping", {}), { ok: true, value: {} });
	assert.deepEqual([fake.sessions.size, fake.requests().filter((one) => one.method === "POST" && one.path === "/sessions").length], [1, 1], "no second phone");
	await first.close();
	await again.value.close();
});

test("after a new way in, a phone that reads as another or started again is lost and gets nothing sent; one that does not say is asked again", async () => {
	const { provider, fake, ref } = await refusing();
	assert.equal((await provider.renewLine(ref)).ok, true);
	const mark = fake.phone.mark;
	const started = fake.phone.phoned.length;
	fake.phone.mark = "mark 7c0e4a52-91d3-4f6b-8a17-2f5be0c4d961:9911";
	const other = await provider.connect(ref);
	assert.deepEqual([other.error.code, other.error.standing], ["vendor", "failed"]);
	fake.phone.mark = "mark :";
	const silent = await provider.connect(ref);
	assert.deepEqual([silent.error.code, silent.error.standing], ["vendor", undefined]);
	assert.equal(fake.phone.phoned.length, started, "phoned started on neither");
	fake.phone.mark = mark;
	assert.equal((await provider.connect(ref)).ok, true);
});

test("a phone that could not read its boot id at the first connect gets no new way in, also when a later connect reads one: its first program's ticks alone tell no phone from another", async () => {
	const { provider, fake } = await setup();
	const real = fake.phone.mark;
	fake.phone.mark = "mark :1207";
	const { value: ref } = await provider.create(SPEC, req());
	const first = await provider.connect(ref);
	assert.equal(first.ok, true, "it is used as any phone is");
	const off = () => fake.requests().filter((one) => one.method === "DELETE").length;
	assert.deepEqual([(await provider.renewLine(ref)).error?.code, off()], ["refused", 0], "nothing is turned off");
	fake.phone.mark = real;
	fake.dropConnection([...fake.phone.connected][0]);
	assert.equal((await provider.connect(ref)).ok, true, "its line comes back at the address it had");
	assert.deepEqual([(await provider.renewLine(ref)).error?.code, off()], ["refused", 0]);
});

test("after a new way in, a phone that reads the same ticks and no boot id is not taken for the same one: nothing is sent to it, and it is asked again", async () => {
	const { provider, fake, ref } = await refusing();
	assert.equal((await provider.renewLine(ref)).ok, true);
	const mark = fake.phone.mark;
	const started = fake.phone.phoned.length;
	fake.phone.mark = `mark :${mark.split(":")[1]}`;
	const unread = await provider.connect(ref);
	assert.deepEqual([unread.ok, unread.error?.code, unread.error?.standing], [false, "vendor", undefined]);
	assert.equal(fake.phone.phoned.length, started, "phoned is not started there");
	fake.phone.mark = mark;
	assert.equal((await provider.connect(ref)).ok, true);
});

test("a phone that is let go, or never said which one it is, gets no new way in; a release between off and on wins", async () => {
	const unread = await setup();
	unread.fake.phone.mark = "mark :";
	const { value: one } = await unread.provider.create(SPEC, req());
	assert.equal((await unread.provider.connect(one)).ok, true);
	assert.equal((await unread.provider.renewLine(one)).error.code, "refused");
	assert.deepEqual(unread.fake.requests().filter((asked) => asked.method === "DELETE"), [], "nothing is turned off");
	const { provider, ref, adbAsked, session } = await refusing();
	let revoked;
	session.revoking = new Promise((resolve) => (revoked = resolve));
	const renewing = provider.renewLine(ref);
	while (adbAsked().length === 0) await new Promise((resolve) => setImmediate(resolve));
	const released = provider.release(ref, "delete");
	revoked();
	assert.equal((await renewing).error.code, "aborted");
	assert.equal((await released).ok, true);
	assert.deepEqual(adbAsked(), ["DELETE"], "nothing is turned on after it");
	assert.equal((await provider.renewLine(ref)).ok, false);
	assert.deepEqual(adbAsked(), ["DELETE"]);
	const cut = await refusing();
	assert.equal((await cut.provider.renewLine(cut.ref, { signal: AbortSignal.abort() })).ok, false);
	assert.deepEqual(cut.adbAsked(), []);
});

test("nothing is kept of the way to a phone once it is let go, though the service ends it later, or once it is found gone; a new way in that comes after that is not kept", async () => {
	// What renewLine answers says whether anything is kept: aborted for a phone let go that it still knows, refused for none.
	const { provider, ref } = await refusing({ endLag: 3 });
	assert.equal((await provider.renewLine(ref)).ok, true);
	assert.equal((await provider.release(ref, "delete")).ok, true);
	assert.equal((await provider.renewLine(ref)).error.code, "refused", "released, and the service still ending it");
	const gone = await refusing();
	gone.fake.sessions.delete(gone.ref.id);
	assert.deepEqual(await gone.provider.list({}), { ok: true, value: [] });
	assert.equal((await gone.provider.renewLine(gone.ref)).error.code, "refused", "the service ended it, and a list saw that");
	const late = await refusing({ endLag: 3 });
	late.session.adbOn = async (json) => {
		delete late.session.adbOn;
		assert.equal((await late.provider.release(late.ref, "delete")).ok, true);
		return json(201, { enabled: true, transport: "adb", host: ADB_HOST, port: 22221, code: ADB_CODE });
	};
	assert.equal((await late.provider.renewLine(late.ref)).error?.code, "aborted");
	assert.equal((await late.provider.renewLine(late.ref)).error.code, "refused");
});

test("adb turned off and not on again leaves no way to the phone, and no later connect asks for one; a DELETE that failed or is unclear is followed by no POST", async () => {
	for (const [name, on] of Object.entries({
		"a POST that fails": (json) => json(500, { error: "boom" }),
		"another endpoint's": (json) => json(201, { enabled: true, transport: "adb", host: "elsewhere.example", port: 22221, code: ADB_CODE }),
		"not enabled": (json) => json(201, { enabled: false, transport: "adb", host: ADB_HOST, port: 22221, code: ADB_CODE }),
		"no code": (json) => json(201, { enabled: true, transport: "adb", host: ADB_HOST, port: 22221 }),
	})) {
		const { provider, fake, ref, adbAsked, session } = await refusing();
		session.adbOn = on;
		const none = await provider.renewLine(ref);
		assert.deepEqual([none.error.code, none.error.standing], ["vendor", "failed"], name);
		assert.ok(![ref.id, ADB_CODE, ADB_HOST, "elsewhere"].some((secret) => none.error.message.includes(secret)), name);
		assert.equal((await provider.connect(ref)).ok, false);
		assert.deepEqual(adbAsked(), ["DELETE", "POST"], name);
		assert.ok(!fake.serverCalls().some((call) => call.includes("elsewhere")), name);
	}
	for (const status of [400, 500]) {
		const { provider, ref, adbAsked, session } = await refusing();
		session.adbOffFails = (json) => json(status, { error: "no" });
		const failed = await provider.renewLine(ref);
		assert.deepEqual([failed.ok, failed.error.standing], [false, undefined]);
		assert.ok(!failed.error.message.includes(ref.id));
		await provider.connect(ref);
		assert.deepEqual(adbAsked(), ["DELETE"], String(status));
	}
});

const SILENCE = { afterMs: 60, pingMs: 120 };
const saidWithin = async (work, ms) => Promise.race([work, new Promise((resolve) => setTimeout(() => resolve("waiting"), ms))]);
const pings = (fake) => fake.phone.calls.filter((call) => call.method === "ping").length;

test("a phone that owes answers and sends nothing is pinged once, however many calls wait, then its connection ends: each call is told gone, and the next connect takes a new transport to the same phone", async () => {
	const { provider, fake } = await setup({}, { silence: SILENCE });
	const { value: ref } = await provider.create(SPEC, req());
	const first = (await provider.connect(ref)).value;
	const marks = () => fake.serverCalls().filter((call) => call.startsWith("host:disconnect:")).length;
	fake.phone.silent.add(0);
	const both = [first.client.call("apps.list", {}), first.client.call("exec.run", { argv: ["true"], timeoutMs: 60_000 })];
	assert.deepEqual((await Promise.all(both)).map((one) => one.error.code), ["gone", "gone"]);
	assert.equal(pings(fake), 1);
	assert.equal(first.endedBy(), "connection", "the phone is still listed as a device, and it is the way to it that failed");
	assert.equal((await first.client.call("apps.list", {})).error.goneReason, "not_connected", "a later call is never sent");
	assert.deepEqual([marks(), fake.sessions.size], [0, 1]);
	const again = await provider.connect(ref);
	assert.equal(again.ok, true, JSON.stringify(again));
	assert.equal(marks(), 1, "the silent transport is not used again");
	assert.equal((await again.value.client.call("apps.list", {})).ok, true);
	assert.deepEqual(fake.requests().filter((one) => one.method === "DELETE"), []);
	await first.close();
	assert.equal((await again.value.client.call("apps.list", {})).ok, true, "the dead one's close leaves the new transport up");
	await again.value.close();
	assert.equal(fake.phone.connected.size, 0);
});

test("phoned that ends while its ping is on the way ended by itself: not a silent line, and the next connect keeps the transport", async () => {
	const { provider, fake } = await setup({}, { silence: { afterMs: 30, pingMs: 60_000 } });
	const { value: ref } = await provider.create(SPEC, req());
	const first = (await provider.connect(ref)).value;
	const other = (await provider.connect(ref)).value;
	fake.phone.silent.add(0);
	const waits = first.client.call("apps.list", {});
	while (pings(fake) === 0) await new Promise((resolve) => setTimeout(resolve, 5));
	fake.phone.phoned[0].stream.destroy();
	assert.equal((await waits).error.code, "gone");
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(first.endedBy(), "program");
	const again = (await provider.connect(ref)).value;
	assert.equal((await again.client.call("apps.list", {})).ok, true);
	assert.deepEqual(fake.serverCalls().filter((call) => call.startsWith("host:disconnect:")), []);
	await Promise.all([first.close(), other.close(), again.close()]);
});

test("a call that still works is not cut: a long command, a phone slow to answer the ping, two calls at once", async () => {
	const { provider, fake } = await setup({}, { silence: SILENCE });
	const { value: ref } = await provider.create(SPEC, req());
	const { client, close } = (await provider.connect(ref)).value;
	fake.phone.late = { ping: 90, "apps.list": 500 };
	const long = client.call("exec.run", { argv: ["sleep"], timeoutMs: 60_000 });
	const slow = client.call("apps.list", {});
	assert.equal((await slow).ok, true);
	assert.ok(pings(fake) >= 1 && pings(fake) <= 4, `${pings(fake)} pings: one for each stretch without a word`);
	assert.equal(await saidWithin(long, 300), "waiting");
	assert.equal((await client.call("apps.list", {})).ok, true, "the same connection still");
	assert.equal(fake.phone.phoned.length, 1);
	await close();
	assert.equal((await long).ok, false);
});

test("a phone no call waits on is never pinged, and neither is one let go", async () => {
	const { provider, fake } = await setup({}, { silence: SILENCE });
	const { value: ref } = await provider.create(SPEC, req());
	const { client, close } = (await provider.connect(ref)).value;
	assert.equal((await client.call("apps.list", {})).ok, true);
	fake.phone.silent.add(0);
	await new Promise((resolve) => setTimeout(resolve, 300));
	assert.equal(pings(fake), 0);
	const cut = client.call("apps.list", {});
	await close();
	assert.equal((await cut).ok, false);
	await new Promise((resolve) => setTimeout(resolve, 300));
	assert.equal(pings(fake), 0);
});

test("a phone that is not ready is not connected to, and the error says what its vendor said of it: ended is gone for good, failed or closing does not come back, starting does", async () => {
	const { provider, fake } = await setup();
	const { value: ref } = await provider.create(SPEC, req());
	await (await provider.connect(ref)).value.close();
	const session = fake.sessions.get(ref.id);
	const said = async (what) => (({ code, goneReason, standing }) => [code, goneReason, standing])((await provider[what](ref)).error);
	for (const [state, standing] of [["provisioning", "starting"], ["error", "failed"], ["closing", "stopped"]]) {
		// A state that holds through the read (the fake moves a phone on by its reads).
		Object.assign(session, { state, gets: -99, closingReads: 99 });
		assert.deepEqual(await said("connect"), ["gone", undefined, standing], state);
	}
	assert.deepEqual(await said("attach"), ["gone", undefined, "stopped"]);
	fake.sessions.delete(ref.id);
	assert.deepEqual(await said("connect"), ["gone", "provider_deleted", undefined]);
});

test("a device list that can't be read says nothing of the connection: the connect fails, and the transport its other holder uses is left up", async () => {
	const at = { broken: false };
	const { provider, fake } = await setup();
	const { value: ref } = await provider.create(SPEC, req());
	const asked = fake.adb.server;
	fake.adb.server = async (service, options) => (at.broken && service === "host:devices-l" ? { ok: false, error: { code: "timeout", message: "the adb server did not answer" } } : asked(service, options));
	const first = (await provider.connect(ref)).value;
	at.broken = true;
	assert.equal((await provider.connect(ref)).error.code, "timeout");
	assert.deepEqual(fake.serverCalls().filter((call) => call.startsWith("host:disconnect:")), []);
	assert.deepEqual(await first.client.call("ping", {}), { ok: true, value: {} });
	at.broken = false;
	await first.close();
});

test("a connection that ended by itself says which end it had: the way to the phone, or phoned on a phone still there; one its holder closed says neither", async () => {
	const { provider, fake } = await setup();
	const { value: ref } = await provider.create(SPEC, req());
	const settled = () => new Promise((resolve) => setTimeout(resolve, 5));
	const first = (await provider.connect(ref)).value;
	assert.equal(first.endedBy(), undefined, "it lives");
	fake.phone.phoned.at(-1).stream.destroy();
	await settled();
	assert.equal(first.endedBy(), "program");
	const second = (await provider.connect(ref)).value;
	fake.dropConnection([...fake.phone.connected][0]);
	await settled();
	assert.deepEqual([second.endedBy(), first.endedBy()], ["connection", "program"]);
	const third = (await provider.connect(ref)).value;
	await Promise.all([first.close(), second.close(), third.close()]);
	await settled();
	assert.equal(third.endedBy(), undefined);
});

test("the next phoned on a phone starts once the last is gone: one that outstays its bound is killed first, and one a kill does not end fails the connect in words", async () => {
	const waits = (fake) => fake.shells().filter((command) => /^p=\d+; t=\d+; alive\(\)/.test(command));
	const starts = (fake) => fake.serverCalls().filter((call) => / exec:/.test(call)).length;

	// Exits once its stdin closes: the wait finds it gone and kills nothing.
	const plain = await setup();
	const plainRef = (await plain.provider.create(SPEC, req())).value;
	await (await plain.provider.connect(plainRef)).value.close();
	const next = await plain.provider.connect(plainRef);
	assert.equal(next.ok, true, JSON.stringify(next));
	assert.deepEqual(waits(plain.fake).map((command) => command.slice(0, command.indexOf(";"))), ["p=4000"], "the second start waited for the first phoned's pid");
	assert.deepEqual(plain.fake.phone.killed, []);
	await next.value.close();

	// Ignores its stdin's end: killed past the bound, and the next phoned starts after it.
	const lingering = await setup({ phonedExits: (index) => (index === 0 ? "kill" : "eof") });
	const lingeringRef = (await lingering.provider.create(SPEC, req())).value;
	await (await lingering.provider.connect(lingeringRef)).value.close();
	assert.equal(lingering.fake.phone.phoned[0].gone, false, "its connection closed, and the first phoned still runs");
	const after = await lingering.provider.connect(lingeringRef);
	assert.equal(after.ok, true, JSON.stringify(after));
	assert.deepEqual(lingering.fake.phone.killed, [4000]);
	assert.equal(lingering.fake.phone.phoned[0].gone, true);
	assert.equal(lingering.fake.phone.phoned.length, 2, "then the next phoned started");
	await after.value.close();

	// Not even a kill ends it: no phoned starts beside it, in words, until a later connect finds it gone.
	const stuck = await setup({ phonedExits: (index) => (index === 0 ? "never" : "eof") });
	const stuckRef = (await stuck.provider.create(SPEC, req())).value;
	await (await stuck.provider.connect(stuckRef)).value.close();
	const refused = await stuck.provider.connect(stuckRef);
	assert.equal(refused.ok, false);
	assert.deepEqual([refused.error.code, refused.error.vendor], ["vendor", "phone-harness"]);
	assert.equal(refused.error.message, "the phoned of this phone's last connection (pid 4000) did not exit within 10 s, nor 2 s after a kill, and it holds the phone's accessibility: no phoned starts beside it; release this phone and create another");
	assert.equal(starts(stuck.fake), 1, "no second phoned started");
	assert.equal(stuck.fake.phone.connected.size, 0, "and the failed connect let the transport go");
	// The phone ends it after all (a later kill took): the next connect waits for the same pid, and starts.
	stuck.fake.phone.phoned[0].gone = true;
	const later = await stuck.provider.connect(stuckRef);
	assert.equal(later.ok, true, JSON.stringify(later));
	assert.deepEqual(waits(stuck.fake).map((command) => command.slice(0, command.indexOf(";"))), ["p=4000", "p=4000"]);
	assert.equal(starts(stuck.fake), 2);
	await later.value.close();

	// The wait names the process by its pid and start time: once the pid is another process's, the phoned is gone, and
	// that process is never killed.
	const reused = await setup({ phonedExits: (index) => (index === 0 ? "never" : "eof") });
	const reusedRef = (await reused.provider.create(SPEC, req())).value;
	await (await reused.provider.connect(reusedRef)).value.close();
	reused.fake.phone.phoned[0].start = "9999";
	const fresh = await reused.provider.connect(reusedRef);
	assert.equal(fresh.ok, true, JSON.stringify(fresh));
	assert.match(waits(reused.fake)[0], /^p=4000; t=7000; /, "the wait carries the start time read back at its start");
	assert.deepEqual(reused.fake.phone.killed, [], "the process that took the pid is not killed");
	await fresh.value.close();
});

test("a phoned that ends while its start reads its pid back: no other phoned starts until that read is done, and the next start waits for it", async () => {
	const hold = gate();
	let held = false;
	const { provider, fake } = await setup({
		onServer: (service, stage) => {
			if (held || stage !== "before" || !/^shell:head -c 64 \S+\.pid /.test(service)) return undefined;
			held = true;
			return hold.promise;
		},
	});
	const ref = (await provider.create(SPEC, req())).value;
	const first = provider.connect(ref);
	while (!held) await new Promise((resolve) => setImmediate(resolve));
	// It said hello, and the phone ends it while its pid is read back.
	fake.phone.phoned[0].stream.destroy();
	await new Promise((resolve) => setImmediate(resolve));
	const second = provider.connect(ref);
	for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
	assert.equal(fake.phone.phoned.length, 1, "no phoned starts while the first start still reads its pid back");
	hold.open();
	for (const connection of [await first, await second]) {
		assert.equal(connection.ok, true, JSON.stringify(connection));
		assert.equal((await connection.value.client.call("ping", {})).error.code, "gone", "both share the phoned that ended");
		await connection.value.close();
	}
	const third = await provider.connect(ref);
	assert.equal(third.ok, true, JSON.stringify(third));
	assert.deepEqual(
		fake.shells().filter((command) => /^p=\d+; /.test(command)).map((command) => command.slice(0, command.indexOf("; alive"))),
		["p=4000; t=7000"],
		"the next start waited for the phoned that ended, by the pid its own start read back",
	);
	assert.equal(fake.phone.phoned.length, 2);
	await third.value.close();
});

test("a phoned whose pid cannot be read back is ended, and connect fails in words: without it the next start could not wait for it", async () => {
	const { provider, fake } = await setup({
		onServer: (service, stage) => {
			// The pid file is gone before it is read.
			if (stage === "before" && /^shell:head -c 64 \S+\.pid /.test(service)) fake.phone.text.clear();
		},
	});
	const refused = await provider.connect((await provider.create(SPEC, req())).value);
	assert.equal(refused.ok, false);
	assert.match(refused.error.message, /^phoned said hello, and its process id could not be read back from the phone \(it read ""\): without it the next phoned could start before this one lets go of the phone's accessibility$/);
	assert.deepEqual(fake.running(), [], "the phoned it started is ended");
	assert.equal(fake.phone.connected.size, 0);
});

/** A promise and its resolve: a gate a test opens. */
function gate() {
	let open;
	const promise = new Promise((resolve) => (open = resolve));
	return { promise, open };
}
/** Every step that can run without a held request has run: the microtask queue is drained (no timer, no clock). */
const settled = () => new Promise((resolve) => setImmediate(resolve));

test("a connect and the last holder's release never race the transport: the holder count and the disconnect are one critical section", async () => {
	const endpoint = `${ADB_HOST}:${22220 + 1}`;
	let hold;
	const onServer = (service, stage) => (hold && hold.service === service && hold.stage === stage ? (hold.reached.open(), hold.release.promise) : undefined);
	const { provider, fake } = await setup({ onServer });
	const { value: ref } = await provider.create(SPEC, req());
	const works = async (connection, what) => {
		const listed = await connection.client.call("apps.list", {});
		assert.equal(listed.ok, true, `${what}: ${JSON.stringify(listed)}`);
	};

	// (a) A connect while the last holder's disconnect is on its way: the connect waits for it, then connects afresh.
	const first = (await provider.connect(ref)).value;
	hold = { service: `host:disconnect:${endpoint}`, stage: "before", reached: gate(), release: gate() };
	const closing = first.close();
	await hold.reached.promise;
	const second = provider.connect(ref);
	await settled();
	hold.release.open();
	await closing;
	const connected = await second;
	assert.equal(connected.ok, true, JSON.stringify(connected));
	await works(connected.value, "(a) the connect made during the disconnect");

	// (b) The last holder lets go while a new connect's host:connect has been handled and its answer is on its way: the
	// release sees the new holder and keeps the transport.
	hold = { service: `host:connect:${endpoint}`, stage: "after", reached: gate(), release: gate() };
	const third = provider.connect(ref);
	await hold.reached.promise;
	await connected.value.close();
	hold.release.open();
	const after = await third;
	assert.equal(after.ok, true, JSON.stringify(after));
	await works(after.value, "(b) the connect whose answer crossed the release");
	await after.value.close();
	assert.equal(fake.phone.connected.size, 0, "the last close lets the transport go");
	assert.deepEqual(fake.running(), [], "and every phoned has ended");
});

test("no spawned adb's argv holds the unlock code or the phone's endpoint, which /proc shows to every user of the host", async () => {
	const { provider, fake } = await setup();
	const { value: ref } = await provider.create(SPEC, req());
	const connected = await provider.connect(ref);
	assert.equal(connected.ok, true, JSON.stringify(connected));
	assert.equal((await connected.value.client.call("apps.list", {})).ok, true);
	await connected.value.close();
	const port = String(22220 + 1);
	for (const argv of fake.adbCalls()) {
		for (const arg of argv) {
			assert.ok(!arg.includes(ADB_CODE) && !arg.includes("ph_"), `an adb argv holds the unlock code: ${JSON.stringify(argv).replace(ADB_CODE, "[code]")}`);
			assert.ok(!arg.includes(ADB_HOST) && arg !== port && !arg.endsWith(`:${port}`), `an adb argv holds the phone's endpoint: ${JSON.stringify(argv)}`);
		}
	}
	assert.ok(fake.shells().includes(`unlock ${ADB_CODE}`), "the phone was unlocked all the same");
	assert.deepEqual(fake.phone.connected.size, 0, "and close let the transport go");
});

test("a connect that fails once adb reached the phone lets the transport go: the adb server keeps nothing of it", async () => {
	// A phone that stays locked: the unlock code it takes is another.
	const { provider, fake } = await setup({ code: "ph_aaaaaaaaaaaaaaaaaaaaaaaaaa" });
	const { value: ref } = await provider.create(SPEC, req());
	const refused = await provider.connect(ref);
	assert.equal(refused.ok, false);
	assert.match(refused.error.message, /refused its unlock code/);
	assert.equal(fake.phone.connected.size, 0, "no transport is left on the adb server");
	assert.equal(fake.serverCalls().at(-1), `host:disconnect:${ADB_HOST}:${22220 + 1}`);
	// A drifted phone, unlocked and refused after phoned's hello, ends phoned and lets the transport go too.
	const other = fakePhoneHarness();
	const drifted = await create({ apiKey: KEY, fetch: other.fetch, adb: other.adb, now: other.clock.now, sleep: other.clock.sleep, phoned: PHONED_JAR, daemonVersion: "0.0.0-drift" });
	const twin = (await drifted.create(SPEC, req())).value;
	const refusedTwin = await drifted.connect(twin);
	assert.equal(refusedTwin.error.code, "refused");
	assert.equal(other.phone.connected.size, 0);
	assert.deepEqual(other.running(), []);
});

test("a phoned of another version or protocol is refused at connect, in the drift check's words", async () => {
	const fake = fakePhoneHarness();
	const options = { apiKey: KEY, fetch: fake.fetch, adb: fake.adb, now: fake.clock.now, sleep: fake.clock.sleep, phoned: PHONED_JAR };
	const provider = await create(options);
	const drifted = await create({ ...options, daemonVersion: "0.0.0-drift" });
	const { value: ref } = await drifted.create(SPEC, req());
	const refused = await drifted.connect(ref);
	assert.equal(refused.error.code, "refused");
	assert.equal(refused.error.message, `hello: the daemon reports version ${provider.version}, expected 0.0.0-drift`);

	const old = await setup({ phonedVersion: "0.0.1" });
	const stale = await old.provider.connect((await old.provider.create(SPEC, req())).value);
	assert.equal(stale.error.message, `hello: the daemon reports version 0.0.1, expected ${old.provider.version}`);
	assert.deepEqual(old.fake.running(), []);
});

test("the adb server's answers are read as its socket protocol frames them: OKAY or FAIL, then a hex length and the message", () => {
	const frame = (status, message) => Buffer.from(`${status}${Buffer.byteLength(message).toString(16).padStart(4, "0")}${message}`);
	assert.deepEqual(phone.adbAnswer(frame("OKAY", "connected to live.phone-harness.test:22221"), "host:connect"), { ok: true, value: "connected to live.phone-harness.test:22221" });
	assert.deepEqual(phone.adbAnswer(Buffer.from("OKAY"), "host:disconnect"), { ok: true, value: "" });
	const refused = phone.adbAnswer(frame("FAIL", "no such device"), "host:disconnect");
	assert.deepEqual(refused, { ok: false, error: { code: "vendor", vendor: "phone-harness", message: "the adb server refused host:disconnect: no such device" } });
	assert.equal(phone.adbAnswer(Buffer.from("HTTP/1.1 400"), "host:devices-l").error.code, "vendor");
	// A service is named in words by its kind and first word, never by its code or endpoint.
	assert.equal(phone.serviceWords(`shell:unlock ${ADB_CODE}`), "shell:unlock");
	assert.equal(phone.serviceWords(`host:connect:${ADB_HOST}:22221`), "host:connect");
	assert.equal(phone.serviceWords("host:devices-l"), "host:devices-l");
});

test("without adb on this machine, connect says what to install", async () => {
	const fake = fakePhoneHarness();
	const provider = await create({ apiKey: KEY, fetch: fake.fetch, adb: adbCli(join(dir, "no-such-adb")), now: fake.clock.now, sleep: fake.clock.sleep });
	const { value: ref } = await provider.create(SPEC, req());
	const connected = await provider.connect(ref);
	assert.equal(connected.ok, false);
	assert.equal(connected.error.code, "not_found");
	assert.match(connected.error.message, /^the phone provider needs adb \(Android platform-tools\) on this machine/);
});

test("no phone error carries the phone's endpoint: adb's connect answer gets fixed words, and the adb server's words are redacted", async () => {
	const endpoint = /phone-harness\.test|:2222\d/;
	// adb's connect answer names the endpoint: the provider's error says what failed in its own words.
	const fake = fakePhoneHarness();
	const server = (service, options) => (service.startsWith("host:connect:") ? Promise.resolve({ ok: true, value: `failed to connect to '${service.slice("host:connect:".length)}': Connection refused` }) : fake.adb.server(service, options));
	const provider = await create({ apiKey: KEY, fetch: fake.fetch, adb: { ...fake.adb, server }, ledger: memoryLedger(), now: fake.clock.now, sleep: fake.clock.sleep, phoned: PHONED_JAR });
	const { value: ref } = await provider.create(SPEC, req());
	const refused = await provider.connect(ref);
	assert.equal(refused.ok, false);
	assert.match(refused.error.message, /adb could not reach the phone/);
	assert.doesNotMatch(refused.error.message, endpoint);
	// The adb server's FAIL words, which may name the endpoint.
	const frame = (status, message) => Buffer.from(`${status}${Buffer.byteLength(message).toString(16).padStart(4, "0")}${message}`);
	const failed = phone.adbAnswer(frame("FAIL", `failed to connect to '${ADB_HOST}:22221'`), "host:connect");
	assert.equal(failed.ok, false);
	assert.doesNotMatch(failed.error.message, endpoint);
	assert.match(failed.error.message, /^the adb server refused host:connect: failed to connect to/);
});

test("a ledger put that fails once the phone's id is known ends the phone and answers in words: at the first put, and at the last one once ready", async () => {
	for (const [nth, when] of [
		[1, "the put of the id the POST answered"],
		[2, "the put of the deadline once ready"],
	]) {
		// The pending entry is written; the nth put of the session's own entry fails.
		const { consume: _consume, swap: _swap, ...base } = memoryLedger();
		let puts = 0;
		const ledger = {
			...base,
			put: (entry) => {
				if (entry.request === undefined && ++puts === nth) throw new Error("the disk is full");
				return base.put(entry);
			},
		};
		const { provider, fake } = await setup({ readyAfter: 2 }, { ledger });
		let created;
		await assert.doesNotReject(async () => (created = await provider.create(SPEC, req())), when);
		assert.equal(created.ok, false, `${when}: ${JSON.stringify(created)}`);
		assert.deepEqual([created.error.code, created.error.vendor], ["vendor", "phone-harness"], when);
		assert.match(created.error.message, /the phone ledger could not be written: the disk is full; the phone was ended$/, when);
		assert.ok(fake.requests().some((r) => r.method === "DELETE" && r.path === "/sessions/sess_0001"), `${when}: DELETE sent`);
		assert.equal(fake.sessions.size, 0, `${when}: no phone is left running`);
	}
});

test("credit reads the account's whole cents by one GET /me and rents nothing; an answer without them is an error that repeats none of the account's details", async () => {
	for (const [balance_cents, cents] of [[1234, 1234], [0, 0], [-12, -12], [99.9, 99]]) {
		const { provider, fake } = await setup({ me: { email: "owner@example.test", balance_cents } });
		assert.deepEqual(await provider.credit(), { ok: true, value: { cents } });
		assert.deepEqual(fake.requests().map((r) => `${r.method} ${r.path}`), ["GET /me"]);
	}
	for (const me of [{ email: "owner@example.test" }, { email: "owner@example.test", balance_cents: "1234" }, null, "owner@example.test"]) {
		const read = await (await setup({ me })).provider.credit();
		assert.equal(read.ok, false);
		assert.ok(!read.error.message.includes("owner"), read.error.message);
		noKey(read);
	}
});

test("an unreadable ledger is a result in words from list and testConnection, never a throw; create makes no phone without one", async () => {
	const broken = join(dir, "broken-ledger.json");
	writeFileSync(broken, "{ not json");
	for (const ledger of [conformance.fileLedger(broken), { put: () => { throw new Error("the store is down"); }, get: () => { throw new Error("the store is down"); }, list: () => { throw new Error("the store is down"); }, remove: () => { throw new Error("the store is down"); } }]) {
		const { provider, fake } = await setup({}, { ledger });
		const listed = await provider.list({});
		assert.equal(listed.ok, false);
		assert.deepEqual([listed.error.code, listed.error.vendor], ["vendor", "phone-harness"]);
		assert.match(listed.error.message, /^the phone ledger could not be read: /);
		const tested = await provider.testConnection();
		assert.equal(tested.ok, false);
		assert.match(tested.error.message, /^the phone ledger could not be read: /);
		const made = await provider.create(SPEC, req());
		assert.equal(made.ok, false);
		assert.match(made.error.message, /^the phone ledger could not be (read|written): /);
		assert.ok(!fake.requests().some((r) => r.method === "POST"), "no phone is rented that the ledger could not keep");
	}
});

test("a file ledger loses no phone when processes and calls put at once: every entry lands", async () => {
	// Each put reads the whole file, adds one entry and renames a new file into place: two writers that read the same
	// file each drop the other's entry, and that phone is billed with no ledger naming it.
	const path = join(dir, "concurrent-ledger.json");
	const module = new URL("../dist/conformance/phone-harness.js", import.meta.url).href;
	const writers = 6;
	const each = 30;
	const script = `const { fileLedger } = await import(process.argv[1]); const ledger = fileLedger(process.argv[2]); const who = process.argv[3]; await Promise.all(Array.from({ length: ${each} }, (_, i) => ledger.put({ id: who + "-" + i, labels: {}, image: "android", deadline: "2026-11-08T12:00:00.000Z" })));`;
	const ran = await Promise.all(
		Array.from({ length: writers }, (_, w) => new Promise((resolve) => execFile(process.execPath, ["--input-type=module", "-e", script, module, path, `w${w}`], (error, stdout, stderr) => resolve({ error, stderr })))),
	);
	for (const { error, stderr } of ran) assert.equal(error, null, stderr);
	const ids = (await conformance.fileLedger(path).list()).map((entry) => entry.id).sort();
	assert.equal(ids.length, writers * each, `every put landed: ${ids.length} of ${writers * each}`);
});

/** The pid of a process that has exited: no process holds it now. */
const deadPid = () => new Promise((resolve) => {
	const child = execFile(process.execPath, ["-e", ""], () => resolve(child.pid));
});
const ENTRY = { labels: {}, image: "android", deadline: "2026-11-08T12:00:00.000Z" };

test("a file ledger never takes a live writer's lock, however old: a put waits for it, and fails in words", async () => {
	const path = join(dir, "live-lock-ledger.json");
	// This process is the holder, so it is alive; the lock is an hour old.
	writeFileSync(`${path}.lock`, `${process.pid} a-live-writer\n`);
	utimesSync(`${path}.lock`, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
	await assert.rejects(conformance.fileLedger(path, { waitMs: 0 }).put({ id: "p1", ...ENTRY }), /stayed locked by another writer/);
	assert.equal(readFileSync(`${path}.lock`, "utf8"), `${process.pid} a-live-writer\n`, "the live writer's lock is untouched");
	rmSync(`${path}.lock`);
});

test("a file ledger takes a dead writer's lock at once, however fresh", async () => {
	const path = join(dir, "dead-lock-ledger.json");
	writeFileSync(`${path}.lock`, `${await deadPid()} a-dead-writer\n`);
	await conformance.fileLedger(path, { waitMs: 0 }).put({ id: "p1", ...ENTRY });
	assert.deepEqual((await conformance.fileLedger(path).list()).map((entry) => entry.id), ["p1"]);
	assert.throws(() => readFileSync(`${path}.lock`), /ENOENT/, "and lets it go after its write");
});

test("a ledger writer waits while the lock keeps passing between live writers: waitMs bounds one holder that never lets go, not their progress", async () => {
	// CI saw a writer of six give up at 10 s while every writer was making progress: under load, the others' queued
	// writes held the lock in turn for longer than the bound, each hold short. In a child process every take that finds
	// the lock held hands it to another live writer (new words), 12 times, then the lock is freed. Each hand-over is
	// progress, so the writer must wait it out (with waitMs 30 ms, far less than the 12 hand-overs take) and land its
	// write. No timing decides it: the hand-overs follow the writer's own looks.
	const path = join(dir, "handed-over-ledger.json");
	const module = new URL("../dist/conformance/phone-harness.js", import.meta.url).href;
	const script = `
		import fs from "node:fs";
		import { syncBuiltinESMExports } from "node:module";
		const lockPath = process.argv[2] + ".lock";
		fs.writeFileSync(lockPath, process.pid + " writer-0\\n");
		const link = fs.linkSync;
		let handed = 0;
		fs.linkSync = (from, to) => {
			if (String(to) !== lockPath) return link(from, to);
			try {
				return link(from, to);
			} catch (error) {
				if (error.code === "EEXIST") {
					if (++handed <= 12) fs.writeFileSync(lockPath, process.pid + " writer-" + handed + "\\n");
					else fs.unlinkSync(lockPath);
				}
				throw error;
			}
		};
		syncBuiltinESMExports();
		const { fileLedger } = await import(process.argv[1]);
		let error = "";
		try { await fileLedger(process.argv[2], { waitMs: 30 }).put({ id: "p1", labels: {}, image: "android", deadline: "2026-11-08T12:00:00.000Z" }); } catch (e) { error = e.message; }
		console.log(JSON.stringify({ error, handed }));`;
	const ran = await new Promise((resolve) => execFile(process.execPath, ["--input-type=module", "-e", script, module, path], { timeout: 30_000, killSignal: "SIGKILL" }, (error, stdout, stderr) => resolve({ error, stdout, stderr })));
	assert.equal(ran.error, null, ran.stderr);
	const { error, handed } = JSON.parse(ran.stdout);
	assert.equal(error, "", "the writer waited out the hand-overs");
	assert.equal(handed, 13, "12 hand-overs, then the lock was freed");
	assert.deepEqual((await conformance.fileLedger(path).list()).map((entry) => entry.id), ["p1"]);
});

test("two waiters that find the same dead breaker's .break both go on: the one whose unlink finds it gone does not throw", async () => {
	// The race, made certain in a child process: its first unlink of .break removes the file once more before its own
	// (as the other waiter's unlink would, between this waiter's check and its unlink), so its own finds it gone.
	const path = join(dir, "racing-breakers-ledger.json");
	writeFileSync(`${path}.lock`, `${await deadPid()} a-dead-writer\n`);
	writeFileSync(`${path}.lock.break`, `${await deadPid()} a-dead-breaker\n`);
	const module = new URL("../dist/conformance/phone-harness.js", import.meta.url).href;
	const script = `
		import fs from "node:fs";
		import { syncBuiltinESMExports } from "node:module";
		const unlink = fs.unlinkSync;
		let raced = 0;
		fs.unlinkSync = (path) => {
			if (String(path).endsWith(".lock.break") && raced++ === 0) unlink(path);
			return unlink(path);
		};
		syncBuiltinESMExports();
		const { fileLedger } = await import(process.argv[1]);
		let error = "";
		try { await fileLedger(process.argv[2], { waitMs: 5000 }).put({ id: "p1", labels: {}, image: "android", deadline: "2026-11-08T12:00:00.000Z" }); } catch (e) { error = e.message; }
		console.log(JSON.stringify({ error, raced }));`;
	const ran = await new Promise((resolve) => execFile(process.execPath, ["--input-type=module", "-e", script, module, path], { timeout: 30_000, killSignal: "SIGKILL" }, (error, stdout, stderr) => resolve({ error, stdout, stderr })));
	assert.equal(ran.error, null, ran.stderr);
	const { error, raced } = JSON.parse(ran.stdout);
	assert.ok(raced >= 1, "the race was run: the dead .break was found gone at its unlink");
	assert.equal(error, "", "the waiter went on, and its write landed");
	assert.deepEqual((await conformance.fileLedger(path).list()).map((entry) => entry.id), ["p1"]);
	assert.throws(() => readFileSync(`${path}.lock.break`), /ENOENT/, "and no .break is left");
});

test("a writer that finds a dead lock while a live breaker holds .break waits, gives up at waitMs in words, and never blocks the process", async () => {
	// The writer runs in a child process: a writer that spins without awaiting blocks every timer of its process, the
	// test's own included, and only the parent can stop it (the kill below is a bound on a failure, not a timing).
	const path = join(dir, "paused-breaker-ledger.json");
	writeFileSync(`${path}.lock`, `${await deadPid()} a-dead-writer\n`);
	// A breaker that is alive (this test's own process) and paused while it holds .break.
	writeFileSync(`${path}.lock.break`, `${process.pid} a-paused-breaker\n`);
	const module = new URL("../dist/conformance/phone-harness.js", import.meta.url).href;
	const script = `
		const { fileLedger } = await import(process.argv[1]);
		let ticks = 0;
		const timer = setInterval(() => ticks++, 1);
		let error = "";
		try { await fileLedger(process.argv[2], { waitMs: 200 }).put({ id: "p1", labels: {}, image: "android", deadline: "2026-11-08T12:00:00.000Z" }); } catch (e) { error = e.message; }
		clearInterval(timer);
		console.log(JSON.stringify({ error, ticked: ticks > 0 }));`;
	const ran = await new Promise((resolve) => execFile(process.execPath, ["--input-type=module", "-e", script, module, path], { timeout: 30_000, killSignal: "SIGKILL" }, (error, stdout, stderr) => resolve({ error, stdout, stderr })));
	assert.equal(ran.error, null, `the writer ended on its own: ${ran.error?.killed ? "it was killed, spinning" : ran.stderr}`);
	const { error, ticked } = JSON.parse(ran.stdout);
	assert.match(error, /stayed locked by another writer for 0\.2 s/);
	assert.equal(ticked, true, "its process's timers ran while it waited");
	assert.equal(readFileSync(`${path}.lock.break`, "utf8"), `${process.pid} a-paused-breaker\n`, "the live breaker's lock is untouched");
	rmSync(`${path}.lock.break`);
	rmSync(`${path}.lock`);
});

test("a dead writer's lock, broken by many processes at once, is broken once: every entry lands", async () => {
	// Two waiters that each find the lock stale could each remove it, the second removing the lock the first had just
	// taken: two writers at once, and an entry dropped.
	const path = join(dir, "broken-lock-ledger.json");
	writeFileSync(`${path}.lock`, `${await deadPid()} a-dead-writer\n`);
	const module = new URL("../dist/conformance/phone-harness.js", import.meta.url).href;
	const writers = 6;
	const each = 20;
	const script = `const { fileLedger } = await import(process.argv[1]); const ledger = fileLedger(process.argv[2]); const who = process.argv[3]; await Promise.all(Array.from({ length: ${each} }, (_, i) => ledger.put({ id: who + "-" + i, labels: {}, image: "android", deadline: "2026-11-08T12:00:00.000Z" })));`;
	const ran = await Promise.all(
		Array.from({ length: writers }, (_, w) => new Promise((resolve) => execFile(process.execPath, ["--input-type=module", "-e", script, module, path, `w${w}`], (error, stdout, stderr) => resolve({ error, stderr })))),
	);
	for (const { error, stderr } of ran) assert.equal(error, null, stderr);
	assert.equal((await conformance.fileLedger(path).list()).length, writers * each, "every put landed");
});

test("the conformance module reads its own COMPUTER_PHONE_HARNESS_* names, never PHONE_HARNESS_API_KEY, and keeps its ledger in a file", async () => {
	assert.deepEqual(conformance.PHONE_ENV, {
		key: "COMPUTER_PHONE_HARNESS_API_KEY",
		platform: "COMPUTER_PHONE_HARNESS_PLATFORM",
		adb: "COMPUTER_PHONE_HARNESS_ADB",
		ledger: "COMPUTER_PHONE_HARNESS_LEDGER",
		live: "AGENTRUN_COMPUTER_LIVE_PHONE_HARNESS",
	});
	assert.equal(conformance.ENV, conformance.PHONE_ENV);
	assert.deepEqual(conformance.settingsFromEnv({ PHONE_HARNESS_API_KEY: KEY }), {}, "the bare vendor name is not read");
	const path = join(dir, "ledger.json");
	assert.deepEqual(conformance.settingsFromEnv({ COMPUTER_PHONE_HARNESS_API_KEY: KEY, COMPUTER_PHONE_HARNESS_PLATFORM: "android", COMPUTER_PHONE_HARNESS_ADB: "/opt/adb", COMPUTER_PHONE_HARNESS_LEDGER: path }), {
		apiKey: KEY,
		platform: "android",
		adb: "/opt/adb",
		ledgerPath: path,
	});
	await assert.rejects(conformance.createProvider({ env: { COMPUTER_PHONE_HARNESS_API_KEY: KEY } }), /set AGENTRUN_COMPUTER_LIVE_PHONE_HARNESS=1/);

	const ledger = conformance.fileLedger(path);
	await ledger.put({ id: "sess_1", labels: { run: "r" }, image: "android", deadline: "2026-11-08T12:10:00.000Z" });
	assert.deepEqual(await conformance.fileLedger(path).get("sess_1"), { id: "sess_1", labels: { run: "r" }, image: "android", deadline: "2026-11-08T12:10:00.000Z" });
	assert.equal((readFileSync(path).length > 0), true);
	assert.deepEqual((await ledger.list()).map((e) => e.id), ["sess_1"]);
	await ledger.remove("sess_1");
	assert.deepEqual(await conformance.fileLedger(path).list(), []);

	const fake = fakePhoneHarness({ clock: fakeClock() });
	const through = { fetch: fake.fetch, adb: fake.adb, now: fake.clock.now, sleep: fake.clock.sleep, phoned: PHONED_JAR };
	const built = await conformance.createProvider({ env: { COMPUTER_PHONE_HARNESS_API_KEY: KEY, AGENTRUN_COMPUTER_LIVE_PHONE_HARNESS: "1", COMPUTER_PHONE_HARNESS_LEDGER: path }, ...through });
	assert.equal(built.id, "phone-harness");
	assert.equal(built.capabilities().maxLifetimeMs, 10 * 60_000, "a conformance run's phones live at most 10 min");
	const drifted = await conformance.createDriftedProvider({ env: { COMPUTER_PHONE_HARNESS_API_KEY: KEY, AGENTRUN_COMPUTER_LIVE_PHONE_HARNESS: "1", COMPUTER_PHONE_HARNESS_LEDGER: path }, ...through });
	assert.equal(drifted.version, built.version, "the twin is the same provider; only the version it expects of phoned is another");
	const twin = (await drifted.create(SPEC, req())).value;
	assert.match((await drifted.connect(twin)).error.message, /hello: the daemon reports version \S+, expected 0\.0\.0-drift$/);
	await drifted.release(twin, "delete");
	assert.equal(await conformance.conformanceImage(), "android");
});

test("a conformance run installs the ui fixture's APK on its phones when it is built, and its notes say whether it is", async () => {
	const env = { COMPUTER_PHONE_HARNESS_API_KEY: KEY, AGENTRUN_COMPUTER_LIVE_PHONE_HARNESS: "1", COMPUTER_PHONE_HARNESS_LEDGER: join(dir, "fixture-ledger.json") };
	const apk = join(dir, "ui-fixture.apk");
	writeFileSync(apk, "the fixture's bytes");
	const installs = async (uiFixture) => {
		const fake = fakePhoneHarness({ clock: fakeClock() });
		const provider = await conformance.createProvider({ env, fetch: fake.fetch, adb: fake.adb, now: fake.clock.now, sleep: fake.clock.sleep, phoned: PHONED_JAR, uiFixture });
		const ref = (await provider.create(SPEC, req())).value;
		const connected = await provider.connect(ref);
		assert.equal(connected.ok, true, JSON.stringify(connected));
		await connected.value.close();
		await provider.release(ref, "delete");
		return fake.phone.installed;
	};
	assert.deepEqual(await installs(apk), [createHash("sha256").update(readFileSync(apk)).digest("hex")], "the fixture, installed on the run's phone");
	assert.deepEqual(await installs(join(dir, "not-built.apk")), [], "no APK, nothing installed: the Full ui cases skip");
	assert.match(conformance.UI_FIXTURE_APK, /[/\\]dist[/\\]ui-fixture\.apk$/);
	const built = existsSync(conformance.UI_FIXTURE_APK);
	assert.ok(
		conformance.conformanceNotes.some((note) => note.includes(conformance.UI_FIXTURE_APK) && (built ? /gets the ui fixture installed/ : /npm run build:ui-fixture builds it/).test(note)),
		conformance.conformanceNotes.join("\n"),
	);
});
