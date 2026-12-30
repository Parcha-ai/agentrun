// The plane's browser the runner holds for a claim (runner/plane-browser.ts) answers to that claim alone. The runner's
// vendor account holds every run's sessions, so a run's process reaches only its own run's: another run's session is
// unknown to it (no CDP URL, not running, no usage, nothing to close). A session's profile is the sign-in the runner
// handed the run, or none. What any of its calls throws crosses to the run's process with no key the claim holds, in any
// form and at any depth. The sessions its claim made and left open end at the claim's release; a vendor whose sessions
// end on idle time alone (Kernel) has each deleted at its session timeout, not its idle release; and once the run is
// final, its run end deletes any session of the run still at the vendor (workspace/run-end-computers.ts), within its
// bound. Every key here is fake; no network.
import assert from "node:assert/strict";
import { duplexPair } from "node:stream";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";
import { calls as vendorCalls } from "./fixtures/faux-vendor-api.mjs";

const { heldFor } = await import("../dist/runner/run-child-host.js");
const { launchBody } = await import("../dist/run-launch.js");
const { putSealedKey } = await import("../dist/server-keys.js");
const { sealRunLaunch } = await import("../dist/store/seal.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { Channel } = await import("../dist/runner/run-channel.js");
const { FAUX_ENV } = await import("../dist/model.js");
const { FAUX_VENDOR_API_ENV } = await import("../dist/tools.js");
const { claimPlaneBrowsers, planeBrowserKeys, planeBrowsersOn } = await import("../dist/runner/plane-browser.js");
const { planeBrowser, claimBrowserProvider } = await import("../dist/browser-computer.js");
const { runLabels } = await import("@parcha/agentrun-computer");
const { serverIdOf } = await import("../dist/workspace/agent-computer.js");
const { runEndComputers } = await import("../dist/workspace/run-end-computers.js");

const SEAL_KEY = Buffer.alloc(32, 9);
const FAUX_VENDORS = new URL("./fixtures/faux-vendor-api.mjs", import.meta.url).pathname;
// Dummy values, built so the source scan reads no literal credential.
const fake = (label) => `not-a-secret-canary-${label}-0123456789`;
const SAVED = { BROWSERBASE_API_KEY: fake("bb-saved"), BROWSERBASE_PROJECT_ID: fake("bb-project-saved"), KERNEL_API_KEY: fake("kernel-saved") };
const RUNNER = { BROWSERBASE_API_KEY: fake("bb-runner"), BROWSERBASE_PROJECT_ID: fake("bb-project-runner"), KERNEL_API_KEY: fake("kernel-runner") };
const CARRIED = fake("bb-carried");
/** Another secret the claim's redactor holds (a tool's key, the store's): what a browser's error must not carry either. */
const OTHER = fake("other-held");
/** Each value in the forms a text can show it in: as written, base64, hex and percent-encoded. */
const forms = (value) => [value, Buffer.from(value).toString("base64"), Buffer.from(value).toString("hex"), encodeURIComponent(`${value}/`).slice(0, -3)];
const formsIn = (text, values) => values.flatMap((value) => forms(value).filter((form) => text.includes(form)));

/** Browserbase's sessions API on the runner's fetch, as browserbase.ts calls it: each call kept with its method and path.
 *  `seed` adds an existing session with the supplied run scope. Kernel's API answers an
 *  empty list and records every other call, so nothing here ever leaves the process. */
function fakeVendors(t) {
  const asked = [];
  const kernel = [];
  const sessions = new Map();
  const add = (id, labels) => sessions.set(id, { id, status: "RUNNING", connectUrl: `wss://connect.browserbase.com/?signingKey=signed-${id}`, userMetadata: labels, createdAt: new Date().toISOString(), startedAt: new Date().toISOString(), endedAt: null, proxyBytes: 0 });
  const seed = (id, run, epoch, scope) => add(id, Object.fromEntries(Object.entries(runLabels(run, epoch, scope.server, scope.startedAt)).map(([key, value]) => [key.replaceAll(".", "_"), value])));
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const { hostname, pathname } = new URL(String(url));
    const method = init.method ?? "GET";
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (hostname === "api.onkernel.com") {
      kernel.push({ method, path: pathname });
      if (method === "GET" && pathname === "/browsers") return json(200, []);
      return json(404, { message: "Not found" });
    }
    if (hostname !== "api.browserbase.com") throw new Error(`no network in this test: ${hostname}`);
    asked.push({ method, path: pathname });
    if (method === "GET" && pathname === "/v1/sessions") return json(200, [...sessions.values()].filter((one) => one.status === "RUNNING"));
    if (method === "POST" && pathname === "/v1/sessions") {
      const sent = JSON.parse(String(init.body));
      const id = `sess-${sessions.size + 1}`;
      add(id, sent.userMetadata ?? {});
      return json(201, sessions.get(id));
    }
    const one = /^\/v1\/sessions\/([^/]+)$/.exec(pathname);
    if (one && sessions.has(one[1])) {
      if (method === "POST") sessions.get(one[1]).status = "COMPLETED";
      return json(200, sessions.get(one[1]));
    }
    return json(404, { message: "Not found" });
  };
  t.after(() => (globalThis.fetch = real));
  return { asked, kernel, sessions, seed };
}

