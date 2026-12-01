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
  let made = 0;
  const known = (id) => sessions.has(id);
  const provider = {
    id: "local-chrome",
    version: "0",
    capabilities: () => ({ kind: "browser", lifetime: "vendor", maxLifetimeMs: 3_600_000, network: ["open"], groups: ["cdp"], browser: { timeout: "wall-clock" } }),
    check: () => [],
    list: async (labels = {}) => ({
      ok: true,
      value: [...sessions].filter(([, one]) => Object.entries(labels).every(([key, value]) => one.labels[key] === value)).map(([id, one]) => ({ ref: { id, name: id }, labels: one.labels, state: "running" })),
    }),
    create: async (spec) => {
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
      sessions.delete(ref.id);
      return { ok: true, value: undefined };
    },
    sessionUsage: async (ref) => {
      byId.push({ call: "usage", id: ref.id });
      return { ok: true, value: known(ref.id) ? { startedAt: "2026-12-01T00:00:00.000Z", endedAt: null, proxyBytes: 0 } : undefined };
    },
  };
  return { provider, byId, sessions };
}

/** The agent's browser computer for a claim of RUN, over `provider`. */
async function claimed(provider) {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-claim-browser-scoped-")));
  dirs.push(dir);
  const store = { agents: { revision: async () => undefined }, sealedKeys: { get: async () => undefined, put: async () => {}, remove: async () => {}, all: async () => [] }, computerLedger: { put: async () => {}, get: async () => undefined, list: async () => [], remove: async () => {} } };
  const claim = await computerForClaim(
    { runId: RUN, epoch: 1, computer: { kind: "browser", provider: "local-chrome" } },
    store,
    { mode: 1, kinds: KINDS, sealKey: Buffer.alloc(32, 7), providers: { "local-chrome": () => provider }, spec: () => ({ image: "browser", lifetimeMs: 600_000, network: "open" }), workspace: localWorkspace(dir), check: { readBackOf, epoch: 1 } },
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
