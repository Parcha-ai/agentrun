// A Browser computer at its claim (computer-for-claim.ts), with no launch of the server's own: the claim makes nothing.
// It gives the run's browser tool the provider (ClaimBrowser), through which the tool opens each session at its call,
// under the run's labels and its tag, reads its CDP URL through the provider's connect at each attach, and releases it
// when it lets go, so a session lives, and is booked, only while the tool holds it. The claim's release lets go of any
// session the tool left open. Before, every such claim was refused ("it gave no CDP connection"). Browserbase, Kernel
// and the local Chrome take the one path; each provider is a stand-in in the computer module's shape. And the browser
// tool's provider over it (browser-computer.ts): its target dials the provider's URL; a session the provider says is
// gone reads as gone.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readBackOf } from "@parcha/agentrun-computer";
import { liveViewProvider } from "@parcha/pi-browser/live-view";
import { claimBrowserProvider } from "../dist/browser-computer.js";
import { putSealedKey } from "../dist/server-keys.js";
import { computerForClaim, localWorkspace } from "../dist/workspace/index.js";
import { KINDS } from "./workspace-kinds-fixture.mjs";

const SERVER = "0123456789ab";
const OTHER_SERVER = "fedcba987654";

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

/** Whose run each claim here is (computer-for-claim.ts ClaimIdentity). A browser session carries its server and its run's
 *  start beside the run's labels, as every computer of the claim does. */
const WHOSE = { server: "0123456789ab", startedAt: 1_764_547_200_000 };
/** The labels a session of the run `runId` at `epoch` carries, of `whose` server and start. */
const sessionLabels = (runId, epoch, whose = WHOSE) => ({ "agentrun.run": runId, "agentrun.epoch": String(epoch), "agentrun.run.server": whose.server, "agentrun.run.start": String(whose.startedAt) });

/** A browser provider in the computer module's shape: each create a session under its labels, its connect handing over
 *  `url` as its CDP target (as Browserbase's, Kernel's and the local Chrome's do) or `gone` once it has ended. */
function browserProvider(id, url, record) {
  return {
    id,
    version: "0",
    capabilities: () => ({ lifetime: id === "local-chrome" ? "janitor" : "vendor", maxLifetimeMs: 3_600_000, network: ["open"], groups: ["cdp"] }),
    check: () => [],
    async list(labels) {
      const held = record.created.filter((one) => !record.released.some(([released]) => released === one.id) && Object.entries(labels).every(([name, value]) => one.labels[name] === value));
      return { ok: true, value: held.map((one) => ({ ref: { id: one.id, name: one.id }, labels: one.labels, state: "running", network: "open" })) };
    },
    async create(spec) {
      const made = `${id}-${record.created.length + 1}`;
      record.created.push({ id: made, labels: spec.labels, lifetimeMs: spec.lifetimeMs, ...(spec.browser ? { browser: spec.browser } : {}) });
      return { ok: true, value: { id: made, name: made } };
    },
    async connect(ref) {
      record.connects += 1;
      if (record.released.some(([released]) => released === ref.id)) return { ok: false, error: { code: "gone", message: `the ${id} session ${ref.id} has ended` } };
      return { ok: true, value: { client: { close() {} }, hello: { version: "0", kind: "browser", groups: ["cdp"] }, cdp: { url }, close: async () => {} } };
    },
    async attach(ref) {
      if (!record.created.some((one) => one.id === ref.id)) return { ok: false, error: { code: "not_found", message: `no ${id} session ${ref.id}` } };
      if (record.released.some(([released]) => released === ref.id)) return { ok: false, error: { code: "gone", message: `the ${id} session ${ref.id} has ended` } };
      return { ok: true, value: { id: ref.id, name: ref.id, spec: { image: "chromium", user: "unknown", network: "open", kind: "browser" } } };
    },
    async release(ref, how) {
      record.released.push([ref.id, how]);
      return { ok: true, value: undefined };
    },
  };
}