/** The runner's side (heldFor) for a claim of run-own, whose revision binds the browser, exposed on one end of a channel
 *  as the runner exposes it (run-child-host.ts), and the run's process's stand-in on the other; every frame kept. */
async function across(t, { claimed = {}, env = {}, serverId } = {}) {
  const { store } = await storeOn(t);
  if (serverId) await store.settings.put("server_id", { v: 1, id: serverId });
  for (const [name, value] of Object.entries(SAVED)) await putSealedKey(store, SEAL_KEY, name, value);
  await store.agents.create({ id: "agent-own", name: "agent-own" }, { id: "rev-own", kind: "agentic", body: { instructions: "Browse.", tools: ["browser"] } });
  await store.runs.create({ id: "run-own", agentId: "agent-own", revisionId: "rev-own" }, { body: launchBody({ input: { content: "Browse." }, title: "Browse", place: { mode: "runner" } }) });
  const claim = await store.claim("run-own", "runner-1", { leaseMs: 60_000 });
  const cut = heldRedactor((text) => text);
  const run = await store.runs.get(claim.runId);
  const scope = { server: await serverIdOf(store), startedAt: run.startedAt };
  const reads = { claim, run, launch: { input: { content: "Browse." } }, revision: { kind: "agentic", body: { tools: ["browser"] } }, claimed };
  const side = heldFor({ store, sealKey: SEAL_KEY, env, data: "/nonexistent-data" }, reads, cut, () => {});
  const [runnerEnd, childEnd] = duplexPair();
  const frames = [];
  for (const end of [runnerEnd, childEnd]) {
    const write = end.write.bind(end);
    end.write = (chunk, ...rest) => (frames.push(Buffer.from(chunk)), write(chunk, ...rest));
  }
  const runner = new Channel(runnerEnd);
  const child = new Channel(childEnd);
  runner.expose("held", (method, args) => side.held[method](...args));
  t.after(() => (runner.close(), child.close()));
  return { held: child.remote("held"), side, store, claim, scope, frames: () => Buffer.concat(frames).toString("latin1") };
}

const CLAIM = { runId: "run-1", epoch: 1, server: "0123456789ab", startedAt: 1_764_547_200_000 };

for (const route of ["runner channel", "claim-local plane"]) {
  test(`the ${route} labels sessions with the exact scope of its run`, { timeout: 60_000 }, async (t) => {
    const { sessions, seed } = fakeVendors(t);
    const { held, store, claim, scope } = await across(t);
    seed("own", claim.runId, claim.epoch, scope);
    seed("earlier", claim.runId, claim.epoch, { ...scope, startedAt: scope.startedAt - 1 });
    const revision = { kind: "agentic", body: { tools: ["browser"] } };
    const plane = route === "runner channel" ? await held.planeBrowsers() : await claimPlaneBrowsers({ store, sealKey: SEAL_KEY }, revision, { runId: claim.runId, epoch: claim.epoch, startedAt: scope.startedAt }, {});
    if (route === "claim-local plane") assert.deepEqual(plane.claim, { runId: claim.runId, epoch: claim.epoch, ...scope });
    const browser = await plane.open("browserbase");
    const mine = await browser.open("tag-1", 60);
    assert.equal(sessions.get(mine).userMetadata.agentrun_run_server, scope.server);
    assert.equal(sessions.get(mine).userMetadata.agentrun_run_start, String(scope.startedAt));
    assert.equal(await browser.running("own"), true);
    assert.equal(await browser.running("earlier"), false);
    const swept = await browser.releaseUnheld(() => ({ ids: new Set([mine]), tags: new Set() }));
    assert.deepEqual(swept.released.map(({ id }) => id), ["own"]);
    assert.equal(sessions.get("earlier").status, "RUNNING");
    await browser.close(mine);
  });
}

