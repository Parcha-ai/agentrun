// OpenBase as a browser provider: BrowserbaseProvider in OpenBase's dialect (src/openbase.ts), against the Browserbase
// fake in OpenBase's shape (fakeOpenBase, test/fake-browser.mjs). The shared browser cases run it beside Browserbase and
// Kernel (browser-provider.test.mjs); these are what differ: the server's URL is required and https:, a CDP URL is pinned
// to that server's host, stealth is advancedStealth with no CAPTCHA fields, there is no project or gateway, and every
// failure names OpenBase. No network, no account.
import assert from "node:assert/strict";
import test from "node:test";
import { providerFor, providerIds, providerModule } from "../dist/providers.js";
import { BROWSERBASE_KEY, BROWSERBASE_URL, fakeBrowserbase, fakeOpenBase, OPENBASE_KEY, OPENBASE_URL } from "./fake-browser.mjs";

const { OpenBaseProvider, openbaseDialect } = await import("../dist/openbase.js");
const { BrowserbaseProvider } = await import("../dist/browserbase.js");

let requests = 0;
const newRequest = () => ({ requestId: `openbase-provider-${++requests}` });
const noSleep = async () => {};
const make = (fake, extra = {}) => new OpenBaseProvider({ apiKey: OPENBASE_KEY, apiUrl: OPENBASE_URL, fetch: fake.fetch, sleep: noSleep, ...extra });
const spec = (browser) => ({ image: "chromium", lifetimeMs: 30 * 60_000, network: "open", labels: { "agentrun.run": "run-1" }, ...(browser ? { browser } : {}) });
const value = (result, what) => {
	assert.ok(result.ok, `${what}: ${result.ok ? "" : `${result.error.code}: ${result.error.message}`}`);
	return result.value;
};

test("the registry holds openbase, built from its key and its server's https: URL alone; the conformance side reads COMPUTER_OPENBASE_* only", async () => {
	assert.ok(providerIds.includes("openbase"));
	const provider = await providerFor("openbase", { apiKey: OPENBASE_KEY, apiUrl: OPENBASE_URL });
	assert.equal(provider.id, "openbase");
	await assert.rejects(providerFor("openbase", { apiUrl: OPENBASE_URL }), /options\.apiKey to an OpenBase API key/);
	await assert.rejects(providerFor("openbase", { apiKey: "not-a-secret" }), (error) => /OPENBASE_BASE_URL/.test(error.message) && !/not-a-secret/.test(error.message));
	await assert.rejects(providerFor("openbase", { apiKey: OPENBASE_KEY, apiUrl: "http://openbase.test" }), /https/, "the key never crosses in the clear");
	const conformance = await (await providerModule("openbase")).conformance();
	assert.deepEqual(conformance.ENV, { live: "AGENTRUN_COMPUTER_LIVE_OPENBASE", key: "COMPUTER_OPENBASE_API_KEY", url: "COMPUTER_OPENBASE_API_URL" });
	assert.deepEqual(conformance.settingsFromEnv({ COMPUTER_OPENBASE_API_KEY: "k", COMPUTER_OPENBASE_API_URL: OPENBASE_URL }), { apiKey: "k", apiUrl: OPENBASE_URL });
	assert.throws(() => conformance.settingsFromEnv({ OPENBASE_API_KEY: "not-a-secret", COMPUTER_OPENBASE_API_URL: OPENBASE_URL }), (error) => /COMPUTER_OPENBASE_API_KEY/.test(error.message) && !/not-a-secret/.test(error.message));
	assert.throws(() => conformance.settingsFromEnv({ COMPUTER_OPENBASE_API_KEY: "k" }), /COMPUTER_OPENBASE_API_URL/);
	await assert.rejects(conformance.createProvider({ env: { COMPUTER_OPENBASE_API_KEY: "k", COMPUTER_OPENBASE_API_URL: OPENBASE_URL } }), /AGENTRUN_COMPUTER_LIVE_OPENBASE=1/);
});

test("the dialect pins CDP URLs to the host of the server's own URL", () => {
	assert.deepEqual(openbaseDialect("https://OpenBase.Example.com:8443/base"), {
		id: "openbase",
		name: "OpenBase",
		cdpHost: "openbase.example.com",
		stealth: "advanced",
		settleMs: 5_000,
		isolation: "container",
		gateway: false,
	});
});

test("a CDP URL on the server's host or under it is handed over; one on another host, Browserbase's included, never is", async () => {
	for (const url of ["wss://openbase.test/?signingKey=SECRET-a", "wss://cdp.openbase.test:9443/?signingKey=SECRET-b"]) {
		const fake = fakeOpenBase({ connectUrl: () => url });
		const provider = make(fake);
		const ref = value(await provider.create(spec(), newRequest()), `create, ${url}`);
		assert.equal(value(await provider.connect(ref), "connect").cdp.url, url);
	}
	for (const url of ["wss://connect.browserbase.com/s?signingKey=SECRET-c", "wss://openbase.test.evil.example/?signingKey=SECRET-d", "ws://openbase.test/?signingKey=SECRET-e"]) {
		const fake = fakeOpenBase({ connectUrl: () => url });
		const made = await make(fake).create(spec(), newRequest());
		assert.equal(made.ok, false, `${url} is refused`);
		assert.equal(made.error.vendor, "openbase");
		assert.match(made.error.message, /^OpenBase POST \/v1\/sessions made a session with no CDP URL to hand over: .*wss: on openbase\.test.*the session was released/);
		assert.doesNotMatch(JSON.stringify(made), /SECRET/);
		assert.ok([...fake.sessions.values()].every((s) => s.status !== "RUNNING"), "the session it made is released");
	}
});

