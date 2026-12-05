// A run's browser sessions under capacity (capacity-slots.ts): a vendor's 429 on a session's create (POST /v1/sessions)
// is asked once more about 5 s later, and a second 429 is answered in capacity words, retryable, with no session made;
// past the run's account's browser limit (its launch's `capacity.browsers`) an open is refused in capacity words before
// the vendor is asked, and a close, or the vendor's own end of a session the browser tool finds gone, frees its slot. The
// API document names the code that refusal carries. Checked through the seams the runner uses: Browserbase's own provider
// over a stub of its API on this process's fetch (no network), the claim's browser (claimBrowser, planeBrowser), the
// plane's browsers (planeBrowsersOn) and the browser tool's adapter (claimBrowserProvider). Every key is fake.
import assert from "node:assert/strict";
import { test } from "node:test";
import { storeOn, queued } from "./store-helpers.mjs";

const { planeComputer, planeBrowser, claimBrowserProvider } = await import("../dist/browser-computer.js");
const { claimBrowser, browserSlotsOf, BROWSER_LIMIT_RETRY_MS } = await import("../dist/workspace/computer-for-claim.js");
const { planeBrowsersOn } = await import("../dist/runner/plane-browser.js");
const { launchBody } = await import("../dist/run-launch.js");
const { BROWSER_CAPACITY_WORDS, BROWSER_SLOTS_WORDS, browserSlotPrefix, runBrowserPrefix, slottedBrowser } = await import("../dist/capacity-slots.js");
const { openapiDocument } = await import("../dist/openapi.js");
const { BrowserFailureError } = await import("@parcha/pi-browser");

const fake = (label) => `not-a-secret-canary-${label}-0123456789`;
const KEYS = { BROWSERBASE_API_KEY: fake("bb"), BROWSERBASE_PROJECT_ID: fake("bb-project") };
const RUN = { runId: "run-1", epoch: 1 };
const SPEC = { tag: "ar-run-1-1", maxLifetimeS: 1800, idleTimeoutS: 180, proxies: false, verified: false, captcha: false, viewport: { width: 1288, height: 711 }, metadata: { run: "run-1", label: "run" } };

/** Browserbase's sessions API on this process's fetch: POST /v1/sessions answers each of `answers` in turn (a status),
 *  201 with a new session past them. Every create is kept, with when it came. */
function browserbase(t, answers = []) {
  const creates = [];
  const sessions = new Map();
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const { hostname, pathname } = new URL(String(url));
    const method = init.method ?? "GET";
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (hostname !== "api.browserbase.com") throw new Error(`no network in this test: ${hostname}`);
    if (method === "POST" && pathname === "/v1/sessions") {
      creates.push(Date.now());
      const status = answers[creates.length - 1];
      if (status !== undefined && status !== 201) return json(status, { message: "Too many concurrent sessions" });
      const id = `sess-${sessions.size + 1}`;
      const sent = JSON.parse(String(init.body));
      sessions.set(id, { id, status: "RUNNING", connectUrl: `wss://connect.browserbase.com/?signingKey=signed-${id}`, userMetadata: sent.userMetadata ?? {}, createdAt: new Date().toISOString(), startedAt: new Date().toISOString(), endedAt: null, proxyBytes: 0 });
      return json(201, sessions.get(id));
    }
    if (method === "GET" && pathname === "/v1/sessions") return json(200, [...sessions.values()].filter((one) => one.status === "RUNNING"));
    const one = /^\/v1\/sessions\/([^/]+)$/.exec(pathname);
    if (one && sessions.has(one[1])) {
      if (method === "POST") sessions.get(one[1]).status = "COMPLETED";
      return json(200, sessions.get(one[1]));
    }
    return json(404, { message: "Not found" });
  };
  t.after(() => (globalThis.fetch = real));
  return { creates, sessions };
}

test("Browserbase answers a create 429, then 201: the session opens on the second ask, about 5 s after the first", { timeout: 30_000 }, async (t) => {
  const vendor = browserbase(t, [429, 201]);
  const browser = planeBrowser(await planeComputer("browserbase", KEYS), RUN);
  const id = await browser.open("s1", 600);
  assert.equal(id, "sess-1");
  assert.equal(vendor.creates.length, 2, "asked twice");
  const gap = vendor.creates[1] - vendor.creates[0];
  assert.equal(BROWSER_LIMIT_RETRY_MS, 5_000);
  assert.ok(gap >= 4_900 && gap < 9_000, `the second ask came ${gap} ms after the first`);
});