test("a run's process is handed which vendors' keys its runner holds and open(), nothing else", { timeout: 60_000 }, async (t) => {
  fakeVendors(t);
  const { held } = await across(t);
  assert.deepEqual(Object.keys(await held.planeBrowsers()).sort(), ["held", "open"]);
});

test("the faux browser receives the runner's claim labels", async (t) => {
  const { held, claim, scope } = await across(t, { env: { [FAUX_ENV]: "faux" } });
  assert.deepEqual((await held.planeBrowsers()).claim, { runId: claim.runId, epoch: claim.epoch, ...scope });
});

test("the plane opens a vendor by its own name alone, holds a vendor only with every key it needs, and never opens one on the claim's environment", { timeout: 60_000 }, async (t) => {
  const { asked } = fakeVendors(t);
  const half = planeBrowsersOn({ BROWSERBASE_API_KEY: RUNNER.BROWSERBASE_API_KEY }, {}, CLAIM);
  assert.deepEqual(half.held, { browserbase: false, kernel: false }, "Browserbase's key without its project holds no Browserbase");
  for (const vendor of ["constructor", "__proto__", "toString", "hasOwnProperty"]) await assert.rejects(half.open(vendor), /is not a browser vendor/, `${vendor} is no vendor`);
  const bare = planeBrowsersOn({}, { BROWSERBASE_API_KEY: RUNNER.BROWSERBASE_API_KEY, BROWSERBASE_PROJECT_ID: RUNNER.BROWSERBASE_PROJECT_ID }, CLAIM);
  await assert.rejects(bare.open("browserbase"), /does not run here/, "keys in the claim's environment open no browser");
  assert.deepEqual(asked, [], "the vendor was never called");
});

test("the keys the runner reads for a claim's browser are held in the claim's redactor as it reads them", async (t) => {
  const { store } = await storeOn(t);
  for (const [name, value] of Object.entries(SAVED)) await putSealedKey(store, SEAL_KEY, name, value);
  const runs = { launch: async () => ({ body: "{}", sealed: sealRunLaunch(SEAL_KEY, "run-1", { keys: { BROWSERBASE_API_KEY: CARRIED } }) }) };
  const redact = heldRedactor((text) => text);
  await planeBrowserKeys({ store: { sealedKeys: store.sealedKeys, runs }, sealKey: SEAL_KEY, env: { KERNEL_API_KEY: RUNNER.KERNEL_API_KEY }, redact }, { kind: "agentic", body: { tools: ["browser"] } }, "run-1");
  for (const value of [CARRIED, SAVED.BROWSERBASE_PROJECT_ID, RUNNER.KERNEL_API_KEY]) assert.equal(redact(`the vendor said ${value}`), "the vendor said [redacted]");
});

test("an error a plane browser throws crosses to the run's process with no key the claim holds, in any form: its message, a nested failure's message, a field of a field, its cause, and a stack read before the cut", { timeout: 60_000 }, async (t) => {
  fakeVendors(t);
  const key = RUNNER.BROWSERBASE_API_KEY;
  const said = () => {
    const error = new Error(`the vendor refused ${key} (${Buffer.from(key).toString("base64")}) and ${OTHER}`);
    void error.stack; // a log line or a debugger read it first: V8 wrote it out with the key in it
    error.name = "BrowserFailureError";
    error.failure = { code: "browser_unavailable", message: `bad key ${key}` };
    error.detail = { sent: { header: `x-bb-api-key: ${encodeURIComponent(`${key}/`)}` } };
    error.cause = new Error(`because ${Buffer.from(OTHER).toString("hex")}`);
    return error;
  };
  const vendor = {
    id: "browserbase",
    version: "0",
    capabilities: () => ({ kind: "browser", lifetime: "vendor", maxLifetimeMs: 3_600_000, browser: { timeout: "wall-clock" } }),
    check: () => [],
    list: async () => ({ ok: true, value: [] }),
    create: async () => {
      throw said();
    },
    release: async () => ({ ok: true, value: undefined }),
  };
  const redact = heldRedactor((text) => text);
  redact.hold([OTHER]);
  const planes = planeBrowsersOn({ BROWSERBASE_API_KEY: key, BROWSERBASE_PROJECT_ID: RUNNER.BROWSERBASE_PROJECT_ID }, {}, CLAIM, { redact, provider: async () => vendor });
  const [runnerEnd, childEnd] = duplexPair();
  const frames = [];
  const write = runnerEnd.write.bind(runnerEnd);
  runnerEnd.write = (chunk, ...rest) => (frames.push(Buffer.from(chunk)), write(chunk, ...rest));
  const runner = new Channel(runnerEnd);
  const child = new Channel(childEnd);
  t.after(() => (runner.close(), child.close()));
  runner.expose("held", (method, args) => ({ planeBrowsers: async () => ({ held: planes.held, open: (one) => planes.open(String(one)) }) })[method](...args));
  const browser = await (await child.remote("held").planeBrowsers()).open("browserbase");
  const error = await browser.open("tag-1", 60).then(() => assert.fail("the vendor's create threw"), (thrown) => thrown);
  assert.match(error.message, /the vendor refused/, "the error crossed");
  const crossed = [error.message, String(error.stack), JSON.stringify(error.failure), JSON.stringify(error.detail)].join("\n");
  assert.deepEqual(formsIn(crossed, [key, OTHER]), [], `the error the run got holds a key: ${crossed}`);
  assert.deepEqual(formsIn(Buffer.concat(frames).toString("latin1"), [key, OTHER]), [], "no key in any form crossed the channel");
});

