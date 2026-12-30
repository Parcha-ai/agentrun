// A run whose launch lists the hosts its browser may reach (RunLaunch.browserOnly, src/listed-browser.ts): every claim of
// it opens the one browser whose provider holds it to that list, or none, and says why. The list is the runner's, read from
// the launch, never the run's process's; no vendor of the tool plane is opened or has its key read. The provider is the
// real one (archil-browser) over its own tests' stand-in for the vendor. Every key here is fake; no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PROVIDERS } from "@parcha/agentrun-computer";
import { ArchilBrowserProvider } from "../../computer/dist/archil-browser.js";
import { fakeArchilBrowsers } from "../../computer/test/fake-archil-browser.mjs";
import { KEY, REGION } from "../../computer/test/fake-archil-sandbox.mjs";
import { storeOn } from "./store-helpers.mjs";
import { follow, serve, withEnv } from "./support.mjs";

const { browserPrice } = await import("../dist/browser-cost.js");
const { claimBrowserProvider, resetBrowserComputerHoldings } = await import("../dist/browser-computer.js");
const { COMPUTE_LIST_PRICES } = await import("../dist/compute-cost.js");
const { LISTED_BROWSER, listedPictures } = await import("../dist/listed-browser.js");
const { launchBody, readLaunchBody } = await import("../dist/run-launch.js");
const { refuseUnlisted } = await import("../dist/runner/harness-loops.js");
const { planeBrowsersOn } = await import("../dist/runner/plane-browser.js");
const { heldFor } = await import("../dist/runner/run-child-host.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { putSealedKey } = await import("../dist/server-keys.js");
const { TOOLS } = await import("../dist/tools.js");
const { serverIdOf } = await import("../dist/workspace/agent-computer.js");
const { runEndComputers } = await import("../dist/workspace/run-end-computers.js");

const IMAGE = "ghcr.io/parcha-ai/agentrun-browser:0123456789ab";
const ONLY = ["app.example.com", "login.example.net"];
const CLAIM = { runId: "run-1", epoch: 1, server: "0123456789ab", startedAt: 1_764_547_200_000 };
const SPEC = { tag: "ar-run-1-1", maxLifetimeS: 600, idleTimeoutS: 180, proxies: false, verified: false, captcha: false, viewport: { width: 1280, height: 720 }, navigation: { allow: ONLY }, metadata: { run: "run-1", label: "run" } };
const SEAL_KEY = Buffer.alloc(32, 9);
// Dummy values, built so the source scan reads no literal credential.
const canary = (label) => `not-a-secret-canary-${label}-0123456789`;
const VENDOR_KEYS = { BROWSERBASE_API_KEY: canary("bb"), BROWSERBASE_PROJECT_ID: canary("bb-project"), KERNEL_API_KEY: canary("kernel") };
const signal = () => new AbortController().signal;
/** What a rejected call was refused with, as its words. */
const words = async (promise) => {
  try {
    await promise;
  } catch (error) {
    return error.failure?.message ?? error.message;
  }
  assert.fail("it was not refused");
};

/** The provider over a stand-in account, and the runner's browsers for a claim whose launch lists `hosts`. */
function world(t, { hosts = ONLY, make, keys = {} } = {}) {
  const fake = fakeArchilBrowsers();
  t.after(() => fake.close());
  t.after(resetBrowserComputerHoldings);
  const provider = new ArchilBrowserProvider({ apiKey: KEY, region: REGION, Archil: fake.Archil, image: IMAGE, resolve: fake.resolve, fetch: fake.fetch, sleep: async () => {}, confirm: { polls: 2, intervalMs: 1 } });
  const planes = planeBrowsersOn(keys, {}, CLAIM, { listed: { hosts, provider: make ?? (async (hold) => (hold([KEY]), provider)) } });
  return { fake, provider, planes };
}
const running = (fake) => [...fake.records.values()].filter(({ status }) => status === "running");

test("a launch keeps the list, and one that can't be read makes the launch unreadable: never a run whose browser reaches everything", () => {
  const launch = { input: { content: "Browse." }, title: "Browse", place: { mode: "runner" } };
  const body = JSON.parse(JSON.stringify(launchBody({ ...launch, browserOnly: ONLY })));
  assert.deepEqual(body.browser_only, ONLY);
  assert.deepEqual(readLaunchBody(body).browserOnly, ONLY);
  assert.equal("browserOnly" in readLaunchBody(JSON.parse(JSON.stringify(launchBody(launch)))), false, "a run with no list has none");
  const host = (n) => `h${n}.example.com`;
  assert.equal(readLaunchBody({ ...body, browser_only: Array.from({ length: 64 }, (_, n) => host(n)) }).browserOnly.length, 64);
  for (const unread of [null, [], "app.example.com", { hosts: ONLY }, [...ONLY, 7], [""], Array.from({ length: 65 }, (_, n) => host(n))]) {
    assert.equal(readLaunchBody({ ...body, browser_only: unread }), undefined, JSON.stringify(unread)?.slice(0, 60));
  }
});

test("a run with a list opens the one browser whose network is a list, with that list, labelled as the run's, and can end it", async (t) => {
  const { fake, planes } = world(t);
  assert.deepEqual(planes.only, { provider: LISTED_BROWSER, hosts: ONLY });
  assert.deepEqual(PROVIDERS.find(({ id }) => id === LISTED_BROWSER).network, ["allow"], "a browser that is never open");
  const provider = claimBrowserProvider(await planes.open(LISTED_BROWSER));
  assert.equal(provider.caps.navigationAllow, true, "custody may ask it for a list");
  const ref = await provider.create(SPEC, signal());
  const [[, sent]] = fake.named("create");
  assert.deepEqual(sent.network.egress.default, "deny");
  assert.deepEqual(sent.network.egress.allow, ONLY);
  assert.deepEqual(fake.started.get(ref.id).settings.only.map(({ host }) => host), ONLY, "the browser's own proxy has the same list");
  assert.deepEqual((await provider.findByTag(SPEC.tag)).map(({ id, tag }) => ({ id, tag })), [ref]);
  assert.equal(await provider.status(ref), "running");
  await provider.release(ref);
  assert.deepEqual(running(fake), []);
});

test("nothing but that list is opened, whatever the run's process asks: another list, no list, or another vendor", async (t) => {
  const { fake, planes } = world(t, { keys: VENDOR_KEYS });
  for (const vendor of ["browserbase", "kernel", "local-chrome", "archil", "constructor", undefined]) assert.match(await words(planes.open(vendor)), /is not a browser vendor/, String(vendor));
  const provider = claimBrowserProvider(await planes.open(LISTED_BROWSER));
  for (const navigation of [undefined, {}, { allow: [] }, { allow: [...ONLY, "evil.example"] }, { allow: [ONLY[0]] }, { allow: [ONLY[0], ONLY[0]] }]) {
    assert.match(await words(provider.create({ ...SPEC, navigation }, signal())), /was asked for another list\. No session was started/, JSON.stringify(navigation));
  }
  assert.deepEqual(fake.named("create"), []);
  const ref = await provider.create({ ...SPEC, navigation: { allow: [...ONLY].reverse() } }, signal());
  assert.equal(running(fake).length, 1, "the same hosts in another order are the same list");
  await provider.release(ref);
});

test("a browser that ends by itself reads as gone, and the next one the run opens has the same list", async (t) => {
  const { fake, planes } = world(t);
  const provider = claimBrowserProvider(await planes.open(LISTED_BROWSER));
  const first = await provider.create(SPEC, signal());
  await fake.crash(first.id);
  assert.equal(await provider.status(first), "gone");
  const second = await provider.create({ ...SPEC, tag: "ar-run-1-2" }, signal());
  assert.notEqual(second.id, first.id);
  assert.deepEqual(fake.started.get(second.id).settings.only.map(({ host }) => host), ONLY);
  await provider.release(first);
  await provider.release(second);
  assert.deepEqual(running(fake), []);
});

test("a provider that can't hold a browser to a list opens none for a run with one", async (t) => {
  const { BROWSERBASE_KEY, BROWSERBASE_URL, fakeBrowserbase } = await import("../../computer/test/fake-browser.mjs");
  const { BrowserbaseProvider } = await import("@parcha/agentrun-computer/browserbase");
  const fake = fakeBrowserbase();
  const { planes } = world(t, { make: async () => new BrowserbaseProvider({ apiKey: BROWSERBASE_KEY, apiUrl: BROWSERBASE_URL, fetch: fake.fetch, sleep: async () => {} }) });
  assert.match(await words(planes.open(LISTED_BROWSER)), /the browserbase provider does not hold a browser to a list of hosts/);
  assert.deepEqual(fake.only("POST", "/v1/sessions"), []);
});

test("the account's key is cut from what a run's process is told, from the moment it is read", async (t) => {
  const { planes } = world(t, { make: async (hold) => (hold([KEY]), Promise.reject(new Error(`the vendor refused ${KEY}`))) });
  const said = await words(planes.open(LISTED_BROWSER));
  assert.match(said, /the vendor refused/);
  assert.ok(!said.includes(KEY), said);
});

/** The runner's side of a claim whose launch lists ONLY, over a store that holds every vendor's key. */
async function runnerSide(t, { only = ONLY, env = {}, launch = {} } = {}) {
  const { store } = await storeOn(t);
  const reads = [];
  for (const [name, value] of Object.entries(VENDOR_KEYS)) await putSealedKey(store, SEAL_KEY, name, value);
  const sealedKeys = new Proxy(store.sealedKeys, { get: (target, key) => (key === "get" ? (name, ...rest) => (reads.push(name), target.get(name, ...rest)) : typeof target[key] === "function" ? target[key].bind(target) : target[key]) });
  const watched = new Proxy(store, { get: (target, key) => (key === "sealedKeys" ? sealedKeys : typeof target[key] === "function" ? target[key].bind(target) : target[key]) });
  const body = { instructions: "Browse.", tools: ["browser"] };
  await store.agents.create({ id: "agent", name: "agent" }, { id: "rev", kind: "agentic", body });
  const kept = { input: { content: "Browse." }, title: "Browse", place: { mode: "runner" }, ...(only ? { browserOnly: only } : {}), ...launch };
  await store.runs.create({ id: "run", agentId: "agent", revisionId: "rev" }, { body: launchBody(kept) });
  const claim = await store.claim("run", "runner-1", { leaseMs: 60_000 });
  const { held: side } = heldFor({ store: watched, sealKey: SEAL_KEY, env, data: "/nonexistent-data" }, { claim, run: await store.runs.get("run"), launch: kept, revision: { kind: "agentic", body }, claimed: {} }, heldRedactor((text) => text), () => {});
  return { store, claim, side, reads };
}

test("a run's own process is told the list and holds no key: on a server with no account for that browser every open is refused in words, no vendor's key is read, and it gets no saved sign-in", async (t) => {
  const { side, reads } = await runnerSide(t, { env: VENDOR_KEYS });
  const planes = await side.planeBrowsers();
  assert.deepEqual(planes.only, { provider: LISTED_BROWSER, hosts: ONLY });
  assert.deepEqual(planes.held, { browserbase: false, kernel: false });
  assert.deepEqual(Object.keys(planes).sort(), ["held", "only", "open"]);
  assert.match(await words(planes.open(LISTED_BROWSER)), /^The browser does not run here: this run's browser reaches only the hosts it lists, and the one that can be held to them is not set up here: .*ARCHIL_API_KEY/);
  assert.match(await words(planes.open("browserbase")), /"browserbase" is not a browser vendor/);
  assert.equal(await side.runSignIn("browserbase"), undefined);
  assert.deepEqual(reads.filter((name) => Object.hasOwn(VENDOR_KEYS, name)), []);
});

/** The browser tool bound for a run on a runner, and what a call of its first tool is refused with. */
async function bound(t, { browserOnly = ONLY, harness = "pi", ...given } = {}) {
  const { store, dir } = await storeOn(t);
  const host = { where: { root: dir, work: dir, ref: { id: "run" } }, env: {}, redact: heldRedactor((text) => text), install: () => {}, onConversation: () => {}, beforeResume: () => {}, beforeRelease: () => {}, store, ...(browserOnly ? { browserOnly } : {}), harness, ...given };
  return TOOLS.browser.bind(host);
}

test("the browser tool of a run with a list asks the runner for that browser alone; with none to ask, or an agent whose own computer is a browser, nothing is opened", async (t) => {
  const opened = [];
  const open = async (vendor) => (opened.push(vendor), Promise.reject(new Error("not in this test")));
  await bound(t, { planeBrowsers: { only: { provider: LISTED_BROWSER, hosts: ONLY }, held: { browserbase: true, kernel: true }, open } });
  assert.deepEqual(opened, [LISTED_BROWSER], "never the plane's vendor, whose keys are held");
  // A runner that gave it no listed browser (an older one), one whose agent brings its own, and none at all.
  const own = { provider: "browserbase", maxLifetimeS: 600, features: {}, open: async () => assert.fail("opened its own"), find: async () => [], running: async () => true, cdp: async () => ({ url: "ws://127.0.0.1:9/" }), close: async () => {} };
  await bound(t, { planeBrowsers: { held: { browserbase: true, kernel: true }, open } });
  await bound(t, { browserComputer: own, planeBrowsers: { only: { provider: LISTED_BROWSER, hosts: ONLY }, held: {}, open } });
  await bound(t, {});
  assert.deepEqual(opened, [LISTED_BROWSER]);
});

test("a picture of that browser goes to the one harness known to pass it on unread, held to 1280x720; every other harness is told why it gets none", () => {
  const { maxWidthPx, maxHeightPx, maxBytes } = listedPictures("claude-agent");
  assert.deepEqual([maxWidthPx, maxHeightPx], [1280, 720]);
  assert.ok(maxBytes > 0 && maxBytes <= 2_000_000);
  for (const harness of ["codex", "pi", "opencode", "a-later-harness", undefined]) assert.match(listedPictures(harness).refused, /reaches only the hosts its run lists.* not opened on this harness/, String(harness));
});

test("its time costs what a sandbox of its size does at the vendor's rates, by the second", () => {
  const { vcpu, memory } = COMPUTE_LIST_PRICES.archil;
  assert.deepEqual(browserPrice(LISTED_BROWSER, {}), { usdPerHour: Math.round((vcpu * 1 + memory * 2) * 1e6) / 1e6, minimumS: 0 });
  assert.equal(browserPrice("no-such-browser", {}).usdPerHour, null, "a provider with no price has none");
});

test("a run's end deletes what its claims left of that browser, and asks no other vendor", async (t) => {
  const { fake, provider } = world(t);
  const { store, claim } = await runnerSide(t);
  const startedAt = (await store.runs.get("run")).startedAt;
  const planes = planeBrowsersOn({}, {}, { runId: "run", epoch: claim.epoch, server: await serverIdOf(store), startedAt }, { listed: { hosts: ONLY, provider: async () => provider } });
  await claimBrowserProvider(await planes.open(LISTED_BROWSER)).create(SPEC, signal());
  assert.equal(running(fake).length, 1);
  const said = [];
  const vendors = [];
  const end = runEndComputers({ store, computers: { kinds: { PROVIDERS: [] }, providers: {} }, log: (line) => said.push(line), env: { ...VENDOR_KEYS }, sealKey: SEAL_KEY, planeVendor: async (vendor) => (vendors.push(vendor), assert.fail(vendor)), listedBrowser: async (_deps, hold) => (hold([KEY]), provider) });
  await end({ runId: "run", epoch: claim.epoch, startedAt });
  assert.deepEqual(running(fake), [], said.join(" | "));
  assert.deepEqual(vendors, []);
  assert.equal(said.length, 1);
  assert.match(said[0], /^run run is over: let go of the browser session its claims left on archil-browser, /);
});

/** The names a server's set-up for that browser is read from, none of them set. */
const SETUP = ["ARCHIL_API_KEY", "AGENTRUN_ARCHIL_REGION", "AGENTRUN_ARCHIL_S3_URL"];

for (const childRuns of [false, true]) test(`on a server where nothing can hold a browser to a list, a run with one fails before it starts, in words that say so${childRuns ? ", its process never made" : ""}; the same run with no list runs`, { timeout: 120_000 }, async (t) => {
  withEnv(t, {}, SETUP);
  const { api, store } = await serve(t, childRuns ? { childRuns } : {});
  assert.equal((await api("POST", "/agents", { definition: { id: "plain", name: "plain", instructions: "Answer.", tools: ["read"] } })).status, 201);
  const started = await api("POST", "/agents/plain/runs", { input: { content: "Say hello." } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  await follow(api, started.body.run_id, ["completed"]);
  const { revisionId } = await store.runs.get(started.body.run_id);
  const { body } = await store.runs.launch(started.body.run_id);
  const id = "01a2c400-0000-7000-8000-000000000001";
  await store.runs.create({ id, agentId: "plain", revisionId }, { body: { ...body, browser_only: ONLY } });
  await follow(api, id, ["failed"]);
  const run = (await api("GET", `/runs/${id}`)).body;
  assert.match(run.error.message, /^This run did not run\. Its browser may reach only the hosts it lists, and the one that can be held to them is not set up here: .*ARCHIL_API_KEY/);
  assert.equal(run.result?.final_answer, undefined);
  assert.equal(run.usage?.model_requests ?? 0, 0, JSON.stringify(run.usage));
});

test("a run with a list is refused at its claim where its browser can't be given, whatever kept it from being: no account, a computer with a browser of its own, a run with no tools of the server's, a start that gave it no browser; one that can have it is let through", async (t) => {
  const { store } = await storeOn(t);
  const revise = async (id, kind, body) => {
    await store.agents.create({ id: `agent-${id}`, name: id }, { id: `rev-${id}`, kind, body });
    await store.runs.create({ id, agentId: `agent-${id}`, revisionId: `rev-${id}` }, { body: {} });
  };
  await revise("plain", "agentic", { instructions: "Browse.", tools: ["browser"] });
  for (const kind of ["browser", "desktop", "phone", "sandbox"]) await revise(kind, "agentic", { instructions: "Browse.", tools: ["browser"], computer: { kind, provider: "sample" } });
  await revise("workflow", "workflow", { workflow: {}, skills: {}, tools: [] });
  await revise("reader", "agentic", { instructions: "Read.", tools: ["read"] });
  const launch = { input: { content: "Browse." }, title: "Browse", place: { mode: "runner" }, browserOnly: ONLY };
  const set = { ARCHIL_API_KEY: KEY, AGENTRUN_ARCHIL_REGION: REGION };
  const refusal = (id, given = {}, env = set) => refuseUnlisted({ store, sealKey: SEAL_KEY, env }, { ...launch, ...given }, id).then(() => undefined, (error) => (assert.equal(error.name, "ClaimRefused"), error.message));

  assert.equal(await refusal("plain"), undefined);
  assert.equal(await refusal("sandbox"), undefined);
  assert.equal(await refusal("plain", { browserOnly: undefined }, {}), undefined, "a run with no list is never asked");
  assert.match(await refusal("plain", {}, {}), /is not set up here: .*ARCHIL_API_KEY/);
  assert.match(await refusal("plain", {}, { ARCHIL_API_KEY: KEY }), /is not set up here/, "a key with no region");
  for (const kind of ["browser", "desktop", "phone"]) assert.match(await refusal(kind), new RegExp(`its agent's own computer is a ${kind}, whose browser can't be held to them`));
  for (const [id, given] of [["workflow", {}], ["plain", { sdk: {} }], ["plain", { native: {} }], ["plain", { cli_learning: {} }], ["plain", { mediaProgram: "video" }], ["plain", { pane: "claude" }]]) assert.match(await refusal(id, given), /a run of this kind opens no browser/);

  // The browser is a tool its start gives it: by its agent's own word, or by default.
  assert.equal(await refusal("reader", { defaultTools: ["browser"] }), undefined);
  const leftOut = { toolsLeftOut: [{ tool: "browser", why: "browser is on by default, and this run has none: no key for it" }] };
  assert.match(await refusal("reader", leftOut), /^This run did not run\. Its browser may reach only the hosts it lists, and it was started without one: browser is on by default, and this run has none: no key for it\.$/);
  assert.match(await refusal("plain", leftOut), /it was started without one: .*no key for it/, "one its agent names, left out at its start");
  assert.match(await refusal("reader"), /it was started without one: its agent's tools name no browser\.$/);
  // A replay and an audit's shadow have their agent's own tools alone, listed or not: with no browser they reach nothing.
  for (const given of [{ replay: { of: "plain" } }, { audit: { of: "plain" } }]) assert.equal(await refusal("reader", given), undefined, Object.keys(given)[0]);
});