test("Browserbase answers a create 429 twice: no session, and the browser tool is answered in capacity words, retryable", { timeout: 30_000 }, async (t) => {
  const vendor = browserbase(t, [429, 429, 201]);
  const tool = claimBrowserProvider(planeBrowser(await planeComputer("browserbase", KEYS), RUN));
  const refused = await tool.create(SPEC, new AbortController().signal).then(() => assert.fail("opened"), (error) => error);
  assert.ok(refused instanceof BrowserFailureError, String(refused));
  assert.equal(refused.failure.code, "rate_limited");
  assert.equal(refused.failure.retryable, true);
  assert.equal(refused.failure.effect, "none");
  assert.equal(refused.failure.message, BROWSER_CAPACITY_WORDS);
  assert.ok(!refused.failure.message.includes("Too many"), "the vendor's own words are not passed on");
  assert.equal(vendor.creates.length, 2, "two tries, then no more");
  assert.equal(vendor.sessions.size, 0, "nothing made");
});

/** A browser computer provider stand-in that makes a session per create (answers: each create's error code in turn, then
 *  sessions); every create kept. */
function stand(answers = []) {
  const creates = [];
  const browsers = new Map();
  const provider = {
    id: "stand",
    version: "0",
    capabilities: () => ({ kind: "browser", lifetime: "vendor", network: ["open"], isolation: "vm", os: "linux", daemon: "none", groups: ["cdp"], maxLifetimeMs: 3_600_000, release: ["delete"], browser: { timeout: "wall-clock" } }),
    check: () => [],
    async create(spec) {
      creates.push(spec.labels);
      const code = answers[creates.length - 1];
      if (code) return { ok: false, error: { code, message: `the vendor said ${code}` } };
      const id = `b${browsers.size + 1}`;
      browsers.set(id, { labels: spec.labels, running: true });
      return { ok: true, value: { id, name: id } };
    },
    async list(labels) {
      return { ok: true, value: [...browsers].filter(([, b]) => b.running && Object.entries(labels).every(([key, value]) => b.labels[key] === value)).map(([id, b]) => ({ ref: { id, name: id }, labels: b.labels, state: "running" })) };
    },
    async release(ref) {
      const found = browsers.get(ref.id);
      if (found) found.running = false;
      return { ok: true, value: undefined };
    },
    // What claimBrowser's running asks: a session the vendor no longer runs is not_found.
    async attach(ref) {
      return browsers.get(ref.id)?.running ? { ok: true, value: { ref } } : { ok: false, error: { code: "not_found", message: "no such session" } };
    },
  };
  return { provider, creates, browsers };
}

const SPEC_OF = { image: "browser", lifetimeMs: 3_600_000, network: "open", labels: {} };

test("the wait between the two asks is the claim's own: a stop while it waits ends the open, with nothing asked again", async () => {
  const { provider, creates } = stand(["limit"]);
  const stop = new AbortController();
  const { browser } = claimBrowser(provider, SPEC_OF, { sleep: async (ms, signal) => { assert.equal(ms, BROWSER_LIMIT_RETRY_MS); stop.abort(new Error("stopped")); signal.throwIfAborted(); } });
  await assert.rejects(browser.open("s1", 600, undefined, stop.signal), /stopped/);
  assert.equal(creates.length, 1);
});

test("a refusal that is not the vendor's capacity is not asked again: it fails at once as before", async () => {
  const { provider, creates } = stand(["denied"]);
  let slept = 0;
  const { browser } = claimBrowser(provider, SPEC_OF, { sleep: async () => void slept++ });
  await assert.rejects(browser.open("s1", 600), (error) => error.code === "denied");
  assert.equal(creates.length, 1);
  assert.equal(slept, 0);
});

test("a create that opens at once waits for nothing", async () => {
  const { provider, creates } = stand([]);
  let slept = 0;
  const { browser } = claimBrowser(provider, SPEC_OF, { sleep: async () => void slept++ });
  assert.equal(await browser.open("s1", 600), "b1");
  assert.equal(creates.length, 1);
  assert.equal(slept, 0);
});

/** run-1 and run-2 of workspace acme on a store, claimed, their launches naming `capacity`. */
async function capped(t, capacity) {
  const { store, clock } = await storeOn(t, { clock: { now: Date.now() } });
  await queued(store, "seed");
  for (const runId of ["run-1", "run-2"]) {
    await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1", workspace: "acme" }, { body: launchBody({ input: {}, title: "t", place: { mode: "runner" }, capacity }) });
    await store.claim(runId, "runner-a", { leaseMs: 600_000 });
  }
  return { store, clock };
}