test("a run reaches only its own run's sessions on the vendor's account: another run's is not running and has no CDP URL, no usage and nothing to close, and the vendor is never asked about it by id", { timeout: 60_000 }, async (t) => {
  const { asked, seed } = fakeVendors(t);
  const { held, scope } = await across(t);
  seed("sess-of-another-run", "run-someone-else", 1, scope);
  seed("sess-of-this-run", "run-own", 1, scope);
  const planes = await held.planeBrowsers();
  const browser = await planes.open("browserbase");
  const other = "sess-of-another-run";
  await assert.rejects(browser.cdp(other), /no session of this run has that id/, "no CDP URL of another run's session");
  assert.equal(await browser.running(other), false, "another run's session is not running for this one");
  assert.equal(await browser.usage(other), undefined, "nor has it a usage record for this one");
  await browser.close(other);
  assert.deepEqual(asked.filter((call) => call.path === `/v1/sessions/${other}`), [], "the vendor was never asked about another run's session by id, nor told to end it");
  const mine = await browser.open("tag-1", 60);
  assert.match((await browser.cdp(mine)).url, /^wss:\/\/connect\.browserbase\.com\//, "the session it made has its CDP URL");
  const again = await planes.open("browserbase");
  assert.match((await again.cdp(mine)).url, /^wss:/, "another browser of the claim reaches it too");
  assert.equal(await again.running("sess-of-this-run"), true, "a session the vendor lists under the run is the run's");
  assert.match((await again.cdp("sess-of-this-run")).url, /^wss:/);
});

test("a session's profile is the sign-in the runner handed the run, pointer and save alike, or none; a made-up pointer makes nothing at the vendor, on Kernel no profile either", { timeout: 60_000 }, async (t) => {
  vendorCalls.length = 0;
  const { asked, kernel } = fakeVendors(t);
  const { held } = await across(t, { claimed: { [FAUX_ENV]: "faux", [FAUX_VENDOR_API_ENV]: FAUX_VENDORS } });
  const kept = await held.runSignIn("browserbase");
  assert.equal(kept?.provider, "browserbase", `a sign-in was handed: ${JSON.stringify(kept)}`);
  const planes = await held.planeBrowsers();
  const browser = await planes.open("browserbase");
  const creates = () => asked.filter((call) => call.method === "POST" && call.path === "/v1/sessions").length;
  await assert.rejects(browser.open("tag-1", 60, { profile: { pointer: "ctx-of-another-agent", save: true } }), /not the sign-in this run was handed/);
  await assert.rejects(browser.open("tag-1", 60, { profile: { pointer: kept.ref, save: !kept.save } }), /not the sign-in this run was handed/);
  assert.equal(creates(), 0, "no session was made for either");
  await browser.open("tag-1", 60, { profile: { pointer: kept.ref, save: kept.save } });
  await browser.open("tag-2", 60);
  assert.equal(creates(), 2, "the handed sign-in, and none, each open a session");
  const onKernel = await planes.open("kernel");
  await assert.rejects(onKernel.open("tag-k", 60, { profile: { pointer: "agentrun-made-up", save: true } }), /not the sign-in this run was handed/);
  assert.deepEqual(kernel.filter((call) => call.method !== "GET" || call.path !== "/browsers"), [], "Kernel was asked for no profile and no browser");
});

test("the sessions a claim's plane browsers made and left open end at the claim's release on its runner", { timeout: 60_000 }, async (t) => {
  const { asked } = fakeVendors(t);
  const { held, side } = await across(t);
  const browser = await (await held.planeBrowsers()).open("browserbase");
  const left = await browser.open("tag-1", 60);
  const closed = await browser.open("tag-2", 60);
  await browser.close(closed);
  const releases = (id) => asked.filter((call) => call.method === "POST" && call.path === `/v1/sessions/${id}`).length;
  assert.equal(releases(left), 0);
  await side.release();
  assert.equal(releases(left), 1, "the session the run left open ended at the claim's release");
  assert.equal(releases(closed), 1, "the one it closed was not ended again");
});

/** A browser provider that makes sessions by id and records each delete; `timeout`, what its sessions end on. */
function sessionsVendor(timeout) {
  const deleted = [];
  const asked = [];
  let made = 0;
  return {
    deleted,
    asked,
    provider: {
      id: "stand-in",
      version: "0",
      capabilities: () => ({ kind: "browser", lifetime: "vendor", maxLifetimeMs: 259_200_000, browser: { timeout } }),
      check: () => [],
      list: async () => ({ ok: true, value: [] }),
      attach: async ({ id }) => ({ ok: true, value: { id, name: id } }),
      connect: async () => ({ ok: true, value: { cdp: { url: "wss://browser.test/active" }, close: async () => {} } }),
      create: async (spec) => (asked.push(spec.lifetimeMs), { ok: true, value: { id: `s${++made}`, name: `s${made}` } }),
      release: async (ref, how) => (deleted.push(`${ref.id}:${how}`), { ok: true, value: undefined }),
    },
  };
}

test("a session of a vendor that ends its sessions on idle time alone (Kernel) is deleted at its lifetime by the claim that made it; a wall-clock vendor's is left to its vendor", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const idle = sessionsVendor("inactivity");
  const browser = planeBrowser(idle.provider, CLAIM);
  const id = await browser.open("tag-1", 30);
  const closed = await browser.open("tag-2", 30);
  await browser.close(closed);
  t.mock.timers.tick(29_999);
  await settle();
  assert.deepEqual(idle.deleted, [`${closed}:delete`], "nothing ends before its lifetime");
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(idle.deleted, [`${closed}:delete`, `${id}:delete`], "deleted at its lifetime; the one closed is not deleted again");
  const wall = sessionsVendor("wall-clock");
  await planeBrowser(wall.provider, CLAIM).open("tag-1", 30);
  t.mock.timers.tick(60_000);
  await settle();
  assert.deepEqual(wall.deleted, [], "a wall-clock vendor ends its own");
});

