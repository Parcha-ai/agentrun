// A run in a process of its own (run-child-host.ts childLoops) is handed what its runner read of it at its claim: its
// launch's body, its row and its revision. The process's dispatch, its loop's choice and its spec take them from there
// and never ask the store for them again over the channel, each ask one round trip on the way to the first model request.
// And the run's gate reads its tool settings and its approvers at once, not one after the other.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readBackOf } from "@parcha/agentrun-computer";
import { closeOpenSessions } from "./conformance-pi-adapter.mjs";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { storeOn } from "./store-helpers.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

// No host model setting or model key from this process reaches the run below: its model is the loopback gateway's.
for (const name of Object.keys(process.env)) if (/^(AGENT_MODEL|ANTHROPIC_|OPENAI_|OPENROUTER_|AWS_)/.test(name)) delete process.env[name];

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { CONFORMANCE_TIMING } = await import("../dist/runner/conformance/harness.js");
const { computerForClaim } = await import("../dist/workspace/index.js");
const { childLoops } = await import("../dist/runner/run-child-host.js");
const { routeOf } = await import("../dist/runner/model-route.js");
const { putSealedKey } = await import("../dist/server-keys.js");
const { adapterRunGate } = await import("../dist/runner/adapter-run-spec.js");
const { stepMarksOf } = await import("../scripts/run-steps.mjs");

const RUN = "run-1";
const SEAL_KEY = Buffer.alloc(32, 7);
const SEALED = "fake-test-key-claim-read-handed-0001";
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

/** `store` with its reads of `run`'s row and launch and of any revision put on `events` in the order they are asked. */
function told(store, events) {
  const wrap = (area, names) => new Proxy(store[area], {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function" || !names.includes(key)) return typeof value === "function" ? value.bind(target) : value;
      return (...args) => (events.push({ read: `${area}.${key}`, of: args[0] }), value.apply(target, args));
    },
  });
  return new Proxy(store, {
    get(target, key) {
      if (key === "runs") return wrap("runs", ["get", "launch"]);
      if (key === "agents") return wrap("agents", ["revision"]);
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

test("a run's own process takes its launch, its row and its revision from its runner's claim read: from its start to its spec's reads, the store is asked for none of them", { timeout: 120_000 }, async (t) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "claim-read-handed-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  const events = [];
  const log = (line) => events.push({ line });
  const gw = await startFauxGateway({ text: "done" });
  let runner;
  t.after(async () => {
    await runner?.close().catch(() => {});
    await gw.close();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Reads" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work.", tools: [] } });
  await putSealedKey(server, SEAL_KEY, "ANTHROPIC_API_KEY", SEALED);
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Say done." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } } });
  await server.flush?.();
  const env = { PATH: process.env.PATH, TMPDIR: dir, ANTHROPIC_BASE_URL: gw.url, AGENTRUN_TELEMETRY: "0", NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT ?? "1" };
  const computerDeps = { kinds: KINDS, providers: {}, spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none" }), check: { readBackOf }, log };
  const runnerStore = told(store, events);
  const deps = { env, data: dir, journal: (claim) => store.journal(claim), store: runnerStore, sealKey: SEAL_KEY, routeOf, computerForClaim, computerDeps, log };
  const createLoop = childLoops({ deps, isolation: { kind: "process", why: "a test's runner" }, log });
  runner = startRunner({ store: runnerStore, name: "runner-a", ...CONFORMANCE_TIMING, leaseMs: 60_000, stopMarginMs: 5_000, createLoop });
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return ["ended", "failed", "stopped", "parked"].includes(now.state) && now.runner === null && now;
  }, "the run rests");
  assert.equal(row.state, "ended", events.filter((one) => one.line).map((one) => one.line).slice(-30).join("\n"));
  const stepAt = (step) => events.findIndex((one) => one.line !== undefined && stepMarksOf(one.line).some((mark) => mark.step === step && mark.run === RUN));
  const started = stepAt("child.start");
  const read = stepAt("child.reads");
  assert.ok(started >= 0 && read > started, `the run's process started and its spec read: ${started}, ${read}`);
  const asked = events.slice(started, read).filter((one) => one.read !== undefined);
  assert.deepEqual(asked, [], "from the process's start to its spec's reads, no read of the run's row, its launch or its revision");
  // The runner itself read each before its process started: what it handed is its own read.
  const before = events.slice(0, started).filter((one) => one.read !== undefined).map((one) => one.read);
  for (const one of ["runs.get", "runs.launch", "agents.revision"]) assert.ok(before.includes(one), `the runner read ${one} at its claim: ${JSON.stringify(before)}`);
});

test("a run's gate reads the server's tool settings and its approvers at once", { timeout: 30_000 }, async (t) => {
  const { store } = await storeOn(t);
  let inFlight = 0;
  let together = 0;
  const settings = new Proxy(store.settings, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key !== "get") return typeof value === "function" ? value.bind(target) : value;
      return async (...args) => {
        inFlight += 1;
        together = Math.max(together, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 30));
        try {
          return await value.apply(target, args);
        } finally {
          inFlight -= 1;
        }
      };
    },
  });
  await adapterRunGate({ settings }, { runId: RUN }, { kind: "agentic", body: { tools: [] } }, "/work", undefined, { facts: undefined });
  assert.ok(together >= 2, `the settings' reads were in flight together: at most ${together} at once`);
});
