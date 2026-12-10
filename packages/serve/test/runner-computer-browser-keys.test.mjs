// The browser runs on the runner (browser-computer.ts), on a key the runner holds; the run's computer, where the agent's
// shell runs, never gets that key. A runner whose environment (and process) holds Browserbase's and Kernel's keys runs
// an agent that calls bash on a sandbox: no call the runner makes to the computer, and nothing of the box's create spec,
// carries a browser key's name or value, and the shell's environment is the fixed one (hands.ts shellEnv) alone.
// The sandbox is a loopback stand-in for Docker's over the run's folder; the model is a script. Nothing leaves this
// machine.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readBackOf } from "@parcha/agentrun-computer";
import { closeOpenSessions, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { claimComputer, shellEnv } = await import("../dist/workspace/index.js");

const RUN = "run-1";
const SEAL_KEY = Buffer.alloc(32, 7);
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30, interruptBackoffMs: 20 };
const HELLO = { version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["exec", "files", "processes"] };
// Dummy values, built so the source scan reads no literal credential.
const fake = (label) => `not-a-secret-canary-${label}-0123456789`;
/** The browser vendors' keys as a runner holds them (key-words.ts: browserbase, kernel). Fake values, each unique. */
const BROWSER_KEYS = {
  BROWSERBASE_API_KEY: fake("browserbase-key"),
  BROWSERBASE_PROJECT_ID: fake("browserbase-project"),
  KERNEL_API_KEY: fake("kernel-key"),
};
const BASH = { call: "bash", args: { command: "env" } };
after(closeOpenSessions);

const until = async (done, what, ms = 60_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

/** Docker's stand-in: every create's spec is kept in `specs`, every call to a computer in `calls` (method and params). */
function box() {
  const made = [];
  const specs = [];
  const calls = [];
  const provider = {
    id: "fake",
    version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [],
    prepareImage: async () => ({ ok: true, value: "agentrun/computer:prepared" }),
    list: async () => ({ ok: true, value: [] }),
    async create(spec) {
      specs.push(spec);
      const ref = { id: `c${made.length + 1}`, name: `c${made.length + 1}` };
      made.push({ ref, computer: fakeComputer(spec.mount.path, { exec: () => ({ exitCode: 0, stdout: new Uint8Array(0), stderr: new Uint8Array(0), timedOut: false, truncated: false }) }) });
      return { ok: true, value: ref };
    },
    async connect(ref) {
      const one = made.find((each) => each.ref.id === ref.id);
      const client = {
        async call(method, params, options) {
          calls.push({ method, params });
          return one.computer.client.call(method, params, options);
        },
        close() {},
      };
      return { ok: true, value: { client, hello: HELLO, close: async () => {} } };
    },
    async attach(ref) {
      const one = made.find((each) => each.ref.id === ref.id);
      if (!one) return { ok: false, error: { code: "not_found", message: `no fake computer has the id ${ref.id}` } };
      const read = await one.computer.readBack();
      return { ok: true, value: { ...ref, spec: { image: "i", user: "1000:1000", network: "none", ...(read.ok ? { mount: read.value } : {}) } } };
    },
    async release() {
      return { ok: true, value: undefined };
    },
  };
  return { provider, specs, calls };
}

test("a run's computer never gets a browser key the runner holds: not in any call to it, nor in its create spec, and its shell's environment is the fixed one", { timeout: 120_000 }, async (t) => {
  const saved = Object.fromEntries(Object.keys(BROWSER_KEYS).map((name) => [name, process.env[name]]));
  Object.assign(process.env, BROWSER_KEYS);
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "runner-computer-browser-keys-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const stores = [server];
  const runners = [];
  t.after(async () => {
    for (const runner of runners) await runner.close().catch(() => {});
    for (const store of stores.reverse()) await store.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  await server.agents.create({ id: "agent-1", name: "Shell" }, { id: "rev-1", kind: "agentic", body: { instructions: "List the environment.", computers: [{ kind: "sandbox", provider: "docker" }], tools: ["bash"] } });
  const launch = { input: { content: "List the environment." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5.5" } };
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: launch });
  await server.flush?.();
  const docker = box();
  const computerDeps = { kinds: KINDS, providers: { docker: () => docker.provider }, spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none" }), check: { readBackOf } };
  const ends = [];
  const requests = [];
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  stores.push(store);
  const route = { model: "claude-sonnet-5.5", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "not-a-secret" }, fetch: scriptedOrigin([BASH, { say: "done" }], requests) };
  // The runner's own environment holds the browser keys, as a hosted runner's does.
  const deps = { env: { ...BROWSER_KEYS }, data: dir, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf: async () => route, computerForClaim: claimComputer, computerDeps };
  const onEvent = (event) => event.type === "released" && ends.push(event.end);
  runners.push(startRunner({ store, name: "runner-a", ...TIMING, onEvent, createLoop: createAdapterLoop((claim, run) => adapterRunSpecFromLaunch(launch, run, deps, claim)) }));
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return now.state === "ended" && now.runner === null && ends.at(-1) === "ended" && now;
  }, "the run ends");

  assert.equal(row.state, "ended");
  const shells = docker.calls.filter((call) => call.method === "exec.run" || call.method === "process.start");
  assert.ok(shells.length >= 1, `the agent's bash ran on the computer: ${docker.calls.map((call) => call.method).join(", ")}`);
  const sent = JSON.stringify({ specs: docker.specs, calls: docker.calls });
  for (const [name, value] of Object.entries(BROWSER_KEYS)) {
    assert.ok(!sent.includes(value), `${name}'s value never reaches the computer`);
    assert.ok(!sent.includes(name), `${name} is never named to the computer`);
  }
  const fixed = new Set([...Object.keys(shellEnv({ tmpdir: "/t", home: "/h" }))]);
  for (const { params } of shells) {
    for (const name of Object.keys(params.env ?? {})) assert.ok(fixed.has(name), `the shell's environment holds ${name}, which shellEnv does not give`);
  }
});
