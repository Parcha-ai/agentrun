// The archil-browser provider (src/archil-browser.ts): a browser in an Archil sandbox of its own that reaches the hosts of
// a list and nothing else. The tests run against fake-archil-browser.mjs: the stand-in for Archil's SDK, the image's own
// reader of its settings, and its own relay behind a stand-in for Archil's edge. Nothing reaches Archil, and no key is real.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ArchilBrowserProvider, create as createFrom } from "../dist/archil-browser.js";
import { recoveriesInFlight } from "../dist/browser.js";
import { main } from "../dist/conformance/cli.js";
import { BROWSER_IMAGE_REPOSITORY, browserImageRef } from "../dist/browser-image.js";
import { DEADLINE_LABEL } from "../dist/drift.js";
import { unpackLabels } from "../dist/hosted/values.js";
import { sweep } from "../dist/janitor.js";
import { ADDRESS, fakeArchilBrowsers, LIVE_ENV } from "./fake-archil-browser.mjs";
import { ARCHIL_LABEL_VALUE, KEY, REGION } from "./fake-archil-sandbox.mjs";

const IMAGE = "ghcr.io/parcha-ai/agentrun-browser:0123456789ab";
const ONLY = { allow: ["app.example.com", "login.example.net"] };
const LABELS = { "agentrun.run": "r0123456789", "agentrun.epoch": "3" };
const SPEC = { image: "chromium", lifetimeMs: 600_000, network: ONLY, labels: LABELS };
/** The rule Archil is sent for ONLY, written out: everything denied but the two names, and two public resolvers denied even so. */
const RULE = { egress: { default: "deny", allow: ["app.example.com", "login.example.net"], deny: ["8.8.8.8/32", "1.1.1.1/32"] } };
let requests = 0;
const request = () => ({ requestId: `req-${++requests}` });

