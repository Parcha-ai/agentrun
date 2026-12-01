// A code node runs its owner's JavaScript in the run's own process, unsandboxed, on a server that allows code nodes
// (--allow-code-nodes, AGENTRUN_SERVE_CODE_NODES=1; dsl code-exec.ts). That process reaches its runner through one
// channel (run-channel.ts), and through it the claim's computer (run-child-host.ts heldFor `computer`): an agent's browser
// computer on the server's Settings → Computers keys, the one vendor account every owner on the server shares. So a code
// node in owner B's run that holds the id of a session of owner A's run asks the runner about it through B's claim. Here
// the runner's side is heldFor, exposed on one end of a channel as run-child-host.ts exposes it, and the run's process is
// this one, the channel's other end set as its runner seam (held.ts setHeld) as run-child.ts sets it. The code node's own
// text is compiled as the DSL compiles a code node (compileTransform) and run. It is refused: no CDP URL, not running, no
// usage, nothing ended, and the vendor is never asked about A's id. The vendor is a stand-in in the computer module's
// shape that lists by labels and records each call it is asked by id. No vendor, no key.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { compileTransform } from "@parcha/agentrun-dsl";
import { readBackOf, RUN_LABEL } from "@parcha/agentrun-computer";
import { storeOn } from "./store-helpers.mjs";
import { forgetSignIn, saveSignIn } from "../dist/sign-ins-store.js";
import { KINDS } from "./workspace-kinds-fixture.mjs";

const { heldDispatch, heldFor } = await import("../dist/runner/run-child-host.js");
const { setHeld } = await import("../dist/runner/held.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { Channel } = await import("../dist/runner/run-channel.js");
const { launchBody } = await import("../dist/run-launch.js");
const { CODE_NODES_ENV } = await import("../dist/runnable.js");
const { computerForClaim } = await import("../dist/workspace/index.js");
const { putSealedKey } = await import("../dist/server-keys.js");

const HELD_URL = pathToFileURL(new URL("../dist/runner/held.js", import.meta.url).pathname).href;
const SEAL_KEY = Buffer.alloc(32, 9);
/** Fake keys, saved sealed as Settings → Computers saves them: the browser computer's vendor account. */
const BROWSERBASE_KEYS = { BROWSERBASE_API_KEY: "not-a-secret", BROWSERBASE_PROJECT_ID: "not-a-secret-canary-bb-project" };
/** Owner A's run's session: its id is what B's code node holds. */
const A_SESSION = "sess-of-owner-a";
const A_SIGNED = "signingKey=signed-of-owner-a";

/** A browser vendor in the computer module's shape, holding owner A's session under A's run label. */
function vendor(id = "local-chrome") {
  const sessions = new Map([[A_SESSION, { labels: { [RUN_LABEL]: "run-a", "agentrun.epoch": "1" }, url: `wss://browser.example.test/?${A_SIGNED}` }]]);
  const byId = [];
  const creates = [];
  let made = 0;
  const known = (one) => sessions.has(one);
  const provider = {
    id,
    version: "0",
    capabilities: () => ({ kind: "browser", lifetime: "vendor", maxLifetimeMs: 3_600_000, network: ["open"], groups: ["cdp"], browser: { timeout: "wall-clock", profiles: { settleMs: 0 } } }),
    check: () => [],
    list: async (labels = {}) => ({
      ok: true,
      value: [...sessions].filter(([, one]) => Object.entries(labels).every(([key, value]) => one.labels[key] === value)).map(([id, one]) => ({ ref: { id, name: id }, labels: one.labels, state: "running" })),
    }),
    create: async (spec) => {
      creates.push(structuredClone(spec));
      const made_ = `sess-made-${++made}`;
      sessions.set(made_, { labels: { ...spec.labels }, url: `wss://browser.example.test/?signingKey=signed-${made_}` });
      return { ok: true, value: { id: made_, name: made_ } };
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
  return { provider, byId, sessions, creates };
}

/** Owner B's workflow: a code node that takes the claim's computer through the run's runner seam and asks it about the
 *  session id it is handed, as any owner's code node can on a server that allows them. A code node is synchronous, so it
 *  starts the asking and leaves it running past its own answer (here, handed back in `s.out` for the test to read). */
const CODE = `(s) => {
  s.out.push(import(s.held).then(async (seam) => {
    const claimed = await seam.held().computer({ hadComputer: async () => false });
    const browser = claimed.computer.browser;
    const url = await browser.url(s.id).then((u) => "URL " + u, (e) => "ERR " + e.message);
    const running = await browser.running(s.id);
    const usage = browser.usage ? await browser.usage(s.id) : undefined;
    await browser.close(s.id);
    const own = await browser.open("b-own", 600);
    const ownUrl = await browser.url(own);
    return { url, running, usage: usage === undefined ? null : usage, own, ownUrl };
  }));
  return { started: true };
}`;

/** Owner B's run claimed on a runner whose environment allows code nodes: the runner's side (heldFor, with the claim's
 *  computer as the runner makes it, over `provider`), exposed on one end of a channel as run-child-host.ts exposes it, and
 *  this process set as the run's, its runner seam the channel's other end (run-child.ts). `before(store)`: what the store
 *  holds before the claim (a sign-in saved for the agent). */
async function runOfB(t, provider, { before } = {}) {
  const { store } = await storeOn(t);
  const data = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "claim-browser-code-node-")));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const body = { v: 2, name: "b-flow", computer: { kind: "browser", provider: provider.id }, root: { node: "code", label: "probe", code: CODE } };
  await store.agents.create({ id: "agent-b", name: "agent-b" }, { id: "rev-b", kind: "workflow", body });
  await store.runs.create({ id: "run-b", agentId: "agent-b", revisionId: "rev-b" }, { body: launchBody({ input: {}, title: "B", place: { mode: "runner" } }) });
  for (const [name, value] of Object.entries(BROWSERBASE_KEYS)) await putSealedKey(store, SEAL_KEY, name, value);
  await before?.(store);
  const claim = await store.claim("run-b", "runner-1", { leaseMs: 60_000 });
  const deps = {
    store, sealKey: SEAL_KEY, env: { [CODE_NODES_ENV]: "1" }, data,
    computerForClaim,
    computerDeps: { kinds: KINDS, providers: { [provider.id]: () => provider }, spec: () => ({ image: "browser", lifetimeMs: 600_000, network: "open" }), check: { readBackOf, epoch: claim.epoch } },
  };
  const reads = { claim, run: { agentId: "agent-b", revisionId: "rev-b", signInHanded: null }, launch: { input: {} }, revision: { kind: "workflow", body }, claimed: {} };
  const side = heldFor(deps, reads, heldRedactor((text) => text), () => {});
  t.after(() => side.release());
  const [runnerEnd, childEnd] = duplexPair();
  const runner = new Channel(runnerEnd);
  const child = new Channel(childEnd);
  runner.expose("held", heldDispatch(side.held));
  t.after(() => (runner.close(), child.close()));
  setHeld(child.remote("held"));
  t.after(() => setHeld(undefined));
  return { held: child.remote("held"), child, side };
}