test("stealth is advancedStealth: no verified and no solveCaptchas, which OpenBase refuses; Browserbase's dialect still asks for both", async () => {
	const fake = fakeOpenBase();
	const provider = make(fake);
	value(await provider.create(spec({ stealth: true, viewport: { width: 1280, height: 800 } }), newRequest()), "a stealth session");
	value(await provider.create(spec({ viewport: { width: 1280, height: 800 } }), newRequest()), "a plain session");
	const [stealthy, plain] = fake.only("POST", "/v1/sessions").map((call) => call.body.browserSettings);
	assert.deepEqual(stealthy, { viewport: { width: 1280, height: 800 }, advancedStealth: true });
	assert.deepEqual(plain, { viewport: { width: 1280, height: 800 } });
	const bbFake = fakeBrowserbase();
	const bb = new BrowserbaseProvider({ apiKey: BROWSERBASE_KEY, apiUrl: BROWSERBASE_URL, fetch: bbFake.fetch, sleep: noSleep });
	value(await bb.create(spec({ stealth: true }), newRequest()), "a Browserbase stealth session");
	assert.deepEqual(bbFake.only("POST", "/v1/sessions")[0].body.browserSettings, { solveCaptchas: true, verified: true });
});

test("no project and no gateway: projectId and the BROWSERBASE_* variables are never read, and no call names a project", async () => {
	const fake = fakeOpenBase();
	const provider = make(fake, { projectId: "proj_other", env: { BROWSERBASE_BASE_URL: "https://gateway.example", BROWSERBASE_CONNECT_BASE_URL: "wss://gateway.example/ws" } });
	const ref = value(await provider.create(spec(), newRequest()), "create");
	assert.equal(value(await provider.connect(ref), "connect").cdp.url, `wss://openbase.test/?signingKey=SECRET-${ref.id}`, "the session's own URL, on no gateway");
	value(await provider.profiles.create(), "a context");
	value(await provider.release(ref, "delete"), "release");
	for (const call of fake.calls) assert.equal(call.body?.projectId, undefined, `${call.method} ${call.path} names no project`);
});

test("the live view, profiles, downloads and the session's record work as Browserbase's do; proxy bytes the answer leaves out read null", async () => {
	const fake = fakeOpenBase({ downloads: { sess_1: [{ id: "dl_1", filename: "report.pdf", size: 4, createdAt: "2026-12-06T12:00:00.000Z", bytes: Buffer.from("%PDF") }] } });
	const provider = make(fake);
	const ref = value(await provider.create(spec(), newRequest()), "create");
	const stream = value(await provider.stream(ref), "stream");
	assert.equal(stream.url, `https://openbase.test/live/${ref.id}?token=SECRET-live-${ref.id}`);
	const pointer = value(await provider.profiles.create(), "profiles.create");
	value(await provider.profiles.remove(pointer), "profiles.remove");
	assert.deepEqual(value(await provider.downloads.list(ref), "downloads.list"), [{ name: "report.pdf", sizeBytes: 4, modifiedAt: "2026-12-06T12:00:00.000Z" }]);
	value(await provider.release(ref, "delete"), "release");
	const usage = value(await provider.sessionUsage(ref), "sessionUsage");
	assert.equal(usage.proxyBytes, null);
	assert.equal(typeof usage.endedAt, "string");
});

test("every failure names OpenBase and the openbase provider, never Browserbase, and never the key", async () => {
	const fake = fakeOpenBase();
	const wrongKey = make(fake, { apiKey: "not-a-secret" });
	const failed = await wrongKey.create(spec(), newRequest());
	assert.equal(failed.ok, false);
	assert.equal(failed.error.code, "denied");
	assert.match(failed.error.message, /^OpenBase GET \/v1\/sessions/);
	const tested = await wrongKey.testConnection();
	assert.equal(tested.error.code, "unauthorized");
	const provider = make(fake);
	const missing = await provider.attach({ id: "sess_404" });
	assert.equal(missing.error.message, "no OpenBase session has the id sess_404");
	const refused = await provider.network({ id: "sess_1", name: "sess_1" }, "none");
	assert.match(refused.error.message, /^an OpenBase browser's network is open/);
	const words = JSON.stringify([failed, tested, missing, refused]);
	assert.doesNotMatch(words, /Browserbase|not-a-secret/);
	assert.match(value(await provider.testConnection(), "testConnection").detail, /^OpenBase answered: 0 running sessions/);
});