function setup(t, { options = {}, ...knobs } = {}) {
	const fake = fakeArchilBrowsers(knobs);
	t.after(() => fake.close());
	const make = (more = {}) => new ArchilBrowserProvider({ apiKey: KEY, region: REGION, Archil: fake.Archil, image: IMAGE, resolve: fake.resolve, fetch: fake.fetch, sleep: async () => {}, confirm: { polls: 2, intervalMs: 1 }, ...options, ...more });
	return { fake, make, provider: make() };
}
const value = (result) => {
	assert.equal(result.ok, true, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
	return result.value;
};
const refused = (result, code, words) => {
	assert.equal(result.ok, false, "it is refused");
	assert.equal(result.error.code, code, result.error.message);
	assert.match(result.error.message, words);
	return result.error;
};
const left = (fake) => [...fake.records.values()].filter(({ status }) => status !== "deleted");

test("a create makes one sandbox from the browser's image, with Archil's rule from its first boot, and starts the browser in it with the same list", async (t) => {
	const { fake, provider } = setup(t);
	const before = Date.now();
	const made = value(await provider.create({ ...SPEC, browser: { viewport: { width: 1280, height: 720 } } }, request()));
	assert.deepEqual(made, { id: made.id, name: made.id });
	const [[, sent]] = fake.named("create");
	assert.equal(fake.named("create").length, 1);
	assert.match(sent.name, /^browser-[0-9a-f]{12}$/);
	assert.deepEqual([sent.baseImage, sent.vcpuCount, sent.memSizeMiB, sent.onTimeout, sent.idleTtlSeconds], [IMAGE, 1, 2048, "delete", 0]);
	assert.deepEqual(sent.network, RULE);
	assert.ok(sent.maxTtlSeconds >= 599 && sent.maxTtlSeconds <= 600, `Archil deletes it at its deadline: ${sent.maxTtlSeconds}`);

	const { settings } = fake.started.get(made.id);
	assert.deepEqual(settings.only, [{ host: "app.example.com", addresses: [ADDRESS] }, { host: "login.example.net", addresses: [ADDRESS] }]);
	assert.deepEqual(settings.window, { width: 1280, height: 720 });
	assert.ok(Date.parse(settings.deadline) >= before + 600_000 && Date.parse(settings.deadline) <= Date.now() + 600_000);

	for (const label of Object.values(sent.labels)) assert.match(label, ARCHIL_LABEL_VALUE);
	const labels = unpackLabels(sent.labels);
	assert.equal(labels[DEADLINE_LABEL], settings.deadline, "the janitor reads the browser's own deadline");
	assert.equal(labels["agentrun.computer.network"], "allow:app.example.com,login.example.net");
	// The relay's secret goes in on stdin alone: Archil keeps what a command's environment and arguments say.
	const everythingElse = JSON.stringify([fake.calls, [...fake.records.values()].map(({ labels, name }) => ({ labels, name }))]);
	assert.ok(!everythingElse.includes(settings.secret), "the relay's secret is in no call, name or label");
	assert.ok(!settings.secret.includes(KEY));
});

test("the image is the published one of this release's recipe, unless another is given", async (t) => {
	const { fake, make } = setup(t);
	const hash = createHash("sha256");
	const { RECIPE } = await import("../browser/recipe.mjs");
	for (const name of RECIPE) hash.update(readFileSync(new URL(`../${name}`, import.meta.url)));
	assert.equal(browserImageRef(), `ghcr.io/parcha-ai/agentrun-browser:${hash.digest("hex").slice(0, 12)}`);
	assert.ok(browserImageRef().startsWith(`${BROWSER_IMAGE_REPOSITORY}:`));
	value(await make({ image: undefined }).create(SPEC, request()));
	assert.equal(fake.named("create")[0][1].baseImage, browserImageRef());
});

test("connect gives an address that opens for no one without both headers, and a client that answers hello and ping", async (t) => {
	const { fake, provider } = setup(t);
	const ref = value(await provider.create(SPEC, request()));
	const { client, hello, cdp } = value(await provider.connect(ref));
	assert.equal(cdp.url, `wss://8722-${ref.id}.aws-us-east-1.archil.app/devtools/browser`);
	assert.equal(cdp.maxMessageBytes, 32 * 1024 * 1024);
	const { secret } = fake.started.get(ref.id).settings;
	assert.deepEqual(Object.keys(cdp.headers).sort(), ["X-Archil-Token", "x-agentrun-browser-secret"]);
	assert.equal(cdp.headers["x-agentrun-browser-secret"], secret);
	const url = cdp.url.replace(/^wss/, "https");
	const status = async (headers) => (await fake.fetch(url, { headers })).status;
	assert.equal(await status(cdp.headers), 400, "with both it reaches the relay, which wants a socket");
	assert.equal(await status({ ...cdp.headers, "X-Archil-Token": "port-secret-wrong" }), 401);
	assert.equal(await status({ "X-Archil-Token": cdp.headers["X-Archil-Token"] }), 401);
	assert.deepEqual([hello.kind, hello.groups, hello.os], ["browser", ["cdp"], "linux"]);
	assert.deepEqual(value(await client.call("ping", {})), {});
	refused(await client.call("exec.run", { argv: ["id"] }), "unsupported", /drive it over CDP/);
	// Its token lasts as long as the browser, and is made once.
	assert.equal(fake.named("createPortToken").length, 1);
	const [, , port, { ttl }] = fake.named("createPortToken")[0];
	assert.equal(port, 8722);
	assert.ok(Number.parseInt(ttl, 10) > 590 && Number.parseInt(ttl, 10) <= 600, ttl);
});

test("another process with the same key connects to it, and one with another key can't", async (t) => {
	const { make, provider } = setup(t);
	const ref = value(await provider.create(SPEC, request()));
	const first = value(await provider.connect(ref));
	const second = value(await make().connect(ref));
	assert.equal(second.cdp.headers["x-agentrun-browser-secret"], first.cdp.headers["x-agentrun-browser-secret"]);
	refused(await make({ apiKey: `${KEY}-another` }).connect(ref), "gone", /no longer answers.*HTTP 401/);
});

test("a network that is not a list of exact names is refused before any call, and never made open", async (t) => {
	const { fake, provider } = setup(t);
	const calls = fake.calls.length;
	const many = { allow: Array.from({ length: 65 }, (_, i) => `h${i}.example.com`) };
	for (const [network, words] of [
		["open", /reaches the hosts of a list alone.*not "open"/],
		["none", /not "none"/],
		[undefined, /reaches the hosts of a list alone/],
		[{ allow: [] }, /one or more/],
		[{ allow: ["*.example.com"] }, /exact names, not "\*\.example\.com"/],
		[{ allow: ["93.184.215.0/24"] }, /exact names/],
		[{ allow: ["https://app.example.com"] }, /https:\/\/app\.example\.com/],
		[{ allow: ["app.example.com", 7] }, /exact host names/],
		[many, /at most 64 hosts, not 65/],
	]) {
		const [refusal, ...more] = provider.check({ ...SPEC, network });
		assert.deepEqual([refusal?.field, more], ["network", []], JSON.stringify(network));
		assert.match(refusal.message, words);
		refused(await provider.create({ ...SPEC, network }, request()), "refused", words);
	}
	assert.equal(fake.calls.length, calls, "Archil was not called");
	assert.deepEqual(provider.check({ ...SPEC, network: { allow: many.allow.slice(1) } }), [], "64 hosts fit, the list in the labels with them");
});

test("check refuses what this browser does not take, each in words", async (t) => {
	const { provider } = setup(t);
	assert.deepEqual(provider.check(SPEC), []);
	const fields = (spec) => provider.check({ ...SPEC, ...spec }).map(({ field }) => field);
	assert.deepEqual(fields({ image: "ubuntu:24.04" }), ["image"]);
	assert.deepEqual(fields({ lifetimeMs: 59_999 }), ["lifetimeMs"]);
	assert.deepEqual(fields({ lifetimeMs: 6 * 3_600_000 + 1 }), ["lifetimeMs"]);
	assert.deepEqual(fields({ lifetimeMs: undefined }), ["lifetimeMs"]);
	assert.deepEqual(fields({ cpus: 2 }), ["cpus"]);
	assert.deepEqual(fields({ mount: { kind: "sync" } }), ["mount"]);
	assert.deepEqual(fields({ gpu: { type: "H100", count: 1 } }), ["gpu"]);
	assert.deepEqual(fields({ browser: { profile: { pointer: "p", save: false } } }), ["browser.profile"]);
	assert.deepEqual(fields({ browser: { stealth: true } }), ["browser.stealth"]);
	for (const key of ["agentrun.create", "agentrun.attempt", "agentrun.computer", "agentrun.computer.deadline", "agentrun-0"]) assert.deepEqual(fields({ labels: { [key]: "x" } }), ["labels"], key);
	const random = createHash("sha512");
	const long = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, random.copy().update(String(i)).digest("base64url")]));
	assert.match(provider.check({ ...SPEC, labels: long })[0]?.message ?? "", /past the 32 labels it keeps.*fewer hosts/);
});