for (const [provider, keys, url] of [
  ["browserbase", { BROWSERBASE_API_KEY: "bb-test", BROWSERBASE_PROJECT_ID: "proj-test" }, "wss://connect.browserbase.test/?signingKey=SECRET-bb"],
  ["kernel", { KERNEL_API_KEY: "kn-test" }, "wss://cdp.kernel.test/browser/k1?jwt=SECRET-kn"],
  ["local-chrome", {}, "ws://127.0.0.1:9222/devtools/browser/abc"],
]) {
  test(`a ${provider} browser computer: the claim makes nothing; the browser tool opens, attaches to and releases each session through its provider, and the claim's release lets go of what it left`, async () => {
    const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-claim-browser-")));
    dirs.push(dir);
    const root = join(dir, "work");
    mkdirSync(root);
    const sealed = new Map();
    const store = {
      settings: { putIfAbsent: async () => ({ v: 1, id: SERVER }), remove: async () => {} },
      agents: { revision: async () => undefined },
      sealedKeys: { get: async (name) => sealed.get(name), put: async (name, value) => void sealed.set(name, value), remove: async (name) => void sealed.delete(name), all: async () => [...sealed].map(([name]) => ({ name })) },
      computerLedger: { put: async () => {}, get: async () => undefined, list: async () => [], remove: async () => {} },
    };
    const sealKey = randomBytes(32);
    for (const [name, value] of Object.entries(keys)) await putSealedKey(store, sealKey, name, value);
    const record = { created: [], released: [], connects: 0 };
    const providers = { [provider]: () => browserProvider(provider, url, record) };
    const spec = () => ({ image: "browser", lifetimeMs: 600_000, network: "open" });

    const answer = await computerForClaim({ runId: "run-1", epoch: 2, ...WHOSE, computer: { kind: "browser", provider } }, store, { mode: 1, kinds: KINDS, sealKey, providers, spec, workspace: localWorkspace(root), check: { readBackOf, epoch: 2 } });
    assert.equal(answer.computer?.kind, "browser");
    assert.deepEqual(record.created, [], "the claim makes no session");
    const sessions = claimBrowserProvider(answer.computer.browser);
    assert.equal(sessions.name, provider);
    assert.equal(answer.computer.browser.maxLifetimeS, 600);
    assert.deepEqual(answer.computer.browser.features, { timeout: "wall-clock" }, "a provider that declares no session features ends its sessions on a wall clock");

    // The tool's first call: a session under the run's labels and its tag, living no longer than custody asks, at its viewport.
    const session = (tag, maxLifetimeS) => ({ tag, maxLifetimeS, idleTimeoutS: 60, proxies: false, verified: false, captcha: false, viewport: { width: 1288, height: 711 }, metadata: {} });
    const first = await sessions.create(session("ar-run-1-1", 120), new AbortController().signal);
    assert.deepEqual(first, { id: `${provider}-1`, tag: "ar-run-1-1" });
    assert.deepEqual(record.created, [{ id: `${provider}-1`, labels: { ...sessionLabels("run-1", 2), "agentrun.session": "ar-run-1-1" }, lifetimeMs: 120_000, browser: { viewport: { width: 1288, height: 711 } } }]);
    assert.deepEqual(await sessions.findByTag("ar-run-1-1"), [first], "a create whose answer was lost is found by its tag");
    const atStart = record.connects;
    const target = await sessions.attach(first);
    assert.equal(record.connects, atStart + 1, "each attach asks the provider's connect");
    assert.equal(target.sdkCdpUrl, url, "the driver and the live view dial the URL the provider handed over");
    assert.equal(await sessions.status(first), "running");

    // The tool lets it go: the computer is released then, not at the run's end.
    await sessions.release(first);
    assert.deepEqual(record.released, [[`${provider}-1`, "delete"]]);
    assert.equal(await sessions.status(first), "gone", "a session its provider says has ended is gone");

    // A session the tool left open is let go with the claim, once.
    const second = await sessions.create(session("ar-run-1-2", 6_000), new AbortController().signal);
    assert.equal(record.created[1].lifetimeMs, 600_000, "never past the computer's own lifetime");
    const sweptIds = [];
    if (provider !== "local-chrome") {
      const tag = "ar-run-1-1";
      record.created.push(
        { id: "here", labels: { ...sessionLabels("run-1", 2), "agentrun.session": tag } },
        { id: "legacy", labels: { "agentrun.run": "run-1", "agentrun.epoch": "2", "agentrun.session": tag } },
        { id: "elsewhere", labels: { ...sessionLabels("run-1", 2, { ...WHOSE, server: OTHER_SERVER }), "agentrun.session": tag } },
      );
      assert.deepEqual((await sessions.findByTag(tag)).map(({ id }) => id), ["here"]);
      const swept = await answer.computer.browser.releaseUnheld(() => ({ ids: new Set([second.id]), tags: new Set() }));
      sweptIds.push(...swept.released.map(({ id }) => id));
      assert.deepEqual(sweptIds, ["here"]);
    }
    await answer.release();
    await answer.release();
    assert.deepEqual(record.released, [[first.id, "delete"], ...sweptIds.map((id) => [id, "delete"]), [second.id, "delete"]]);
  });
}

