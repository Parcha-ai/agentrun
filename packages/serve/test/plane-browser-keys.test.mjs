// A browser vendor's account keys (Browserbase's key and project, Kernel's key) stay with the runner: a run that binds the
// browser tool is handed none of them, on its pipe of keys (fd 3) or in its process's environment, whether the runner
// holds them in its own environment, they are saved in the store, or the run carries its own. Its browser tool opens the
// vendor's sessions through the runner (runner/plane-browser.ts, held.ts planeBrowsers): the runner makes the vendor's
// calls on its keys, and what crosses to the run's process (each session's id, its CDP URL, a refusal's words) holds no
// key. A first saved sign-in is made at the vendor on the runner's keys too. Every key here is fake; no network.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";
import fakeVendors, { calls as vendorCalls } from "./fixtures/faux-vendor-api.mjs";

const { childLoops, heldFor } = await import("../dist/runner/run-child-host.js");
const { launchBody } = await import("../dist/run-launch.js");
const { putSealedKey } = await import("../dist/server-keys.js");
const { sealRunLaunch } = await import("../dist/store/seal.js");
const { heldRedactor, secretRedactor } = await import("../dist/runner/redact.js");
const { claimSecrets } = await import("../dist/runner/claim-secrets.js");
const { Channel } = await import("../dist/runner/run-channel.js");
const { FAUX_ENV } = await import("../dist/model.js");
const { FAUX_VENDOR_API_ENV } = await import("../dist/tools.js");
const { recheckPlane } = await import("../dist/tool-plane.js");

const SEAL_KEY = Buffer.alloc(32, 9);
const FAUX_VENDORS = new URL("./fixtures/faux-vendor-api.mjs", import.meta.url).pathname;
/** The browser vendors' key names: what no run's process is handed. */
const BROWSER_NAMES = ["BROWSERBASE_API_KEY", "BROWSERBASE_PROJECT_ID", "KERNEL_API_KEY"];
// Dummy values, built so the source scan reads no literal credential: the store's, the runner's own and a run's own.
const fake = (label) => `not-a-secret-${label}-0123456789`;
const SAVED = { BROWSERBASE_API_KEY: fake("bb-saved"), BROWSERBASE_PROJECT_ID: fake("bb-project-saved"), KERNEL_API_KEY: fake("kernel-saved") };
const RUNNER = { BROWSERBASE_API_KEY: fake("bb-runner"), BROWSERBASE_PROJECT_ID: fake("bb-project-runner"), KERNEL_API_KEY: fake("kernel-runner") };
const CARRIED = fake("bb-carried");
const PARALLEL = fake("parallel-saved");
const EVERY_VALUE = [...Object.values(SAVED), ...Object.values(RUNNER), CARRIED];

/** A run's process that writes its pipe of keys (fd 3, NAME=VALUE pairs each ended by a NUL) and its environment as the
 *  kernel holds it (/proc/self/environ) to the file its one argument names, as JSON of latin1 strings, then exits. */
const DUMP = `const fs = require("node:fs"); const net = require("node:net"); const parts = []; const pipe = new net.Socket({ fd: 3, readable: true, writable: false }); pipe.on("data", (part) => parts.push(part)); pipe.on("end", () => { fs.writeFileSync(process.argv.at(-1), JSON.stringify({ pipe: Buffer.concat(parts).toString("latin1"), environ: fs.readFileSync("/proc/self/environ").toString("latin1") })); process.exit(0); });`;
const namesOf = (text) => text.split("\0").filter(Boolean).map((pair) => pair.slice(0, pair.indexOf("=")));

/** What the process of a run that binds the browser (and web_search on Parallel, a tool key a run is handed) is given by
 *  its runner: every browser key saved, in the runner's environment, and the run's own Browserbase key sealed with it. */