test("a host that does not resolve, or has no public address, makes nothing", async (t) => {
	const { fake, make } = setup(t);
	const lost = Object.assign(new Error("getaddrinfo ENOTFOUND login.example.net"), { code: "ENOTFOUND" });
	const only = (answers) => make({ resolve: async (host) => (answers[host] instanceof Error ? Promise.reject(answers[host]) : answers[host]) });
	refused(await only({ "app.example.com": [ADDRESS], "login.example.net": lost }).create(SPEC, request()), "refused", /login\.example\.net did not resolve \(ENOTFOUND\)/);
	refused(await only({ "app.example.com": [ADDRESS], "login.example.net": ["10.0.0.7", "127.0.0.1"] }).create(SPEC, request()), "refused", /login\.example\.net has no public IPv4 address/); // key-gate: denylist refused test addresses
	assert.equal(fake.named("create").length, 0);
	// A private address beside a public one is left out: the browser's proxy would refuse the whole start for it.
	const ref = value(await only({ "app.example.com": [ADDRESS, "10.0.0.7", ADDRESS], "login.example.net": [ADDRESS] }).create(SPEC, request())); // key-gate: denylist a refused test address
	assert.deepEqual(fake.started.get(ref.id).settings.only[0].addresses, [ADDRESS]);
});