/** The browser tool's spec of a session (pi-browser's SessionSpec) under custody's defaults: a 30 min session timeout, a
 *  3 min idle release. */
const SESSION = { tag: "tag-1", maxLifetimeS: 1_800, idleTimeoutS: 180, proxies: false, verified: false, captcha: false, viewport: { width: 1280, height: 800 }, metadata: { run: "run-1", label: "a" } };

test("a session the browser tool opens at a vendor that ends sessions on idle time alone (Kernel) lives to its session timeout while in use: the vendor is asked to end it at its idle release, and the claim deletes it at the session timeout", async (t) => {
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const idle = sessionsVendor("inactivity");
  // The plane's browser as the run's process gets it (claim-scoped, its errors cut), under the tool's provider.
  const planes = planeBrowsersOn({ KERNEL_API_KEY: RUNNER.KERNEL_API_KEY }, {}, CLAIM, { provider: async () => idle.provider });
  const tool = claimBrowserProvider(await planes.open("kernel"));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { id } = await tool.create(SESSION, new AbortController().signal);
  assert.deepEqual(idle.asked, [180_000], "the vendor ends it after its idle release with no client");
  t.mock.timers.tick(180_000);
  await settle();
  assert.deepEqual(idle.deleted, [], "a session still in use is not deleted at its idle release");
  t.mock.timers.tick(1_800_000 - 180_000 - 1);
  await settle();
  assert.deepEqual(idle.deleted, [], "nor before its session timeout");
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(idle.deleted, [`${id}:delete`], "the claim deletes it at its session timeout, as a wall-clock vendor ends its own");
});

