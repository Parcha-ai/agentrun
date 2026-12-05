// An account's browser sessions (capacity-slots.ts) held both ways a runner runs a claim: in its own process (the plane's
// browsers made with the run's slots, adapter-run-spec.ts claimPlaneBrowsers) and each run in a process of its own (the
// runner's side, run-child-host.ts heldFor, exposed over the run channel as the runner exposes it, the run's process's
// stand-in on the other end), as the CLI start and the runner subcommand run them in production. A run's process may not
// read or write the server's settings rows (run-child-host.ts STORE_CALLS), so its slots are taken on the runner, where
// the plane's browser is opened, and a refusal crosses the channel with its code, so the run's browser tool answers it
// in capacity words, retryable. (The serve tests' faux browser stands in for the plane's browser inside the run, so the
// plane is reached here through its seams, Browserbase's own provider on a stub of its API.) Every key is fake.
import assert from "node:assert/strict";
import { duplexPair } from "node:stream";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";

const { heldFor } = await import("../dist/runner/run-child-host.js");
const { claimPlaneBrowsers } = await import("../dist/runner/plane-browser.js");
const { claimBrowserProvider } = await import("../dist/browser-computer.js");
const { browserSlotsOf } = await import("../dist/workspace/computer-for-claim.js");
const { launchBody } = await import("../dist/run-launch.js");
const { putSealedKey } = await import("../dist/server-keys.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { Channel } = await import("../dist/runner/run-channel.js");
const { BROWSER_SLOTS_WORDS, browserSlotPrefix } = await import("../dist/capacity-slots.js");
const { BrowserFailureError } = await import("@parcha/pi-browser");

const SEAL_KEY = Buffer.alloc(32, 7);
const fake = (label) => `not-a-secret-canary-${label}-0123456789`;
const SAVED = { BROWSERBASE_API_KEY: fake("bb"), BROWSERBASE_PROJECT_ID: fake("bb-project") };
const ACCOUNT = "team:cap";
const REVISION = { kind: "agentic", body: { instructions: "Browse.", tools: ["browser"] } };
const SPEC = { tag: "ar-tool-1", maxLifetimeS: 1800, idleTimeoutS: 180, proxies: false, verified: false, captcha: false, viewport: { width: 1288, height: 711 }, metadata: { label: "run" } };

/** Browserbase's sessions API on this process's fetch, as browserbase.ts calls it: every create kept. No network. */
function browserbase(t) {
  const creates = [];
  const sessions = new Map();
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const { hostname, pathname } = new URL(String(url));
    const method = init.method ?? "GET";
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (hostname !== "api.browserbase.com") throw new Error(`no network in this test: ${hostname}`);
    if (method === "POST" && pathname === "/v1/sessions") {
      const id = `sess-${sessions.size + 1}`;
      creates.push(id);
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
  return { creates };
}

/** Two runs of one account under browsers 1, each claimed: run-ws in workspace team:cap, run-group a backend's run under
 *  the fetch group of that name (one account, capacity-slots.ts slotScope). */
async function twoRuns(t) {
  const { store } = await storeOn(t, { clock: { now: Date.now() } });
  for (const [name, value] of Object.entries(SAVED)) await putSealedKey(store, SEAL_KEY, name, value);
  await store.agents.create({ id: "agent-b", name: "agent-b" }, { id: "rev-b", ...REVISION });
  const runs = [];
  for (const [id, where] of [["run-ws", { workspace: ACCOUNT }], ["run-group", { fetchGroup: ACCOUNT }]]) {
    await store.runs.create({ id, agentId: "agent-b", revisionId: "rev-b", ...where }, { body: launchBody({ input: { content: "Browse." }, title: "Browse", place: { mode: "runner" }, capacity: { browsers: 1 } }) });
    runs.push(await store.claim(id, "runner-1", { leaseMs: 600_000 }));
  }
  return { store, runs };
}

/** The plane's browsers of `claim` as the run's browser tool reaches them: in the runner's own process (claimPlaneBrowsers
 *  with the run's slots, as adapter-run-spec.ts makes them), or from the run's own process over its channel (heldFor's
 *  planeBrowsers on the runner's end; `log` keeps what the runner says of the run). */
async function planes(t, store, claim, apart, log) {
  if (!apart) return claimPlaneBrowsers({ store, sealKey: SEAL_KEY, env: {}, slots: (runId) => browserSlotsOf(store, runId) }, { ...REVISION, id: "rev-b", agentId: "agent-b" }, claim, {});
  const reads = { claim, run: { agentId: "agent-b", revisionId: "rev-b", signInHanded: null }, launch: { input: { content: "Browse." } }, revision: REVISION, claimed: {} };
  const side = heldFor({ store, sealKey: SEAL_KEY, env: {}, data: "/nonexistent-data" }, reads, heldRedactor((text) => text), log);
  const [runnerEnd, childEnd] = duplexPair();
  const runner = new Channel(runnerEnd);
  const child = new Channel(childEnd);
  runner.expose("held", (method, args) => side.held[method](...args));
  t.after(async () => (await side.release(), runner.close(), child.close()));
  const planes = await child.remote("held").planeBrowsers();
  return { open: (vendor) => planes.open(vendor), release: () => side.release() };
}

for (const apart of [false, true]) {
  const where = apart ? "each run in a process of its own, over its channel" : "in the runner's own process";
  test(`one account under browsers 1: the second run's open is refused in capacity words, retryable, before the vendor is asked, and the first's close frees the slot: ${where}`, { timeout: 60_000 }, async (t) => {
    const { creates } = browserbase(t);
    const { store, runs } = await twoRuns(t);
    const lines = [];
    const log = (line) => void lines.push(line);
    const first = await (await planes(t, store, runs[0], apart, log)).open("browserbase");
    const second = claimBrowserProvider(await (await planes(t, store, runs[1], apart, log)).open("browserbase"));
    const slots = async () => (await store.settings.all({ prefix: browserSlotPrefix(ACCOUNT) })).map((row) => row.value.run);
    const id = await first.open("s1", 600);
    assert.deepEqual(await slots(), ["run-ws"], "the first run's session holds the account's one browser");
    // The run's browser tool (claimBrowserProvider, in the run's process) meets the refusal in its own words.
    const refused = await second.create(SPEC, new AbortController().signal).then(() => assert.fail("opened past the account's browsers"), (error) => error);
    assert.ok(refused instanceof BrowserFailureError, `a browser failure: ${refused?.stack ?? refused}`);
    assert.equal(refused.failure.code, "rate_limited");
    assert.equal(refused.failure.retryable, true);
    assert.equal(refused.failure.message, BROWSER_SLOTS_WORDS);
    assert.deepEqual(creates, ["sess-1"], "the vendor was asked for the first run's session alone");
    assert.deepEqual(await slots(), ["run-ws"], "the refused open took no slot");
    await first.close(id);
    assert.deepEqual(await slots(), [], "the close let the slot go");
    assert.ok((await second.create(SPEC, new AbortController().signal)).id, "the second run opens once the first closed");
    assert.deepEqual(await slots(), ["run-group"]);
    assert.deepEqual(lines.filter((line) => /asked the store for|may not/.test(line)), [], "nothing the run's process asked was refused");
  });
}