test("a rule Archil does not read back as it was sent makes no browser, and the sandbox is deleted", async (t) => {
	const { fake, provider } = setup(t);
	fake.vendor.onCreate = (sandbox) => (sandbox.network = { egress: { ...RULE.egress, allow: [...RULE.egress.allow, "*"] } });
	refused(await provider.create(SPEC, request()), "refused", /did not read the outbound rule.*the sandbox was deleted/);
	assert.equal(fake.started.size, 0, "no browser was started in it");
	assert.deepEqual(left(fake), []);
});

test("a rule that changed after the create: every use of the browser is refused, and its release still works", async (t) => {
	const { fake, provider } = setup(t);
	const ref = value(await provider.create(SPEC, request()));
	value(await provider.connect(ref));
	for (const network of [{ egress: { default: "allow" } }, { egress: { ...RULE.egress, allow: ["app.example.com"] } }, { egress: { ...RULE.egress, deny: [] } }, undefined]) {
		fake.records.get(ref.id).network = network;
		for (const call of [() => provider.connect(ref), () => provider.attach({ id: ref.id }), () => provider.attach({ labels: LABELS }), () => provider.network(ref)]) refused(await call(), "refused", /not handed over.*list of hosts/);
	}
	value(await provider.release(ref, "delete"));
	assert.deepEqual(left(fake), []);
});

test("a browser that does not start leaves nothing, and says why without its secret", async (t) => {
	let secret;
	const starts = [
		[() => ({ exitCode: 1, stdout: `${JSON.stringify({ failed: `Chrome did not answer; ${secret} ${KEY}` })}\n` }), /Chrome did not answer; \[redacted\] \[redacted\]; its sandbox was deleted/],
		[() => ({ exitCode: 127, stderr: "sh: agentrun-browser: not found" }), /exit 127: sh: agentrun-browser: not found; its sandbox was deleted/],
		[() => ({ exitCode: 0, stdout: `${JSON.stringify({ ready: true, port: 9222 })}\n` }), /failed: exit 0.*its sandbox was deleted/],
	];
	for (const [answer, words] of starts) {
		const { fake, provider } = setup(t, { start: ({ settings }) => ((secret = settings.secret), answer()) });
		const context = request();
		const error = refused(await provider.create(SPEC, context), "not_ready", words);
		assert.ok(!error.message.includes(secret) && !error.message.includes(KEY));
		assert.deepEqual(left(fake), []);
		refused(await provider.create(SPEC, context), "exists", /has ended: create with a new request id/);
	}
});

test("a start's long words are cut after its secrets are taken out, so no part of one is left at the cut", async (t) => {
	for (const which of ["relay", "key"]) {
		let hidden;
		for (let before = 200; before < 300; before += 3) {
			const { provider } = setup(t, { start: ({ settings }) => ((hidden = which === "key" ? KEY : settings.secret), { exitCode: 1, stdout: `${JSON.stringify({ failed: `${"x".repeat(before)} ${hidden} ${"y".repeat(400)}` })}\n` }) });
			const { message } = refused(await provider.create(SPEC, request()), "not_ready", /its sandbox was deleted/);
			assert.ok(!message.includes(hidden.slice(0, 6)), `${which} after ${before} characters: ${message}`);
			assert.ok(message.length < 500, "it is still cut");
		}
	}
});

test("a create cut off while the browser starts deletes its sandbox", async (t) => {
	const abort = new AbortController();
	const { fake, provider } = setup(t, { start: () => (abort.abort(), new Promise(() => {})) });
	refused(await provider.create(SPEC, { ...request(), signal: abort.signal }), "aborted", /its sandbox was deleted/);
	assert.deepEqual(left(fake), []);
	refused(await provider.create(SPEC, { ...request(), signal: AbortSignal.abort() }), "aborted", /before Archil was called/);
	assert.equal(fake.named("create").length, 1);
});