test("a run's process that asks a session end past the vendor's longest lifetime gets that longest; one that asks none gets the session's lifetime", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const idle = sessionsVendor("inactivity");
  const browser = planeBrowser(idle.provider, CLAIM);
  const far = await browser.open("tag-1", 30, undefined, undefined, 10 ** 9);
  const none = await browser.open("tag-2", 30);
  t.mock.timers.tick(30_000);
  await settle();
  assert.deepEqual(idle.deleted, [`${none}:delete`], "no end asked: deleted at its lifetime");
  t.mock.timers.tick(259_200_000 - 30_000);
  await settle();
  assert.deepEqual(idle.deleted, [`${none}:delete`, `${far}:delete`], "deleted at the vendor's longest lifetime (72 h), not the run's ask");
});

test("once a run is final, its run end deletes the run's plane browser sessions still at the vendor, on the runner's keys, and no other run's", { timeout: 60_000 }, async (t) => {
  const { asked, seed } = fakeVendors(t);
  const { store } = await storeOn(t);
  await store.settings.put("server_id", { v: 1, id: "0123456789ab" });
  await store.agents.create({ id: "agent-b", name: "b" }, { id: "rev-b", kind: "agentic", body: { instructions: "Browse.", tools: ["browser"] } });
  await store.agents.create({ id: "agent-r", name: "r" }, { id: "rev-r", kind: "agentic", body: { instructions: "Read.", tools: ["read"] } });
  await store.runs.create({ id: "run-b", agentId: "agent-b", revisionId: "rev-b" });
  await store.runs.create({ id: "run-other", agentId: "agent-r", revisionId: "rev-r" });
  const server = await serverIdOf(store);
  const startedAt = (await store.runs.get("run-b")).startedAt;
  seed("sess-left", "run-b", 1, { server, startedAt });
  seed("sess-there", "run-b", 1, { server: "fedcba987654", startedAt });
  seed("sess-earlier", "run-b", 1, { server, startedAt: startedAt - 1 });
  seed("sess-of-another-run", "run-other", 1, { server, startedAt: (await store.runs.get("run-other")).startedAt });
  const said = [];
  const end = runEndComputers({ store, computers: { kinds: { PROVIDERS: [] }, providers: {} }, log: (line) => said.push(line), env: { ...RUNNER }, sealKey: SEAL_KEY });
  await end({ runId: "run-other", epoch: 1, startedAt: (await store.runs.get("run-other")).startedAt });
  assert.deepEqual(asked, [], "a run whose revision binds no browser asks no vendor");
  const claim = await store.claim("run-b", "runner-1", { leaseMs: 60_000 });
  await end(claim);
  const released = asked.filter((call) => call.method === "POST" && /^\/v1\/sessions\/[^/]+$/.test(call.path)).map((call) => call.path.split("/").at(-1));
  assert.deepEqual(released, ["sess-left"], `the run's session left at the vendor is deleted, no other run's: ${said.join(" | ")}`);
});

test("a run's end whose plane vendor never answers a delete is answered at its bound, the sessions left said in the log", { timeout: 60_000 }, async (t) => {
  const { store } = await storeOn(t);
  await store.agents.create({ id: "agent-h", name: "h" }, { id: "rev-h", kind: "agentic", body: { instructions: "Browse.", tools: ["browser"] } });
  await store.runs.create({ id: "run-h", agentId: "agent-h", revisionId: "rev-h" });
  const labels = runLabels("run-h", 1, await serverIdOf(store), (await store.runs.get("run-h")).startedAt);
  const asked = [];
  const hung = {
    id: "stand-in",
    version: "0",
    capabilities: () => ({ kind: "browser", lifetime: "vendor", maxLifetimeMs: 259_200_000, browser: { timeout: "inactivity" } }),
    check: () => [],
    list: async () => ({ ok: true, value: [{ ref: { id: "sess-h", name: "sess-h" }, labels }] }),
    create: async () => ({ ok: false, error: { code: "refused", message: "no creates here" } }),
    // A delete the vendor takes and never answers: no signal reaches it, and it sets no timeout of its own.
    release: (ref) => (asked.push(ref.id), new Promise(() => {})),
  };
  const said = [];
  const end = runEndComputers({ store, computers: { kinds: { PROVIDERS: [] }, providers: {} }, log: (line) => said.push(line), env: { ...RUNNER }, sealKey: SEAL_KEY, timeoutMs: 300, planeVendor: async () => hung });
  const claim = await store.claim("run-h", "runner-1", { leaseMs: 60_000 });
  const started = Date.now();
  const answered = await Promise.race([end(claim).then(() => "answered"), new Promise((resolve) => setTimeout(() => resolve("still waiting"), 5_000).unref())]);
  assert.equal(answered, "answered", `the run's end is answered though its vendor never answers the delete: ${said.join(" | ")}`);
  assert.ok(Date.now() - started < 5_000);
  assert.ok(asked.length > 0, `the delete was asked: ${said.join(" | ")}`);
  assert.ok(said.some((line) => /browser sessions .*could not be let go: .*did not answer within 0\.3 s/.test(line)), `the sessions left are said: ${said.join(" | ")}`);
});