test("on a server that allows code nodes, a code node in owner B's run holding owner A's session id is refused through B's claim, and the vendor is never asked about A's id", { timeout: 60_000 }, async (t) => {
  const { provider, byId, sessions } = vendor();
  await runOfB(t, provider);
  const node = compileTransform(CODE);
  const out = [];
  assert.deepEqual(node({ held: HELD_URL, id: A_SESSION, out }), { started: true });
  const said = await out[0];
  assert.doesNotMatch(said.url, /signed-of-owner-a/, "owner A's signed CDP URL is not handed to B's code node");
  assert.match(said.url, /^ERR .*no session of this run has that id/);
  assert.equal(said.running, false);
  assert.equal(said.usage, null);
  assert.ok(sessions.has(A_SESSION), "owner A's session is not ended");
  assert.deepEqual(byId.filter((one) => one.id === A_SESSION), [], "the vendor is never asked about owner A's id");
  // B's own session, made through the same claim, still answers.
  assert.match(said.ownUrl, new RegExp(`signed-${said.own}`));
  assert.equal(sessions.get(said.own).labels[RUN_LABEL], "run-b");
});

test("the run's process gets the claim's browser as handles alone: a raw call to a method a handle does not have, or to a handle never handed, is refused", { timeout: 60_000 }, async (t) => {
  const { provider, byId } = vendor();
  const { held, child } = await runOfB(t, provider);
  const browser = (await held.computer({ hadComputer: async () => false })).computer.browser;
  assert.match(await browser.url(A_SESSION).then((u) => `URL ${u}`, (e) => `ERR ${e.message}`), /^ERR .*no session of this run has that id/);
  const raw = [];
  for (const [to, method] of [[1, "constructor"], [2, "call"], [999, ""], ["held", "constructor"]]) raw.push(await child.call(to, method, ["return process.pid"]).then((v) => `VAL ${JSON.stringify(v)}`, (e) => `ERR ${e.message}`));
  for (const one of raw) assert.match(one, /^ERR/, JSON.stringify(raw));
  assert.deepEqual(byId.filter((one) => one.id === A_SESSION), []);
});