test("a create cut off once its browser runs, while the list of others is still read, deletes its sandbox", async (t) => {
	const { fake, provider } = setup(t);
	const abort = new AbortController();
	// The first list is the one before the create; the second never answers.
	fake.vendor.fail("list", { after: 1, hang: true });
	const making = provider.create(SPEC, { ...request(), signal: abort.signal });
	while (fake.started.size === 0) await new Promise((done) => setImmediate(done));
	await new Promise((done) => setTimeout(done, 50));
	abort.abort();
	refused(await making, "aborted", /its sandbox was deleted/);
	assert.deepEqual(left(fake), []);
});

test("a create whose answer is lost finds the sandbox it made by its own attempt, and deletes that one alone", async (t) => {
	const { fake, provider } = setup(t);
	const other = value(await provider.create(SPEC, request()));
	fake.vendor.fail("create", { taken: true });
	refused(await provider.create(SPEC, request()), "vendor", /was released/);
	assert.deepEqual(left(fake).map(({ id }) => id), [other.id]);
	assert.equal(recoveriesInFlight().length, 0);
	fake.vendor.fail("create", { status: 403 });
	refused(await provider.create(SPEC, request()), "denied", /making the browser's sandbox failed/);
	assert.equal(left(fake).length, 1);
});

test("a request made again answers its browser while that lives, in any process, and is refused once it ended", async (t) => {
	const { fake, make, provider } = setup(t);
	const context = request();
	const ref = value(await provider.create(SPEC, context));
	assert.deepEqual(value(await provider.create(SPEC, context)), ref);
	assert.deepEqual(value(await make().create(SPEC, context)), ref);
	refused(await provider.create({ ...SPEC, network: { allow: ["app.example.com"] } }, context), "exists", /with another spec.*network: asked/);
	refused(await make().create({ ...SPEC, labels: { ...LABELS, extra: "1" } }, context), "exists", /with another spec.*label extra/);
	assert.equal(fake.named("create").length, 1);
	value(await provider.release(ref, "delete"));
	refused(await provider.create(SPEC, context), "exists", /has ended: create with a new request id/);
	assert.equal(fake.named("create").length, 1);
});

test("a request whose sandbox another process still starts is refused, and its sandbox left as it is", async (t) => {
	let release;
	const held = new Promise((done) => (release = done));
	const { fake, make, provider } = setup(t, { start: () => held });
	const context = request();
	const first = provider.create(SPEC, context);
	while (left(fake).length === 0 || fake.named("run").length === 0) await new Promise((done) => setImmediate(done));
	refused(await make().create(SPEC, context), "exists", /its create is still under way elsewhere/);
	assert.equal(left(fake).length, 1);
	release({ exitCode: 1, stdout: `${JSON.stringify({ failed: "the test ends it" })}\n` });
	refused(await first, "not_ready", /the test ends it/);
});

test("two processes that made one for the same request at the same moment keep the older", async (t) => {
	const { fake, make, provider } = setup(t);
	const context = request();
	const older = value(await provider.create(SPEC, context));
	// The second process listed before the first one's sandbox was there.
	const hidden = fake.records.get(older.id);
	fake.records.delete(older.id);
	fake.vendor.onCreate = () => fake.records.set(older.id, { ...hidden, createdAt: new Date(Date.now() - 60_000) });
	assert.deepEqual(value(await make().create(SPEC, context)), older);
	assert.deepEqual(left(fake).map(({ id }) => id), [older.id]);
});

test("a second browser of a request that can't be deleted fails its create in words; the request made again answers the older", async (t) => {
	const { fake, make, provider } = setup(t);
	const context = request();
	const older = value(await provider.create(SPEC, context));
	const hidden = fake.records.get(older.id);
	fake.records.delete(older.id);
	fake.vendor.onCreate = () => {
		fake.records.set(older.id, { ...hidden, createdAt: new Date(Date.now() - 60_000) });
		fake.vendor.onCreate = undefined;
	};
	fake.vendor.fail("delete", { status: 500, times: 2 });
	const second = make();
	const { message } = refused(await second.create(SPEC, context), "vendor", /was not deleted .*ends at its deadline/);
	const [mine] = left(fake).filter(({ id }) => id !== older.id);
	assert.ok(message.includes(older.id) && message.includes(mine.id), message);
	assert.deepEqual(value(await second.create(SPEC, context)), older);
	assert.equal(fake.named("create").length, 2);
});

test("attach and list read it back: its list, its deadline and its caller's labels alone; another computer of the account is none of its own", async (t) => {
	const { fake, provider } = setup(t);
	const ref = value(await provider.create(SPEC, request()));
	const foreign = fake.vendor.seed({ name: "computer-0123456789ab", labels: { agentrun: "computer-0123456789ab" } });
	const attached = value(await provider.attach({ id: ref.id }));
	assert.deepEqual({ ...attached, spec: { ...attached.spec, deadline: undefined } }, { ...ref, spec: { image: "chromium", user: "unknown", network: ONLY, kind: "browser", deadline: undefined } });
	assert.deepEqual(value(await provider.attach({ labels: LABELS })), attached);
	const [info, ...more] = value(await provider.list({ "agentrun.run": "r0123456789" }));
	assert.deepEqual(more, []);
	assert.deepEqual([info.ref, info.labels, info.state, info.network, info.deadline], [ref, LABELS, "running", ONLY, attached.spec.deadline]);
	assert.ok(info.createdAt instanceof Date);
	assert.deepEqual(value(await provider.list({ "agentrun.run": "another" })), []);
	refused(await provider.attach({ labels: { "agentrun.run": "another" } }), "not_found", /no running Archil browser has the labels/);
	refused(await provider.attach({ id: foreign.id }), "not_found", /no Archil browser has the id/);
	refused(await provider.release({ id: foreign.id, name: foreign.id }, "delete"), "refused", /no Archil browser's sandbox, so it is left as it is/);
	assert.equal(fake.records.get(foreign.id).status, "running");
	refused(await provider.attach({ id: "../x" }), "invalid", /is not a browser session's id/);
	assert.deepEqual(value(await provider.network(ref)), ONLY);
	assert.deepEqual(value(await provider.network(ref, { allow: ["login.example.net", "app.example.com"] })), ONLY, "the list it has");
	refused(await provider.network(ref, "open"), "refused", /fixed when it is made; it cannot be set to "open"/);
	assert.match(value(await provider.testConnection()).detail, /1 computer of this provider/);
});

test("a browser that ended is gone, while its sandbox runs on or once Archil has none; an address not reached is an error, never gone", async (t) => {
	const { fake, make, provider } = setup(t);
	const ref = value(await provider.create(SPEC, request()));
	const { client } = value(await provider.connect(ref));
	const unreached = make({
		fetch: async (url, init) => {
			throw new TypeError(`fetch failed: ${url} ${JSON.stringify(init.headers)}`);
		},
	});
	const error = refused(await unreached.attach({ id: ref.id }), "vendor", /could not be reached/);
	assert.doesNotMatch(error.message, /archil\.app|port-secret/);
	// Archil no longer takes the token it gave: a new one is made, and the browser answers.
	fake.records.get(ref.id).tokens.clear();
	value(await client.call("ping", {}));
	assert.equal(fake.named("createPortToken").length, 3);
	await fake.crash(ref.id);
	refused(await client.call("ping", {}), "gone", /has ended/);
	refused(await provider.connect(ref), "gone", /no longer answers in its sandbox \(HTTP 502\)/);
	fake.records.get(ref.id).status = "stopped";
	refused(await provider.connect(ref), "gone", /its sandbox is stopped/);
	value(await provider.release(ref, "delete"));
	refused(await provider.connect(ref), "not_found", /no Archil browser has the id/);
	refused(await client.call("ping", {}), "gone", /has ended/);
	value(await provider.release(ref, "delete"));
});

test("release deletes and never stops; a delete Archil refuses is a failure in words", async (t) => {
	const { fake, provider } = setup(t);
	const ref = value(await provider.create(SPEC, request()));
	for (const how of ["stop", "detach"]) refused(await provider.release(ref, how), "refused", /released with "delete"/);
	fake.vendor.fail("delete", { status: 500, times: 2 });
	refused(await provider.release(ref, "delete"), "vendor", /deleting .* failed/);
	assert.equal(left(fake).length, 1);
	value(await provider.release(ref, "delete"));
	assert.deepEqual(left(fake), []);
});

test("the janitor deletes one past its deadline, whatever process made it, and leaves the others", async (t) => {
	const { fake, make, provider } = setup(t);
	const short = value(await provider.create({ ...SPEC, lifetimeMs: 60_000 }, request()));
	const long = value(await provider.create(SPEC, request()));
	const swept = value(await sweep(make(), { now: new Date(Date.now() + 120_000) }));
	assert.deepEqual(swept.deleted, [short.name]);
	assert.deepEqual(left(fake).map(({ id }) => id), [long.id]);
});

/** The conformance CLI's run on the stand-in, as `--provider archil-browser` is run on Archil. */
async function conformance(fake, env = LIVE_ENV) {
	const said = { stdout: "", stderr: "" };
	const sink = (name) => ({ write: (chunk, done) => ((said[name] += chunk), done?.(), true) });
	const { Archil, resolve, fetch } = fake;
	const code = await main(["--provider", "archil-browser", "--json"], { stdout: sink("stdout"), stderr: sink("stderr"), cdp: fake.cdp, providerOptions: { env, Archil, resolve, fetch, sleep: async () => {} } });
	return { code, ...said, report: said.stdout === "" ? undefined : JSON.parse(said.stdout) };
}

test("the browser kind's conformance passes on one browser, whose list is one host, and leaves nothing; its report holds no secret", async (t) => {
	const fake = fakeArchilBrowsers({ keys: [KEY] });
	t.after(() => fake.close());
	const { code, stdout, stderr, report } = await conformance(fake);
	assert.equal(code, 0, `${stdout}\n${stderr}`);
	assert.deepEqual([report.kind, report.core, report.cleanup.left, report.cleanup.errors], ["browser", "pass", [], []]);
	const statuses = Object.fromEntries(report.results.map((one) => [one.id, one.status]));
	for (const id of ["health.hello", "health.declared", "health.no-key-in-errors", "browser.check-refuses", "browser.labels", "browser.cdp", "browser.release"]) assert.equal(statuses[id], "pass", `${id}: ${report.results.find((one) => one.id === id)?.reason}`);
	const [{ settings }, ...more] = fake.started.values();
	assert.deepEqual(more, [], "one browser for the whole run");
	assert.deepEqual(settings.only.map(({ host }) => host), ["example.com"]);
	assert.deepEqual(left(fake), []);
	for (const secret of [settings.secret, "port-secret-", KEY]) assert.ok(!(stdout + stderr).includes(secret));
	const { AGENTRUN_COMPUTER_LIVE_ARCHIL_BROWSER: _, ...off } = LIVE_ENV;
	assert.match((await conformance(fake, off)).stderr, /set AGENTRUN_COMPUTER_LIVE_ARCHIL_BROWSER=1/);
});

test("its options are held to what Archil takes, and no refusal says the key", async () => {
	await assert.rejects(createFrom({ region: REGION }), /options\.apiKey.*required/);
	await assert.rejects(createFrom({ apiKey: KEY, region: "mars" }), (error) => /options\.region/.test(error.message) && !error.message.includes(KEY));
	assert.throws(() => new ArchilBrowserProvider({ apiKey: KEY, region: REGION }), /disk SDK's Archil class/);
});
