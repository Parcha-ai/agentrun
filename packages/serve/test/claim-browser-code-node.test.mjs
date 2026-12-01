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
import { KINDS } from "./workspace-kinds-fixture.mjs";

const { heldFor } = await import("../dist/runner/run-child-host.js");
const { setHeld } = await import("../dist/runner/held.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { Channel } = await import("../dist/runner/run-channel.js");
const { launchBody } = await import("../dist/run-launch.js");
const { CODE_NODES_ENV } = await import("../dist/runnable.js");
const { computerForClaim } = await import("../dist/workspace/index.js");

const HELD_URL = pathToFileURL(new URL("../dist/runner/held.js", import.meta.url).pathname).href;
const SEAL_KEY = Buffer.alloc(32, 9);
/** Owner A's run's session: its id is what B's code node holds. */
const A_SESSION = "sess-of-owner-a";
const A_SIGNED = "signingKey=signed-of-owner-a";

/** A browser vendor in the computer module's shape, holding owner A's session under A's run label. */
function vendor() {
  const sessions = new Map([[A_SESSION, { labels: { [RUN_LABEL]: "run-a", "agentrun.epoch": "1" }, url: `wss://browser.example.test/?${A_SIGNED}` }]]);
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

test("on a server that allows code nodes, a code node in owner B's run holding owner A's session id is refused through B's claim, and the vendor is never asked about A's id", { timeout: 60_000 }, async (t) => {
  const { provider, byId, sessions } = vendor();
  const { store } = await storeOn(t);
  const data = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "claim-browser-code-node-")));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const body = { v: 2, name: "b-flow", computer: { kind: "browser", provider: "local-chrome" }, root: { node: "code", label: "probe", code: CODE } };
  await store.agents.create({ id: "agent-b", name: "agent-b" }, { id: "rev-b", kind: "workflow", body });
  await store.runs.create({ id: "run-b", agentId: "agent-b", revisionId: "rev-b" }, { body: launchBody({ input: {}, title: "B", place: { mode: "runner" } }) });
  const claim = await store.claim("run-b", "runner-1", { leaseMs: 60_000 });
  // The runner's side, on a runner whose environment allows code nodes, with the claim's computer as the runner makes it.
  const deps = {
    store, sealKey: SEAL_KEY, env: { [CODE_NODES_ENV]: "1" }, data,
    computerForClaim,
    computerDeps: { kinds: KINDS, providers: { "local-chrome": () => provider }, spec: () => ({ image: "browser", lifetimeMs: 600_000, network: "open" }), check: { readBackOf, epoch: claim.epoch } },
  };
  const reads = { claim, run: { agentId: "agent-b", revisionId: "rev-b", signInHanded: null }, launch: { input: {} }, revision: { kind: "workflow", body }, claimed: {} };
  const side = heldFor(deps, reads, heldRedactor((text) => text), () => {});
  t.after(() => side.release());
  const [runnerEnd, childEnd] = duplexPair();
  const runner = new Channel(runnerEnd);
  const child = new Channel(childEnd);
  runner.expose("held", (method, args) => side.held[method](...args));
  t.after(() => (runner.close(), child.close()));
  // This process is B's run's: its runner seam is the channel's other end, as run-child.ts sets it.
  setHeld(child.remote("held"));
  t.after(() => setHeld(undefined));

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