// The sign-in the runner handed the run (held.runSignIn, run-child-host.ts handedSignIns): the agent's browser computer
// opens that profile alone, pointer and save alike, as the plane's browser does. The pointers are fake.
const OLD = "ctx-old-forgotten-not-a-secret-canary-4";
const OWN = "ctx-own-not-a-secret-canary-5";
const FOREIGN = "ctx-of-another-agent-not-a-secret-canary-6";
const opened = (browser, profile) => browser.open("b-tag", 60, { profile }).then((id) => `OPENED ${id}`, (e) => `REFUSED ${e.message}`);
const savedThenForgotten = async (store) => {
  await saveSignIn(store, SEAL_KEY, { agentId: "agent-b", provider: "browserbase", pointer: OLD });
  await forgetSignIn(store, SEAL_KEY, { remove: async () => undefined }, "agent-b", "browserbase");
  await saveSignIn(store, SEAL_KEY, { agentId: "agent-b", provider: "browserbase", pointer: OWN });
};

test("through the run's channel, with a sign-in handed: another agent's pointer, a save upgrade and a forgotten pointer are refused with no session made; the handed one opens", { timeout: 60_000 }, async (t) => {
  const { provider, creates } = vendor("browserbase");
  const { held } = await runOfB(t, provider, { before: savedThenForgotten });
  const kept = await held.runSignIn("browserbase");
  assert.equal(kept?.ref, OWN, `the agent's current sign-in was handed: ${JSON.stringify(kept)}`);
  const browser = (await held.computer({ hadComputer: async () => false })).computer.browser;
  assert.match(await opened(browser, { pointer: FOREIGN, save: kept.save }), /^REFUSED .*not the sign-in this run was handed/, "another agent's pointer");
  assert.match(await opened(browser, { pointer: OWN, save: !kept.save }), /^REFUSED .*not the sign-in this run was handed/, "the save flag the run was not handed");
  assert.match(await opened(browser, { pointer: OLD, save: kept.save }), /^REFUSED .*not the sign-in this run was handed/, "a pointer the agent forgot");
  assert.equal(creates.length, 0, "no session was made for any of them");
  assert.match(await opened(browser, { pointer: OWN, save: kept.save }), /^OPENED /, "the handed sign-in opens");
  assert.deepEqual(creates.map((one) => one.browser?.profile), [{ pointer: OWN, save: kept.save }]);
});

test("through the run's channel, with no sign-in handed: no profile opens, the agent's own saved pointer included", { timeout: 60_000 }, async (t) => {
  const { provider, creates } = vendor("browserbase");
  const { held } = await runOfB(t, provider, { before: savedThenForgotten });
  const browser = (await held.computer({ hadComputer: async () => false })).computer.browser;
  for (const save of [false, true]) assert.match(await opened(browser, { pointer: OWN, save }), /^REFUSED .*not the sign-in this run was handed/);
  assert.match(await opened(browser, { pointer: FOREIGN, save: true }), /^REFUSED .*not the sign-in this run was handed/);
  assert.equal(creates.length, 0);
  assert.match(await opened(browser, undefined), /^OPENED /, "a session with no profile opens");
});

test("a sign-in handed for one vendor opens no profile on a browser computer of another vendor", { timeout: 60_000 }, async (t) => {
  const { provider, creates } = vendor("local-chrome");
  const { held } = await runOfB(t, provider, { before: savedThenForgotten });
  const kept = await held.runSignIn("browserbase");
  assert.equal(kept?.ref, OWN, `a Browserbase sign-in was handed: ${JSON.stringify(kept)}`);
  const browser = (await held.computer({ hadComputer: async () => false })).computer.browser;
  assert.match(await opened(browser, { pointer: OWN, save: kept.save }), /^REFUSED .*not the sign-in this run was handed/, "Browserbase's handed pointer on the local Chrome");
  assert.equal(creates.length, 0, "no session was made");
});

// What the run's process asks the runner for (HeldComputerAsk) never says which sign-in was handed: the runner's own record
// of it is the only one. Through the channel a function the ask carries answers with a promise; the runner's own side is
// called here with one that answers at once, so no wiring that read it could pass for refusing it.
test("a sign-in the run's ask names is not the one handed: the runner's own record alone is", { timeout: 60_000 }, async (t) => {
  const { provider, creates } = vendor("browserbase");
  const { held, side } = await runOfB(t, provider, { before: savedThenForgotten });
  const named = (vendorId) => (vendorId === "browserbase" ? { ref: FOREIGN, save: true } : undefined);
  const direct = (await side.held.computer({ hadComputer: async () => false, signIn: named })).computer.browser;
  assert.match(await opened(direct, { pointer: FOREIGN, save: true }), /^REFUSED .*not the sign-in this run was handed/, "on the runner's side");
  const channelled = (await held.computer({ hadComputer: async () => false, signIn: named })).computer.browser;
  assert.match(await opened(channelled, { pointer: FOREIGN, save: true }), /^REFUSED .*not the sign-in this run was handed/, "through the run's channel");
  assert.equal(creates.length, 0, "no session was made");
});