test("a browser computer's live view rides the session the browser tool opened: one session per claim with the view open, and the desktop's viewer is never opened for it", async () => {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-claim-browser-view-")));
  dirs.push(dir);
  const root = join(dir, "work");
  mkdirSync(root);
  const store = {
    agents: { revision: async () => undefined },
    sealedKeys: { get: async () => undefined, put: async () => {}, remove: async () => {}, all: async () => [] },
    computerLedger: { put: async () => {}, get: async () => undefined, list: async () => [], remove: async () => {} },
  };
  const url = "ws://127.0.0.1:9222/devtools/browser/abc";
  const record = { created: [], released: [], connects: 0 };
  const viewers = [];
  const answer = await computerForClaim({ runId: "run-1", epoch: 2, ...WHOSE, computer: { kind: "browser", provider: "local-chrome" } }, store, {
    mode: 1, kinds: KINDS, sealKey: randomBytes(32), providers: { "local-chrome": () => browserProvider("local-chrome", url, record) },
    spec: () => ({ image: "browser", lifetimeMs: 600_000, network: "open" }), workspace: localWorkspace(root), check: { readBackOf, epoch: 2 },
    // The desktop's and phone's viewer (computer-live.ts): never for a browser, whose view is the browser tool's own.
    openComputerView: async (opened) => (viewers.push(opened), { ok: false, refused: "unused", message: "unused" }),
  });
  // The run's browser tool's provider, with pi-browser's live view over it, as the runner wraps it; its host records each
  // view it opens and the CDP URL it was handed.
  const opened = [];
  const host = { known: (tag) => opened.find((one) => one.tag === tag)?.view ?? null, open: async (tag, cdpUrl) => { const view = { fullscreen: `http://127.0.0.1:1/v/${tag}` }; opened.push({ tag, cdpUrl, view }); return view; }, release: async () => {} };
  const sessions = liveViewProvider(claimBrowserProvider(answer.computer.browser), host);
  // The tool's first call opens the claim's one session; its driver attaches; a person opens the live view, twice.
  const session = await sessions.create({ tag: "ar-run-1-1", maxLifetimeS: 120, idleTimeoutS: 60, proxies: false, verified: false, captcha: false, viewport: { width: 1288, height: 711 }, metadata: {} }, new AbortController().signal);
  await sessions.attach(session);
  const view = await sessions.liveView(session);
  assert.equal(await sessions.liveView(session), view, "a second look is the same view");
  assert.equal(record.created.length, 1, "one session for the claim, the live view open: the view opens none of its own");
  assert.deepEqual(opened.map(({ tag, cdpUrl }) => [tag, cdpUrl]), [["ar-run-1-1", url]], "the view dials the tool's own session");
  assert.deepEqual(viewers, [], "no desktop viewer for a browser");
  await sessions.release(session);
  await answer.release();
  assert.deepEqual(record.released, [["local-chrome-1", "delete"]], "and that one session is let go once");
});

test("a browser computer's claim releases this server's run's sessions of a lower epoch first and hands each one it released, with when its sweep answered, to the browser tool (sweptOlder), so an owed one is charged to then; another server's session of the run id, and one of this server's earlier run of the id, are left", async () => {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-claim-browser-swept-")));
  dirs.push(dir);
  const root = join(dir, "work");
  mkdirSync(root);
  const store = {
    agents: { revision: async () => undefined },
    sealedKeys: { get: async () => undefined, put: async () => {}, remove: async () => {}, all: async () => [] },
    computerLedger: { put: async () => {}, get: async () => undefined, list: async () => [], remove: async () => {} },
  };
  // An earlier claim's session (epoch 1) its runner never let go, and another run's, which is never touched; and of the
  // same run id at epoch 1, another server's run's session and this server's earlier run's (removed and made again),
  // which are not this claim's to end either.
  const record = {
    created: [
      { id: "left-1", labels: { ...sessionLabels("run-1", 1), "agentrun.session": "ar-run-1-1" } },
      { id: "other-1", labels: sessionLabels("run-2", 1) },
      { id: "foreign-1", labels: { ...sessionLabels("run-1", 1, { ...WHOSE, server: "ba9876543210" }), "agentrun.session": "ar-run-1-1" } },
      { id: "earlier-1", labels: { ...sessionLabels("run-1", 1, { ...WHOSE, startedAt: WHOSE.startedAt - 3_600_000 }), "agentrun.session": "ar-run-1-1" } },
    ],
    released: [],
    connects: 0,
  };
  const claim = (epoch) => computerForClaim({ runId: "run-1", epoch, ...WHOSE, computer: { kind: "browser", provider: "local-chrome" } }, store, {
    mode: 1, kinds: KINDS, sealKey: randomBytes(32), providers: { "local-chrome": () => browserProvider("local-chrome", "ws://127.0.0.1:9222/devtools/browser/abc", record) },
    spec: () => ({ image: "browser", lifetimeMs: 600_000, network: "open" }), workspace: localWorkspace(root), check: { readBackOf, epoch },
  });
  const before = Date.now();
  const answer = await claim(2);
  assert.deepEqual(record.released, [["left-1", "delete"]]);
  const swept = answer.computer.browser.sweptOlder;
  assert.deepEqual([...swept.keys()], ["left-1"]);
  const at = Date.parse(swept.get("left-1"));
  assert.ok(at >= before && at <= Date.now(), swept.get("left-1"));
  await answer.release();
  const next = await claim(3);
  assert.equal(next.computer.browser.sweptOlder, undefined, "a sweep that released none hands nothing over");
  await next.release();
});

