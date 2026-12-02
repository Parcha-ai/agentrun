// Network none's tripwire through the runner (computer-for-claim.ts): a provider whose create answers with a tripwire
// (CreatedComputer.tripwire, the hosted providers under network none) has the run's first call sent at once and its
// answer held until the tripwire settles. One that passes lets the run go on; one that fails ends the run in its words,
// the sandbox never made again in its place, and the computer let go. Through the runner, its store and the spec builder
// pi really uses (adapter-run-spec.ts); the sandbox a loopback stand-in over the run's folder, and the model a script.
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
const { computerForClaim } = await import("../dist/workspace/index.js");
const { viewOverStore } = await import("../dist/store-view.js");
const { sendCommand } = await import("../dist/runner/commands.js");

const RUN = "run-1";
const SEAL_KEY = Buffer.alloc(32, 7);
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30, interruptBackoffMs: 20 };
after(closeOpenSessions);

const HELLO = { version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["exec", "files", "processes"] };
const WORDS = "Fake could not keep network none: the computer c1 was deleted: network: declared none, read back an answer from 1.1.1.1:443";

const until = async (done, what, ms = 60_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

/** A sandbox provider whose every create answers with a tripwire the test settles (`docker.settle(result)`). What
 *  happens is kept in order in `docker.events`: each call that reached a sandbox, the tripwire's settling, each release. */
function sandboxes() {
  const held = new Map();
  const made = [];
  const events = [];
  let settle;
  const tripwire = new Promise((resolve) => (settle = resolve));
  const docker = { held, made, events, settle: (result) => (events.push(`tripwire ${result.ok ? "passed" : "failed"}`), settle(result)) };
  docker.provider = {
    id: "fake",
    version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [],
    prepareImage: async () => ({ ok: true, value: "agentrun/computer:prepared" }),
    async list(labels) {
      const listed = [...held.values()].filter((one) => Object.entries(labels).every(([name, value]) => one.labels[name] === value));
      return { ok: true, value: listed.map((one) => ({ ref: one.ref, labels: one.labels, state: "running", network: "none" })) };
    },
    async create(spec) {
      const ref = { id: `c${made.length + 1}`, name: `c${made.length + 1}` };
      made.push(ref.id);
      held.set(ref.id, { ref, labels: spec.labels, computer: fakeComputer(spec.mount.path) });
      return { ok: true, value: { ...ref, tripwire } };
    },
    async connect(ref) {
      const one = held.get(ref.id);
      const client = {
        async call(method, params, options) {
          events.push(`call ${method}`);
          return one ? one.computer.client.call(method, params, options) : { ok: false, error: { code: "gone", message: `the connection to ${ref.id} ended` } };
        },
        close() {},
      };
      return { ok: true, value: { client, hello: HELLO, close: async () => {} } };
    },
    async attach(ref) {
      const one = held.get(ref.id);
      if (!one) return { ok: false, error: { code: "not_found", message: `no fake computer has the id ${ref.id}` } };
      const read = await one.computer.readBack();
      return { ok: true, value: { ...ref, spec: { image: "i", user: "1000:1000", network: "none", ...(read.ok ? { mount: read.value } : {}) } } };
    },
    async release(ref) {
      events.push(`release ${ref.id}`);
      held.delete(ref.id);
      return { ok: true, value: undefined };
    },
  };
  return docker;
}

async function opened(t) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "runner-network-none-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const stores = [server];
  const runners = [];
  t.after(async () => {
    for (const runner of runners) await runner.close().catch(() => {});
    for (const store of stores.reverse()) await store.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Box" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work.", computer: { kind: "sandbox", provider: "docker" }, tools: ["read", "write"] } });
  const launch = { input: { content: "Work." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5.5" } };
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: launch });
  await server.flush?.();
  const docker = sandboxes();
  const computerDeps = { kinds: KINDS, providers: { docker: () => docker.provider }, spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none" }), check: { readBackOf } };
  const ends = [];
  const start = async (fetch) => {
    const store = await openSqliteStore({ dataDir: dir, role: "runner" });
    stores.push(store);
    const route = { model: "claude-sonnet-5.5", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "not-a-secret" }, fetch };
    const deps = { env: {}, data: dir, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf: async () => route, computerForClaim, computerDeps };
    const onEvent = (event) => event.type === "released" && ends.push(event.end);
    runners.push(startRunner({ store, name: "runner-a", ...TIMING, onEvent, createLoop: createAdapterLoop((claim, run) => adapterRunSpecFromLaunch(launch, run, deps, claim)) }));
  };
  const settled = (states) =>
    until(async () => {
      const now = await server.runs.get(RUN);
      return states.includes(now.state) && now.runner === null && states.includes(ends.at(-1)) && now;
    }, `the run is released ${states.join(" or ")}`);
  return { server, docker, start, settled };
}