async function handed(t) {
  const { store, dir: data } = await storeOn(t);
  for (const [name, value] of Object.entries({ ...SAVED, PARALLEL_API_KEY: PARALLEL })) await putSealedKey(store, SEAL_KEY, name, value);
  await store.agents.create({ id: "agent", name: "Browser" }, { id: "rev", kind: "agentic", body: { instructions: "Browse.", tools: ["browser", "web_search"], toolSettings: { web_search: { provider: "parallel" } } } });
  const body = launchBody({ input: { content: "Browse." }, title: "Browse", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5-5" }, plane: { browser: "browserbase", web_search: "parallel" } });
  await store.runs.create({ id: "run", agentId: "agent", revisionId: "rev" }, { body, sealed: sealRunLaunch(SEAL_KEY, "run", { keys: { BROWSERBASE_API_KEY: CARRIED } }) });
  const out = join(data, "handed.json");
  const deps = { store, data, sealKey: SEAL_KEY, env: { ...RUNNER }, computerForClaim: async () => { throw new Error("no computer here"); } };
  const loop = childLoops({ deps, isolation: { kind: "process", why: "a test's runner" }, log: () => {}, argv: [process.execPath, "-e", DUMP, out] })({
    signal: new AbortController().signal, journal: (claim) => store.journal(claim), flush: async () => {}, delivered: Promise.resolve(), redact: heldRedactor((text) => text),
  });
  const claim = await store.claim("run", "fixture", { leaseMs: 60_000 });
  await assert.rejects(loop.start(claim), /ended with its run/);
  return JSON.parse(readFileSync(out, "utf8"));
}

test("a browser run's process is handed no browser vendor's key: none on its pipe of keys (fd 3), none in its environment, though the runner holds them, they are saved, and the run carries its own", { timeout: 60_000 }, async (t) => {
  const { pipe, environ } = await handed(t);
  const piped = namesOf(pipe);
  assert.ok(piped.includes("PARALLEL_API_KEY"), `the pipe still carries the run's other tool keys: ${piped}`);
  assert.deepEqual(piped.filter((name) => BROWSER_NAMES.includes(name)), [], "no browser vendor's key name on the run's pipe of keys");
  assert.deepEqual(namesOf(environ).filter((name) => BROWSER_NAMES.includes(name)), [], "no browser vendor's key name in the run's process environment");
  for (const value of EVERY_VALUE) {
    assert.ok(!pipe.includes(value), "no browser key's value on the run's pipe of keys");
    assert.ok(!environ.includes(value), "no browser key's value in the run's process environment");
  }
});

test("a browser run's claim, in its runner's process, lays no browser vendor's key on the environment its tools run under, the run's own included, and its redactor holds the run's own", async (t) => {
  const { store } = await storeOn(t);
  for (const [name, value] of Object.entries(SAVED)) await putSealedKey(store, SEAL_KEY, name, value);
  const runs = { launch: async () => ({ body: "{}", sealed: sealRunLaunch(SEAL_KEY, "run-1", { keys: { BROWSERBASE_API_KEY: CARRIED } }) }) };
  const redact = heldRedactor(secretRedactor([]));
  const env = await claimSecrets({ store: { sealedKeys: store.sealedKeys, runs }, sealKey: SEAL_KEY, env: { ...RUNNER }, redact }, { kind: "agentic", body: { tools: ["browser"] } }, { plane: { browser: "browserbase" } }, "run-1");
  assert.deepEqual(Object.keys(env).filter((name) => BROWSER_NAMES.includes(name)), [], "no browser vendor's key name on the claim's environment");
  for (const value of EVERY_VALUE) assert.ok(!Object.values(env).includes(value), "no browser key's value on the claim's environment");
  assert.equal(redact(`the key ${CARRIED}`), "the key [redacted]", "the run's own key is cut by its runner's redactor all the same");
});

/** The runner's answers for claim run-own of a revision that binds the browser, over `store`, exposed on one end of a
 *  channel as the runner exposes them (run-child-host.ts), and the run's process's stand-in for them on the other; every
 *  frame either side writes, kept. */
async function across(t, { env = {}, claimed = {} } = {}) {
  const { store } = await storeOn(t);
  for (const [name, value] of Object.entries(SAVED)) await putSealedKey(store, SEAL_KEY, name, value);
  await store.agents.create({ id: "agent-own", name: "agent-own" }, { id: "rev-own", kind: "agentic", body: { instructions: "Browse.", tools: ["browser"] } });
  await store.runs.create({ id: "run-own", agentId: "agent-own", revisionId: "rev-own" }, { body: launchBody({ input: { content: "Browse." }, title: "Browse", place: { mode: "runner" } }) });
  const claim = await store.claim("run-own", "runner-1", { leaseMs: 60_000 });
  const cut = heldRedactor((text) => text);
  const reads = { claim, run: { agentId: "agent-own", revisionId: "rev-own", signInHanded: null }, launch: { input: { content: "Browse." } }, revision: { kind: "agentic", body: { tools: ["browser"] } }, claimed };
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
  return { held: child.remote("held"), frames: () => Buffer.concat(frames).toString("latin1"), cut };
}

/** Browserbase's sessions API on the runner's fetch, as browserbase.ts calls it: each call kept with the key it was sent
 *  with. `refuse`, a 401 on create that echoes the key it was sent. */
function fakeBrowserbase(t, { refuse = false } = {}) {
  const asked = [];
  const sessions = new Map();
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const { hostname, pathname } = new URL(String(url));
    if (hostname !== "api.browserbase.com") return real(url, init);
    const key = new Headers(init.headers).get("x-bb-api-key");
    const method = init.method ?? "GET";
    asked.push({ method, path: pathname, key });
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (method === "GET" && pathname === "/v1/sessions") return json(200, [...sessions.values()].filter((one) => one.status === "RUNNING"));
    if (method === "POST" && pathname === "/v1/sessions") {
      if (refuse) return json(401, { message: `the API key ${key} is not valid for this project` });
      const sent = JSON.parse(String(init.body));
      const id = `sess-${sessions.size + 1}`;
      sessions.set(id, { id, status: "RUNNING", connectUrl: `wss://connect.browserbase.com/?signingKey=signed-${id}`, userMetadata: sent.userMetadata ?? {}, createdAt: new Date().toISOString() });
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
  return asked;
}

test("a run's process opens the plane's browser through its runner: the runner holds the vendor's keys and makes every vendor call on them, and nothing that crosses to the run holds one", { timeout: 60_000 }, async (t) => {
  const asked = fakeBrowserbase(t);
  const { held, frames } = await across(t);
  const planes = await held.planeBrowsers();
  assert.deepEqual(planes.held, { browserbase: true, kernel: true, openbase: false }, "the runner holds both vendors' keys for the claim");
  // The run's plane is checked against what its runner holds: Browserbase stays its vendor, though the run holds no key.
  assert.equal(recheckPlane({ browser: "browserbase" }, {}, undefined, planes.held).browser, "browserbase");
  assert.match(recheckPlane({ browser: "browserbase" }, {}).browser, /^unavailable/, "on the run's own environment alone it would not be");
  const browser = await planes.open("browserbase");
  assert.equal(browser.provider, "browserbase");
  const id = await browser.open("tag-1", 60);
  assert.ok((await browser.find("tag-1")).includes(id), "the session it made is found under its tag");
  assert.match(await browser.url(id), /^wss:\/\/connect\.browserbase\.com\//, "its CDP URL, for the run's driver");
  await browser.close(id);
  assert.ok(asked.some((call) => call.method === "POST" && call.path === "/v1/sessions"), `a session was made at the vendor: ${JSON.stringify(asked)}`);
  assert.deepEqual([...new Set(asked.map((call) => call.key))], [SAVED.BROWSERBASE_API_KEY], "every vendor call on the key the runner read for the claim");
  for (const value of EVERY_VALUE) assert.ok(!frames().includes(value), "no browser key's value crossed the run's channel");
  await assert.rejects(planes.open("chrome"), /not a browser vendor/, "a vendor the plane does not know is refused");
});

test("a vendor's refusal that echoes the key reaches the run's process cut of it", { timeout: 60_000 }, async (t) => {
  fakeBrowserbase(t, { refuse: true });
  const { held, frames } = await across(t);
  const browser = await (await held.planeBrowsers()).open("browserbase");
  const error = await browser.open("tag-1", 60).then(() => assert.fail("the vendor refused the session"), (refused) => refused);
  const words = JSON.stringify({ message: error.message, ...error });
  assert.match(words, /401|not valid/, `the vendor's refusal crossed: ${words}`);
  assert.ok(!words.includes(SAVED.BROWSERBASE_API_KEY), `the refusal holds no key: ${words}`);
  for (const value of EVERY_VALUE) assert.ok(!frames().includes(value), "no browser key's value crossed the run's channel");
});

test("a run's first saved sign-in, asked of its runner, is made at the vendor on the keys the runner holds for the claim, never the run's", { timeout: 60_000 }, async (t) => {
  vendorCalls.length = 0;
  assert.equal(typeof fakeVendors, "function");
  const { held, frames } = await across(t, { claimed: { [FAUX_ENV]: "faux", [FAUX_VENDOR_API_ENV]: FAUX_VENDORS } });
  const kept = await held.runSignIn("browserbase");
  assert.equal(kept?.provider, "browserbase", `a sign-in was made for the run: ${JSON.stringify(kept)}`);
  assert.deepEqual(vendorCalls.map(({ method, path, key }) => [method, path, key]), [["POST", "/v1/contexts", SAVED.BROWSERBASE_API_KEY]], "made at the vendor on the runner's key");
  for (const value of EVERY_VALUE) assert.ok(!frames().includes(value), "no browser key's value crossed the run's channel");
});

test("the keys the runner opens a claim's browser on: the run's own over the runner's environment over the store's, and none for a revision that binds no browser", async (t) => {
  const { planeBrowserKeys } = await import("../dist/runner/plane-browser.js");
  const { store } = await storeOn(t);
  for (const [name, value] of Object.entries(SAVED)) await putSealedKey(store, SEAL_KEY, name, value);
  const runs = { launch: async () => ({ body: "{}", sealed: sealRunLaunch(SEAL_KEY, "run-1", { keys: { BROWSERBASE_API_KEY: CARRIED } }) }) };
  const deps = (env) => ({ store: { sealedKeys: store.sealedKeys, runs }, sealKey: SEAL_KEY, env });
  const browsing = { kind: "agentic", body: { tools: ["browser"] } };
  assert.deepEqual(await planeBrowserKeys(deps({}), browsing, "run-1"), { BROWSERBASE_API_KEY: CARRIED, BROWSERBASE_PROJECT_ID: SAVED.BROWSERBASE_PROJECT_ID, KERNEL_API_KEY: SAVED.KERNEL_API_KEY }, "the run's own key, the rest saved");
  assert.deepEqual(await planeBrowserKeys(deps({ ...RUNNER }), browsing, "run-1"), { BROWSERBASE_API_KEY: CARRIED, BROWSERBASE_PROJECT_ID: RUNNER.BROWSERBASE_PROJECT_ID, KERNEL_API_KEY: RUNNER.KERNEL_API_KEY }, "the runner's own over the saved ones");
  assert.deepEqual(await planeBrowserKeys(deps({ ...RUNNER }), { kind: "agentic", body: { tools: ["read"] } }, "run-1"), {}, "a revision with no browser opens none");
  // OpenBase, a self-hosted vendor: its key and its server's URL reach the plane as the other vendors' keys do.
  const OPENBASE = { OPENBASE_API_KEY: "openbase-runner-key", OPENBASE_BASE_URL: "https://openbase.example" };
  const read = await planeBrowserKeys(deps({ ...OPENBASE }), browsing, "run-1");
  assert.deepEqual([read.OPENBASE_API_KEY, read.OPENBASE_BASE_URL], [OPENBASE.OPENBASE_API_KEY, OPENBASE.OPENBASE_BASE_URL], "OpenBase's key and URL are read for a claim that binds the browser");
  const { planeBrowsersOn } = await import("../dist/runner/plane-browser.js");
  assert.equal(planeBrowsersOn(OPENBASE, {}, { runId: "run-1" }).held.openbase, true, "the plane holds OpenBase on them");
  // A run that names its own OpenBase server is sent only a key it carries there: never the runner's, never the saved one.
  await putSealedKey(store, SEAL_KEY, "OPENBASE_API_KEY", "openbase-saved-key");
  const carrying = (keys, env) => ({ store: { sealedKeys: store.sealedKeys, runs: { launch: async () => ({ body: "{}", sealed: sealRunLaunch(SEAL_KEY, "run-1", { keys }) }) } }, sealKey: SEAL_KEY, env });
  const ELSEWHERE = "https://openbase.elsewhere.example";
  for (const env of [{ ...OPENBASE }, {}]) {
    const named = await planeBrowserKeys(carrying({ OPENBASE_BASE_URL: ELSEWHERE }, env), browsing, "run-1");
    assert.equal(named.OPENBASE_BASE_URL, ELSEWHERE, "the run's own server");
    assert.equal(named.OPENBASE_API_KEY, undefined, `the ${env.OPENBASE_API_KEY ? "runner's" : "saved"} OpenBase key is not paired with a server the run named`);
    assert.equal(planeBrowsersOn(named, {}, { runId: "run-1" }).held.openbase, false, "so the plane does not hold OpenBase on it");
  }
  const both = await planeBrowserKeys(carrying({ OPENBASE_API_KEY: "openbase-run-key", OPENBASE_BASE_URL: ELSEWHERE }, { ...OPENBASE }), browsing, "run-1");
  assert.deepEqual([both.OPENBASE_API_KEY, both.OPENBASE_BASE_URL], ["openbase-run-key", ELSEWHERE], "a run's own key goes to its own server");
  const keyOnly = await planeBrowserKeys(carrying({ OPENBASE_API_KEY: "openbase-run-key" }, { ...OPENBASE }), browsing, "run-1");
  assert.deepEqual([keyOnly.OPENBASE_API_KEY, keyOnly.OPENBASE_BASE_URL], ["openbase-run-key", OPENBASE.OPENBASE_BASE_URL], "a run's own key may go to the runner's server");
});

test("the browser tool, bound in a run's process with its runner holding the plane's browser, opens the vendor's browser through it and has its first sign-in made by it: its own environment holds no key", { timeout: 60_000 }, async (t) => {
  const tools = await import("../dist/tools.js");
  const { TOOL_PLANE_ENV } = await import("../dist/tool-plane.js");
  const { mkdirSync } = await import("node:fs");
  const { store, dir } = await storeOn(t);
  await store.agents.create({ id: "agent-b", name: "b" }, { id: "rev-b", kind: "agentic", body: { instructions: "Browse.", tools: ["browser"] } });
  await store.runs.create({ id: "run-b", agentId: "agent-b", revisionId: "rev-b" });
  const claim = await store.claim("run-b", "runner-1", { leaseMs: 60_000 });
  const root = join(dir, "runs", "run-b");
  mkdirSync(join(root, "work"), { recursive: true });
  // The runner's side, as held.ts planeBrowsers hands it (and, on the runner itself, its vendors): every call recorded.
  const opened = [];
  const made = [];
  const browser = { provider: "browserbase", maxLifetimeS: 3600, features: {}, open: async () => "sess-1", find: async () => [], running: async () => true, url: async () => "wss://connect.browserbase.com/?signingKey=signed", close: async () => {} };
  const planeBrowsers = {
    held: { browserbase: true, kernel: false },
    open: async (vendor) => (opened.push(vendor), browser),
    vendors: { create: async (vendor) => (made.push(vendor), "ctx-by-runner"), remove: async () => {} },
  };
  const env = { [TOOL_PLANE_ENV]: JSON.stringify({ browser: "browserbase" }) };
  const host = { where: { root, work: join(root, "work"), ref: { id: "run-b" } }, env, redact: heldRedactor((text) => text), install() {}, onConversation() {}, beforeResume() {}, beforeRelease() {}, store, claim, sealKey: SEAL_KEY, planeBrowsers };
  const bound = await tools.TOOLS.browser.bind(host);
  assert.ok(bound.tools.some((tool) => tool.name === "snapshot"), "the browser's tools are bound");
  assert.deepEqual(opened, ["browserbase"], "the plane's vendor opened through the runner's browser");
  assert.deepEqual(made, ["browserbase"], "the run's first sign-in made by the runner's vendors");
  assert.deepEqual(Object.keys(env).filter((name) => BROWSER_NAMES.includes(name)), [], "the run's own environment holds no browser key");
});