test("a browser claim accepts only its active assignments, including recovery from a provider listing", async () => {
  const { claimBrowser } = await import("../dist/workspace/computer-for-claim.js");
  const labels = sessionLabels("own", 2);
  const record = { created: [], released: [], connects: 0 };
  const provider = browserProvider("kernel", "wss://browser.test/local", record);
  const target = claimBrowser(provider, { image: "browser", lifetimeMs: 60000, labels }, SERVER);
  const { browser } = target;
  const mine = await browser.open("current", 30);
  assert.deepEqual(await browser.cdp(mine), { url: "wss://browser.test/local" });
  const saved = (id, scope) => ({ id, labels: { ...scope, "agentrun.session": "saved" } });
  record.created.push(saved("recover", labels), saved("other", sessionLabels("other", 2)), saved("prior", sessionLabels("own", 1)));
  const list = provider.list;
  provider.list = () => list({});
  assert.deepEqual(await browser.find("saved"), ["recover"]);
  assert.equal(await browser.running("recover"), true);
  for (const id of ["other", "prior", "absent"]) {
    assert.equal(await browser.running(id), false);
    await assert.rejects(browser.cdp(id), { code: "not_found" });
    await browser.close(id);
  }
  assert.equal(record.connects, 1);
  assert.deepEqual(record.released, []);
  await browser.close(mine);
  await assert.rejects(browser.cdp(mine), { code: "not_found" });
  await target.release();
  await assert.rejects(browser.open("late", 30), { code: "not_found" });
  await assert.rejects(browser.cdp("recover"), { code: "not_found" });
  assert.equal(record.connects, 1);
});

test("a browser claim hands over its provider's whole CDP target: the headers and the message limit beside the address", async () => {
  const { claimBrowser } = await import("../dist/workspace/computer-for-claim.js");
  const record = { created: [], released: [], connects: 0 };
  const provider = browserProvider("kernel", "wss://browser.test/local", record);
  const cdp = { url: "wss://browser.test/local", headers: { Authorization: "Bearer cdp-header-sentinel" }, maxMessageBytes: 4_096 };
  const connect = provider.connect;
  provider.connect = async (ref) => { const got = await connect(ref); return { ...got, value: { ...got.value, cdp } }; };
  const target = claimBrowser(provider, { image: "browser", lifetimeMs: 60000, labels: sessionLabels("own", 2) }, SERVER);
  assert.deepEqual(await target.browser.cdp(await target.browser.open("current", 30)), cdp);
  await target.release();
});

test("a release during connect discards the pending browser address", async () => {
  const { claimBrowser } = await import("../dist/workspace/computer-for-claim.js");
  const record = { created: [], released: [], connects: 0 };
  const provider = browserProvider("kernel", "wss://browser.test/local", record);
  const target = claimBrowser(provider, { image: "browser", lifetimeMs: 60000, labels: sessionLabels("own", 2) }, SERVER);
  const id = await target.browser.open("current", 30);
  const start = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const connect = provider.connect;
  provider.connect = async ref => { const result = await connect(ref); start.resolve(); await finish.promise; return result; };
  const pending = target.browser.cdp(id);
  await start.promise;
  await target.release();
  finish.resolve();
  await assert.rejects(pending, { code: "not_found" });
});

