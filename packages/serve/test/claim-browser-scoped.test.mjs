// The agent's own browser computer (computer-for-claim.ts: a computer of kind browser, opened through claimBrowser on the
// server's Settings → Computers keys, which every owner on the server shares) reaches only its run's sessions, as the tool
// plane's browser does (runner/plane-browser.ts). A session id is the claim's when the claim made it, found it under its
// tag, swept it as an older claim's, or the vendor lists it under the run's label. Any other id, another run's above all,
// is answered as a session the vendor does not know: no CDP URL, not running, no usage, nothing to close, and the vendor
// is never asked about it by id. The provider is a stand-in in the computer module's shape that lists by labels, as
// Browserbase and Kernel do, and records each call it is asked by id. No vendor, no key.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readBackOf, RUN_LABEL } from "@parcha/agentrun-computer";
import { computerForClaim, localWorkspace } from "../dist/workspace/index.js";
import { KINDS } from "./workspace-kinds-fixture.mjs";

const dirs = [];
const closers = [];
after(async () => {
  for (const close of closers) await close();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const RUN = "run-own";
const OTHER = "sess-of-another-run";
const OLDER = "sess-own-listed";

/** A browser vendor in the computer module's shape: its sessions by id with their labels, a listing filtered by labels,
 *  and every call that names a session id kept in `byId`. */
function vendor() {
  const sessions = new Map([
    [OTHER, { labels: { [RUN_LABEL]: "run-someone-else" }, url: "wss://browser.example.test/?signingKey=signed-of-another-run" }],
    // The run's own session that this claim neither made nor found: listed under the run's label.
    [OLDER, { labels: { [RUN_LABEL]: RUN }, url: "wss://browser.example.test/?signingKey=signed-own-listed" }],
  ]);
  const byId = [];
  const creates = [];
  // A session's usage stays readable after it ends, as a vendor's bill does: what a swept session's charge is read from.
  const ended = new Set();
  let made = 0;
  const known = (id) => sessions.has(id);
  const provider = {
    id: "local-chrome",
    version: "0",
    capabilities: () => ({ kind: "browser", lifetime: "vendor", maxLifetimeMs: 3_600_000, network: ["open"], groups: ["cdp"], browser: { timeout: "wall-clock", profiles: { settleMs: 0 } } }),
    check: () => [],
    list: async (labels = {}) => ({
      ok: true,
      value: [...sessions].filter(([, one]) => Object.entries(labels).every(([key, value]) => one.labels[key] === value)).map(([id, one]) => ({ ref: { id, name: id }, labels: one.labels, state: "running" })),
    }),
    create: async (spec) => {
      creates.push(structuredClone(spec));
      const id = `sess-made-${++made}`;
      sessions.set(id, { labels: { ...spec.labels }, url: `wss://browser.example.test/?signingKey=signed-${id}` });
      return { ok: true, value: { id, name: id } };
    },
    connect: async (ref) => {
      byId.push({ call: "connect", id: ref.id });
      if (!known(ref.id)) return { ok: false, error: { code: "not_found", message: "no such session" } };
      return { ok: true, value: { client: { close() {} }, hello: { version: "0", kind: "browser", groups: ["cdp"] }, cdp: { url: sessions.get(ref.id).url }, close: async () => {} } };
    },
    attach: async (ref) => {
      byId.push({ call: "attach", id: ref.id });
      if (!known(ref.id)) return { ok: false, error: { code: "not_found", message: "no such session" } };
      return { ok: true, value: { id: ref.id, name: ref.id, spec: { image: "chromium", user: "unknown", network: "open", kind: "browser" } } };
    },
    release: async (ref) => {
      byId.push({ call: "release", id: ref.id });
      if (sessions.delete(ref.id)) ended.add(ref.id);
      return { ok: true, value: undefined };
    },
    sessionUsage: async (ref) => {
      byId.push({ call: "usage", id: ref.id });
      if (ended.has(ref.id)) return { ok: true, value: { startedAt: "2026-12-01T00:00:00.000Z", endedAt: "2026-12-01T00:05:00.000Z", proxyBytes: 7 } };
      return { ok: true, value: known(ref.id) ? { startedAt: "2026-12-01T00:00:00.000Z", endedAt: null, proxyBytes: 0 } : undefined };
    },
  };
  return { provider, byId, sessions, creates };
}

/** The agent's browser computer for a claim of RUN at `epoch`, over `provider`; `signIn`: the sign-in the runner handed
 *  the run (ComputerForClaimDeps.signIn), none when absent. */
async function claimed(provider, { epoch = 1, signIn } = {}) {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-claim-browser-scoped-")));
  dirs.push(dir);
  const store = { agents: { revision: async () => undefined }, sealedKeys: { get: async () => undefined, put: async () => {}, remove: async () => {}, all: async () => [] }, computerLedger: { put: async () => {}, get: async () => undefined, list: async () => [], remove: async () => {} } };
  const claim = await computerForClaim(
    { runId: RUN, epoch, computer: { kind: "browser", provider: "local-chrome" } },
    store,
    { mode: 1, kinds: KINDS, sealKey: Buffer.alloc(32, 7), providers: { "local-chrome": () => provider }, spec: () => ({ image: "browser", lifetimeMs: 600_000, network: "open" }), workspace: localWorkspace(dir), check: { readBackOf, epoch }, ...(signIn ? { signIn } : {}) },
  );
  closers.push(() => claim.release());
  return claim.computer.browser;
}

test("the agent's browser computer answers another run's session id as one its vendor does not know, and never asks the vendor about it", async () => {
  const { provider, byId, sessions } = vendor();
  const browser = await claimed(provider);
  const url = await browser.url(OTHER).then((u) => `URL ${u}`, (error) => `ERR ${error.message}`);
  assert.doesNotMatch(url, /signed-of-another-run/, "another run's signed CDP URL is not handed over");
  assert.match(url, /no session of this run has that id/);
  assert.equal(await browser.running(OTHER), false, "another run's session is not running for this run");
  assert.equal(typeof browser.usage, "function", "the stand-in offers usage");
  assert.equal(await browser.usage(OTHER), undefined, "no usage of another run's session");
  await browser.close(OTHER);
  assert.ok(sessions.has(OTHER), "another run's session is not ended");
  assert.deepEqual(byId.filter((one) => one.id === OTHER), [], "the vendor is never asked about another run's id");
});

test("the agent's browser computer still reaches the run's own sessions: one it made, and one the vendor lists under the run", async () => {
  const { provider, byId, sessions } = vendor();
  const browser = await claimed(provider);
  const own = await browser.open("ar-run-own-1", 600);
  assert.match(await browser.url(own), new RegExp(`signed-${own}`));
  assert.equal(await browser.running(own), true);
  assert.deepEqual(await browser.usage(own), { startedAt: "2026-12-01T00:00:00.000Z", endedAt: null, proxyBytes: 0 });
  await browser.close(own);
  assert.ok(!sessions.has(own), "its own session is ended");
  assert.deepEqual(byId.filter((one) => one.id === own && one.call === "release"), [{ call: "release", id: own }]);
  // A session of the run this claim did not make (an earlier process's, say): the vendor lists it under the run's label.
  assert.match(await browser.url(OLDER), /signed-own-listed/);
  assert.equal(await browser.running(OLDER), true);
});

test("another run's id is refused even when its session carries every label the run's own sessions carry but the run's, and the run's own lookup finds its own", async () => {
  const { provider, byId, sessions } = vendor();
  const browser = await claimed(provider);
  const own = await browser.open("ar-run-own-1", 600);
  // Another run's session made under the same vendor account with this run's labels (its epoch, its tag, the module's
  // own) and another run's: what a leaked id from a run of another owner looks like at the vendor.
  const LEAKED = "sess-leaked-same-labels";
  sessions.set(LEAKED, { labels: { ...sessions.get(own).labels, [RUN_LABEL]: "run-someone-else" }, url: "wss://browser.example.test/?signingKey=signed-leaked" });
  assert.deepEqual(Object.keys(sessions.get(LEAKED).labels).sort(), Object.keys(sessions.get(own).labels).sort(), "the leaked session carries the same label keys");
  // The run's own lookup by its labels lists its own sessions, never the leaked one.
  assert.deepEqual((await provider.list({ [RUN_LABEL]: RUN })).value.map((one) => one.ref.id).sort(), [OLDER, own].sort());
  assert.deepEqual(await browser.find("ar-run-own-1"), [own], "a find by the same tag finds the run's own alone");
  const url = await browser.url(LEAKED).then((u) => `URL ${u}`, (error) => `ERR ${error.message}`);
  assert.doesNotMatch(url, /signed-leaked/);
  assert.match(url, /no session of this run has that id/);
  assert.equal(await browser.running(LEAKED), false);
  assert.equal(await browser.usage(LEAKED), undefined);
  await browser.close(LEAKED);
  assert.ok(sessions.has(LEAKED), "the leaked session is not ended");
  assert.deepEqual(byId.filter((one) => one.id === LEAKED), [], "the vendor is never asked about the leaked id");
  assert.match(await browser.url(own), new RegExp(`signed-${own}`), "the run's own session still answers");
});

// A session's profile (a saved sign-in at the vendor: a Browserbase context, a Kernel profile) is the sign-in the runner
// handed the run for the vendor, pointer and save alike, or none, as on the plane's browser. The pointers are fake.
const HANDED = { ref: "ctx-own-not-a-secret-canary-1", save: false };
const handed = (vendor) => (vendor === "local-chrome" ? HANDED : undefined);
const opened = (browser, profile) => browser.open("ar-run-own-1", 60, { profile }).then((id) => `OPENED ${id}`, (error) => `REFUSED ${error.message}`);

const REFUSED = /^REFUSED .*not the sign-in this run was handed/;
const FOREIGN = "ctx-of-another-agent-not-a-secret-canary-2";
const FORGOTTEN = "ctx-own-forgotten-not-a-secret-canary-3";

test("(a) with a sign-in handed, another agent's pointer is refused and no session is made", async () => {
  const { provider, creates } = vendor();
  const browser = await claimed(provider, { signIn: handed });
  for (const save of [false, true]) assert.match(await opened(browser, { pointer: FOREIGN, save }), REFUSED);
  assert.equal(creates.length, 0, "no session was made");
});

test("(b) the handed pointer with save on, when the run was handed it with save off, is refused and no session is made", async () => {
  const { provider, creates } = vendor();
  const browser = await claimed(provider, { signIn: handed });
  assert.match(await opened(browser, { pointer: HANDED.ref, save: true }), REFUSED);
  assert.equal(creates.length, 0, "no session was made");
});

test("(c) with no sign-in handed to the run, no profile opens, the pointer the agent holds included; a session with no profile still opens", async () => {
  const { provider, creates } = vendor();
  const browser = await claimed(provider);
  for (const pointer of [FOREIGN, HANDED.ref]) for (const save of [false, true]) assert.match(await opened(browser, { pointer, save }), REFUSED, `${pointer} save:${save}`);
  assert.equal(creates.length, 0, "no session was made");
  assert.match(await opened(browser, undefined), /^OPENED /, "a session with no profile still opens");
});

test("(d) a pointer the agent forgot is refused and no session is made", async () => {
  const { provider, creates } = vendor();
  const browser = await claimed(provider, { signIn: handed });
  for (const save of [false, true]) assert.match(await opened(browser, { pointer: FORGOTTEN, save }), REFUSED);
  assert.equal(creates.length, 0, "no session was made");
});

test("(e) the sign-in handed to the run, pointer and save alike, opens, and the vendor gets that profile", async () => {
  const { provider, creates } = vendor();
  const browser = await claimed(provider, { signIn: handed });
  assert.match(await opened(browser, { pointer: HANDED.ref, save: HANDED.save }), /^OPENED /);
  assert.deepEqual(creates.map((one) => one.browser?.profile), [{ pointer: HANDED.ref, save: HANDED.save }]);
});

test("another run's session's downloads are neither listed nor read, and the vendor is never asked for them; the run's own still list", async () => {
  const { provider, byId, sessions } = vendor();
  const caps = provider.capabilities;
  provider.capabilities = () => {
    const c = caps();
    return { ...c, browser: { ...c.browser, downloads: { path: "/tmp/downloads" } } };
  };
  provider.downloads = {
    list: async (ref) => (byId.push({ call: "downloads.list", id: ref.id }), { ok: true, value: [{ name: `file-of-${ref.id}`, size: 1 }] }),
    read: async (ref, name) => (byId.push({ call: "downloads.read", id: ref.id }), { ok: true, value: (async function* () { yield new TextEncoder().encode(`bytes of ${ref.id}/${name}`); })() }),
  };
  const browser = await claimed(provider);
  assert.equal(typeof browser.downloads?.list, "function", "the stand-in keeps downloads");
  assert.match(await browser.downloads.list(OTHER).then((v) => `LIST ${JSON.stringify(v)}`, (e) => `ERR ${e.message}`), /^ERR .*no session of this run has that id/);
  assert.match(await browser.downloads.read(OTHER, "x", 1024).then(() => "READ", (e) => `ERR ${e.message}`), /^ERR .*no session of this run has that id/);
  assert.deepEqual(byId.filter((one) => one.id === OTHER), []);
  assert.match(JSON.stringify(await browser.downloads.list(OLDER)), /file-of-sess-own-listed/);
  assert.ok(sessions.has(OTHER));
});

test("another run's id that is a case variant or a prefix of the run's own listed id is still another run's", async () => {
  const { provider, byId, sessions } = vendor();
  const near = [OLDER.toUpperCase(), OLDER.slice(0, 8), OLDER.slice(0, -1)];
  for (const id of near) sessions.set(id, { labels: { [RUN_LABEL]: "run-someone-else" }, url: `wss://browser.example.test/?signingKey=signed-other-${id}` });
  const browser = await claimed(provider);
  for (const id of near) {
    assert.match(await browser.url(id).then((u) => `URL ${u}`, (e) => `ERR ${e.message}`), /^ERR .*no session of this run has that id/, id);
    assert.equal(await browser.running(id), false, id);
  }
  assert.deepEqual(byId.filter((one) => near.includes(one.id)), [], "the vendor is asked about none of them by id");
});

test("a session the claim swept as an older claim's is the run's: its usage still reads, so what it owes is charged", async () => {
  const { provider, sessions } = vendor();
  const SWEPT = "sess-own-older-claim";
  sessions.set(SWEPT, { labels: { [RUN_LABEL]: RUN, "agentrun.epoch": "1" }, url: "wss://browser.example.test/?signingKey=signed-swept" });
  const browser = await claimed(provider, { epoch: 2 });
  assert.ok(browser.sweptOlder?.has(SWEPT), "the claim swept it");
  assert.ok(!sessions.has(SWEPT), "it is ended at the vendor");
  assert.deepEqual(await browser.usage(SWEPT), { startedAt: "2026-12-01T00:00:00.000Z", endedAt: "2026-12-01T00:05:00.000Z", proxyBytes: 7 }, "its usage is read");
});