const WRITE = { call: "write", args: { path: "notes.txt", content: "written" } };
const READ = { call: "read", args: { path: "notes.txt" } };

test("a tripwire that passes: the first call went out at once, its answer waited for the tripwire, and the run completes", { timeout: 120_000 }, async (t) => {
  const run = await opened(t);
  const requests = [];
  await run.start(scriptedOrigin([WRITE, READ, { say: "done" }], requests));
  // The sandbox's first call (the run's own setup on it, made at the write's start) reaches it; its answer is held.
  await until(() => run.docker.events.some((event) => event.startsWith("call ")), "a call reached the sandbox");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(requests.length, 1, "the model has not had the write's answer: it waits for the tripwire");
  assert.ok(!run.docker.events.includes("call files.read"), `nothing after the held answer went on: ${JSON.stringify(run.docker.events)}`);
  run.docker.settle({ ok: true, value: undefined });
  const row = await run.settled(["ended"]);
  assert.equal(row.state, "ended");
  assert.deepEqual(run.docker.made, ["c1"]);
  const order = run.docker.events;
  assert.ok(order.findIndex((event) => event.startsWith("call ")) < order.indexOf("tripwire passed"), `a call went out before the tripwire settled: ${JSON.stringify(order)}`);
  assert.ok(order.indexOf("call files.write") > order.indexOf("tripwire passed"), "the write itself went out once the setup's answers came");
  assert.equal(order.at(-1), "release c1");
});

test("a tripwire that fails: the run ends failed in its words, the held call answers them, no sandbox is made in its place, and the computer is let go after it settled", { timeout: 120_000 }, async (t) => {
  const run = await opened(t);
  const requests = [];
  await run.start(scriptedOrigin([WRITE, READ, READ, { say: "done" }], requests));
  await until(() => run.docker.events.some((event) => event.startsWith("call ")), "a call reached the sandbox");
  run.docker.settle({ ok: false, error: { code: "refused", message: WORDS } });
  const row = await run.settled(["failed"]);
  assert.equal(row.state, "failed");
  assert.equal(row.summary, WORDS, "the run's end is the tripwire's words, as the provider said them");
  const served = await viewOverStore(run.server, RUN, { origin: "https://run.test", serverSecrets: () => [] });
  assert.equal(served.status, "failed");
  assert.equal(served.error.message, WORDS);
  assert.deepEqual(run.docker.made, ["c1"], "never made again: the tripwire's refusal is no loss");
  const order = run.docker.events;
  assert.ok(order.includes("release c1"), `let go: ${JSON.stringify(order)}`);
  assert.ok(order.indexOf("tripwire failed") < order.indexOf("release c1"), JSON.stringify(order));
});

test("a person's cancel while an answer is held: the computer is let go only once the tripwire settled (the provider's probe bound), then the run stops", { timeout: 120_000 }, async (t) => {
  const run = await opened(t);
  await run.start(scriptedOrigin([WRITE, READ, { say: "done" }]));
  await until(() => run.docker.events.some((event) => event.startsWith("call ")), "a call reached the sandbox");
  await sendCommand(run.server, RUN, { kind: "cancel", body: {} });
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  assert.ok(!run.docker.events.includes("release c1"), `not let go under its tripwire: ${JSON.stringify(run.docker.events)}`);
  run.docker.settle({ ok: true, value: undefined });
  const row = await run.settled(["stopped"]);
  assert.equal(row.state, "stopped");
  const order = run.docker.events;
  assert.ok(order.indexOf("tripwire passed") < order.indexOf("release c1"), JSON.stringify(order));
});