/** `store`, its runs' rows read with `epoch` from the `from`th read on (1 the first): a later claim taking the run while
 *  its end reads it. */
const laterClaimFrom = (store, from, epoch = 5) => {
  let reads = 0;
  const runs = new Proxy(store.runs, { get: (target, key) => (key === "get" ? async (id) => ({ ...(await target.get(id)), ...(++reads >= from ? { epoch } : {}) }) : typeof target[key] === "function" ? target[key].bind(target) : target[key]) });
  return new Proxy(store, { get: (target, key) => (key === "runs" ? runs : typeof target[key] === "function" ? target[key].bind(target) : target[key]) });
};

test("a run's end after a later claim deletes the sessions of every claim up to its own, and none where a later claim has taken the run", { timeout: 60_000 }, async (t) => {
  // No later claim's session at the vendor yet: nothing there fences the deletes, so only the end's reads of the run do.
  const { asked, seed } = fakeVendors(t);
  const { store } = await storeOn(t);
  await store.agents.create({ id: "agent-c", name: "c" }, { id: "rev-c", kind: "agentic", body: { instructions: "Browse.", tools: ["browser"] } });
  await store.runs.create({ id: "run-c", agentId: "agent-c", revisionId: "rev-c" }, { body: launchBody({ input: { content: "Browse." }, title: "Browse", place: { mode: "runner" } }) });
  const scope = { server: await serverIdOf(store), startedAt: (await store.runs.get("run-c")).startedAt };
  seed("sess-c1", "run-c", 1, scope);
  seed("sess-c2", "run-c", 2, scope);
  const released = () => asked.filter((call) => call.method === "POST" && /^\/v1\/sessions\/[^/]+$/.test(call.path)).map((call) => call.path.split("/").at(-1));
  const endOn = (on) => runEndComputers({ store: on, computers: { kinds: { PROVIDERS: [] }, providers: {} }, log: () => {}, env: { ...RUNNER }, sealKey: SEAL_KEY });
  await endOn(laterClaimFrom(store, 1))({ runId: "run-c", epoch: 1, startedAt: scope.startedAt });
  assert.deepEqual(released(), [], "the first claim's end, the run since claimed again: no session deleted");
  await endOn(laterClaimFrom(store, 1))({ runId: "run-c", epoch: 2, startedAt: scope.startedAt });
  assert.deepEqual(released(), [], "a later claim had the run at the end's first read: no session deleted");
  await endOn(laterClaimFrom(store, 2))({ runId: "run-c", epoch: 2, startedAt: scope.startedAt });
  assert.deepEqual(released(), [], "a later claim took the run while its computers' end ran: no session deleted");
  seed("sess-c3", "run-c", 3, scope);
  await endOn(store)({ runId: "run-c", epoch: 2, startedAt: scope.startedAt });
  assert.deepEqual(released().sort(), ["sess-c1", "sess-c2"], "the end of the run's second claim deletes the sessions of its first two claims, not a later one's");
});

test("a failed close can be retried and confirmed from another handle without reopening the browser", async () => {
  const { provider } = sessionsVendor("wall-clock");
  let attempts = 0;
  let active = true;
  provider.release = async () => {
    if (++attempts === 1) return { ok: false, error: { code: "unreachable", message: "retry later" } };
    if (attempts === 3) active = false;
    return { ok: true, value: undefined };
  };
  provider.attach = async () => active ? { ok: true, value: {} } : { ok: false, error: { code: "gone", message: "ended" } };
  provider.sessionUsage = async () => ({ ok: true, value: { proxyBytes: 12 } });
  const plane = planeBrowsersOn({}, {}, CLAIM, { provider: async () => provider });
  const first = await plane.open("kernel");
  const id = await first.open("current", 60);
  const second = await plane.open("kernel");
  assert.deepEqual(await second.cdp(id), { url: "wss://browser.test/active" });
  await assert.rejects(first.close(id), /retry later/);
  await assert.rejects(second.cdp(id), /no session of this run/);
  assert.equal(await second.running(id), true);
  await second.close(id);
  assert.equal(await first.running(id), true, "the vendor accepted the delete but is still running");
  await first.close(id);
  assert.equal(await second.running(id), false);
  assert.equal(attempts, 3);
  assert.deepEqual(await second.usage(id), { proxyBytes: 12 });
  await plane.release();
  assert.equal(attempts, 3);
});