test("past its account's browsers, an open is refused in capacity words before the vendor is asked; the close of a session frees its slot", async (t) => {
  const { store } = await capped(t, { computers: 5, browsers: 1 });
  const first = stand([]);
  const second = stand([]);
  const one = slottedBrowser(claimBrowser(first.provider, SPEC_OF).browser, browserSlotsOf(store, "run-1"));
  const two = claimBrowserProvider(slottedBrowser(claimBrowser(second.provider, SPEC_OF).browser, browserSlotsOf(store, "run-2")));
  const id = await one.open("s1", 600);
  const refused = await two.create(SPEC, new AbortController().signal).then(() => assert.fail("opened"), (error) => error);
  assert.ok(refused instanceof BrowserFailureError, String(refused));
  assert.equal(refused.failure.code, "rate_limited");
  assert.equal(refused.failure.retryable, true);
  assert.equal(refused.failure.message, BROWSER_SLOTS_WORDS);
  assert.equal(second.creates.length, 0, "the vendor was never asked");
  await one.close(id);
  assert.ok((await two.create(SPEC, new AbortController().signal)).id, "the first closed, the second opens");
  assert.equal(second.creates.length, 1);
});

test("a session its vendor ended itself (its lifetime run out, no close sent) frees its slots once the browser tool finds it gone, so the run's next session opens", async (t) => {
  const { store } = await capped(t, { browsers: 1, browsersPerRun: 1 });
  const vendor = stand([]);
  const tool = claimBrowserProvider(slottedBrowser(claimBrowser(vendor.provider, SPEC_OF).browser, browserSlotsOf(store, "run-1")));
  const signal = new AbortController().signal;
  const slots = async () => (await store.settings.all({ prefix: "capacity:" })).map((row) => row.key).sort();
  const first = await tool.create(SPEC, signal);
  const second = { ...SPEC, tag: "ar-run-1-2" };
  assert.equal(await tool.status(first), "running");
  await assert.rejects(tool.create(second, signal), (error) => error.failure?.code === "rate_limited", "while it runs, it holds the run's one browser");
  // Its vendor ends it: the run's claim sends no close for it.
  vendor.browsers.get(first.id).running = false;
  // What the browser tool reads before it records the session released and opens its next under a new tag (pi-browser's
  // markEnded).
  assert.equal(await tool.status(first), "gone");
  assert.deepEqual(await slots(), [], "its slots went with it");
  const next = await tool.create(second, signal);
  assert.notEqual(next.id, first.id);
  assert.equal(vendor.creates.length, 2);
  assert.deepEqual(await slots(), [`${browserSlotPrefix("acme")}run-1:ar-run-1-2`, `${runBrowserPrefix("run-1")}ar-run-1-2`].sort(), "the next session holds them now");
});

test("the API document names the code the browser tool answers past an account's browsers", async (t) => {
  const { store } = await capped(t, { browsers: 1 });
  const tool = (runId) => claimBrowserProvider(slottedBrowser(claimBrowser(stand([]).provider, SPEC_OF).browser, browserSlotsOf(store, runId)));
  await tool("run-1").create(SPEC, new AbortController().signal);
  const refused = await tool("run-2").create(SPEC, new AbortController().signal).then(() => assert.fail("opened"), (error) => error);
  const { description } = openapiDocument(() => undefined).components.schemas.RunCreate.properties.capacity.properties.browsers;
  assert.ok(description.includes(`\`${refused.failure.code}\``), `${refused.failure.code} named in: ${description}`);
  assert.ok(!description.includes("browser_unavailable"), description);
});

test("a launch with no browser limit holds no session to one, and writes nothing", async (t) => {
  const { store } = await capped(t, { computers: 5 });
  const { provider } = stand([]);
  const browser = slottedBrowser(claimBrowser(provider, SPEC_OF).browser, browserSlotsOf(store, "run-1"));
  for (const tag of ["s1", "s2", "s3"]) await browser.open(tag, 600);
  assert.deepEqual(await store.settings.all({ prefix: "capacity:" }), []);
});

test("the plane's browsers hold each session to the run's slots, and their release frees them", async (t) => {
  const { store } = await capped(t, { browsers: 1 });
  const vendor = stand([]);
  const plane = planeBrowsersOn(KEYS, {}, RUN, { provider: async () => vendor.provider, slots: browserSlotsOf(store, "run-1") });
  const browser = await plane.open("browserbase");
  await browser.open("s1", 600);
  await assert.rejects(browser.open("s2", 600), (error) => error.code === "capacity" && error.message === BROWSER_SLOTS_WORDS);
  assert.equal(vendor.creates.length, 1);
  assert.equal((await store.settings.all({ prefix: "capacity:browser:" })).length, 1);
  await plane.release();
  assert.deepEqual(await store.settings.all({ prefix: "capacity:browser:" }), [], "the claim's release closed the session and freed its slot");
});