test("a saved release records final usage after the provider drops the session from its live list", async (t) => {
  const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
  const { createModels } = await import("@earendil-works/pi-ai/models");
  const { createRegistry, defineDoc, Harness } = await import("@earendil-works/pi-durable");
  const { sessionEnds, browserSessionsOf } = await import("../dist/browser-sessions.js");
  const { agentWithRevision, storeOn } = await import("./store-helpers.mjs");
  const { launchBody } = await import("../dist/run-launch.js");
  const { store, dir, clock } = await storeOn(t);
  await agentWithRevision(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: launchBody({ input: { content: "Browse." }, title: "t", place: { mode: "runner" }, harness: "pi" }) });
  const first = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const inventory = defineDoc({ kind: "browser.inventory", version: 1, scope: "session", initial: () => ({ rows: {} }), checkpointWhen: () => false });
  const harness = await Harness.open(store.journal(first), { models: createModels(), registry: createRegistry(), onReport() {} }, ctx);
  try {
    const { id } = await harness.root(ctx);
    await harness.commit(async (tx) => {
      const { rows } = await tx.doc(inventory);
      rows.saved = { tag: "saved", conversationId: id, provider: "browserbase", resourceId: "ended", state: "releasing" };
      rows.other = { tag: "other", conversationId: id, provider: "kernel", resourceId: "different", state: "releasing" };
    }, ctx);
  } finally {
    await harness.close(ctx);
  }
  clock.now += 61_000;
  const next = await store.claim("run-1", "runner-b", { leaseMs: 60_000 });
  const record = { created: [], released: [], connects: 0 };
  const provider = browserProvider("browserbase", "wss://browser.test/local", record);
  const caps = provider.capabilities();
  provider.capabilities = () => ({ ...caps, kind: "browser", browser: { timeout: "wall-clock" } });
  const reads = [];
  const startedAt = "2026-01-01T12:00:00.000Z";
  const endedAt = "2026-01-01T12:01:00.000Z";
  provider.sessionUsage = async ({ id }) => {
    reads.push(id);
    return { ok: true, value: { startedAt, endedAt, proxyBytes: 1234 } };
  };
  const sealKey = randomBytes(32);
  await putSealedKey(store, sealKey, "BROWSERBASE_API_KEY", "fake-key");
  await putSealedKey(store, sealKey, "BROWSERBASE_PROJECT_ID", "fake-project");
  const answer = await computerForClaim({ runId: next.runId, epoch: next.epoch, ...WHOSE, computer: { kind: "browser", provider: "browserbase" } }, store, {
    mode: 1, kinds: KINDS, sealKey, providers: { browserbase: () => provider }, workspace: localWorkspace(dir),
    spec: () => ({ image: "browser", lifetimeMs: 600_000, network: "open" }), check: { readBackOf, epoch: next.epoch },
  });
  t.after(() => answer.release());
  const { browser } = answer.computer;
  assert.equal(browser.sweptOlder, undefined);
  assert.equal(await browser.running("ended"), false);
  await assert.rejects(browser.cdp("ended"), { code: "not_found" });
  await browser.close("ended");
  assert.equal(await browser.usage("different"), undefined);
  assert.equal(await browser.usage("unknown"), undefined);
  const { runEntries } = await import("../dist/store-reads/journal.js");
  const { planeBrowsersOn } = await import("../dist/runner/plane-browser.js");
  const plane = planeBrowsersOn({}, {}, { ...WHOSE, runId: next.runId, epoch: next.epoch }, { store, provider: async () => provider });
  t.after(() => plane.release());
  const handle = await plane.open("browserbase");
  const resumed = await Harness.open(store.journal(next), { models: createModels(), registry: createRegistry(), onReport() {} }, ctx);
  try {
    await resumed.commit(async (tx) => { delete (await tx.doc(inventory)).rows.saved; }, ctx);
    const end = sessionEnds({ usage: browser.usage, commit: (change) => resumed.commit(change, ctx) });
    await end({ tag: "saved", resourceId: "ended", provider: "browserbase", createdAt: startedAt, endedAt, releaseReason: "close" }, 1);
  } finally {
    await resumed.close(ctx);
  }
  const [line] = browserSessionsOf(await runEntries(store, next.runId, ctx));
  assert.equal(line.provider_record_status, "read");
  assert.deepEqual(line.provider_record, { started_at: startedAt, ended_at: endedAt, proxy_bytes: 1234 });
  assert.deepEqual(reads, ["ended"]);
  assert.equal((await handle.usage("ended")).proxyBytes, 1234);
  assert.equal(await handle.usage("different"), undefined);
  await assert.rejects(handle.cdp("ended"), /no session of this run/);
  assert.deepEqual(reads, ["ended", "ended"]);
  assert.deepEqual(record.released, []);
  assert.equal(record.connects, 0);
});