test("a replacement claim can bill a session its sweep ended without connecting to it", async () => {
  const { provider, deleted } = sessionsVendor("wall-clock");
  const claim = { ...CLAIM, epoch: 2 };
  const labels = runLabels(claim.runId, 1, claim.server, claim.startedAt);
  provider.list = async () => ({ ok: true, value: deleted.length ? [] : [{ ref: { id: "old" }, labels, state: "running" }] });
  provider.sessionUsage = async () => ({ ok: true, value: { proxyBytes: 42 } });
  const plane = planeBrowsersOn({}, {}, claim, { provider: async () => provider });
  const browser = await plane.open("kernel");
  assert.deepEqual(deleted, ["old:delete"]);
  assert.deepEqual(await browser.usage("old"), { proxyBytes: 42 });
  assert.equal(await browser.running("old"), false);
  await assert.rejects(browser.cdp("old"), /no session of this run/);
  await plane.release();
  assert.deepEqual(deleted, ["old:delete"]);
});

test("two providers can return the same session id and still close independently", async () => {
  const kernel = sessionsVendor("wall-clock");
  const base = sessionsVendor("wall-clock");
  const plane = planeBrowsersOn({}, {}, CLAIM, { provider: async (vendor) => (vendor === "kernel" ? kernel : base).provider });
  const [first, second] = await Promise.all([plane.open("kernel"), plane.open("browserbase")]);
  const id = await first.open("one", 60);
  assert.equal(await second.open("two", 60), id);
  await first.close(id);
  assert.deepEqual(kernel.deleted, [`${id}:delete`]);
  assert.deepEqual(base.deleted, []);
  await plane.release();
  assert.deepEqual(kernel.deleted, [`${id}:delete`]);
  assert.deepEqual(base.deleted, [`${id}:delete`]);
});

test("closing a browser from a second handle discards a pending download listing", async () => {
  const { provider } = sessionsVendor("wall-clock");
  const capabilities = provider.capabilities();
  capabilities.browser.downloads = { path: "/downloads" };
  provider.capabilities = () => capabilities;
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  provider.downloads = {
    async list() {
      started.resolve();
      await finish.promise;
      return { ok: true, value: [] };
    },
  };
  const plane = planeBrowsersOn({}, {}, CLAIM, { provider: async () => provider });
  const [first, second] = await Promise.all([plane.open("browserbase"), plane.open("browserbase")]);
  const id = await first.open("one", 60);
  const listing = first.downloads.list(id);
  await started.promise;
  await second.close(id);
  finish.resolve();
  await assert.rejects(listing, /no session of this run/);
  await plane.release();
});

test("a browser outside a claim recovers a lost create reply by tag and cleans up once", async () => {
  const { openPlaneBrowser } = await import("../dist/browser-computer.js");
  const { provider, deleted } = sessionsVendor("wall-clock");
  let saved;
  provider.create = async ({ labels }) => {
    saved = labels;
    return { ok: false, error: { code: "unreachable", message: "reply lost" } };
  };
  provider.list = async () => ({ ok: true, value: [
    { ref: { id: "mine" }, labels: saved },
    { ref: { id: "other" }, labels: { "agentrun.session": "other" } },
    { ref: { id: "claimed" }, labels: { ...saved, ...runLabels(CLAIM.runId, CLAIM.epoch, CLAIM.server, CLAIM.startedAt) } },
  ] });
  const browser = await openPlaneBrowser(provider, undefined);
  await assert.rejects(browser.open("pending", 60), /reply lost/);
  assert.equal(await browser.running("mine"), false, "an id alone does not recover a session");
  assert.deepEqual(await browser.find("pending"), ["mine"]);
  assert.equal(await browser.running("mine"), true);
  const savedTags = new Set();
  const restarted = await openPlaneBrowser(provider, undefined, { savedTags });
  assert.deepEqual(await restarted.find("pending"), []);
  savedTags.add("pending");
  assert.deepEqual(await restarted.find("pending"), ["mine"]);
  assert.deepEqual(await restarted.find("other"), []);
  await restarted.close("mine");
  assert.deepEqual(deleted, ["mine:delete"]);
});
