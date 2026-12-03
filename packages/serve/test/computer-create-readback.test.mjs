// A sandbox's start takes the mount its provider's create read back (CreatedComputer.mount): the run's attach holds that
// read-back to the run's folder (attach.ts checkReadBack), and asks the provider no attach of its own. A hosted
// provider's attach opens a connection of its own and reads the computer's whole inside again (its vendor's get, the
// daemon's report, the network's probe and the mount), all of which its create read moments before: the first tool call
// waited on it (staging: computer.attach 3.6 s on Daytona). A read-back that is not the run's folder still ends the run
// in the check's words, the sandbox let go; a create that read none back is read back through attach, as before.
//
// Through the runner, its store and pi's spec builder (adapter-run-spec.ts), a sandbox made at the run's first call of
// it (lazy start); the provider a stand-in over the run's folder, the model a script.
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

const RUN = "run-1";
const SEAL_KEY = Buffer.alloc(32, 7);
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30, interruptBackoffMs: 20 };
const HELLO = { version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["exec", "files", "processes"] };
const PI = { input: { content: "Work." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5.5" } };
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

/** A provider over the run's folder, each sandbox a bind of it. `createdMount(spec)`: what its create answers as the mount
 *  it read back (undefined: none). Its attaches are counted in `attaches`. */
function sandboxes(createdMount) {
  const held = new Map();
  const box = { made: [], released: [], attaches: 0 };
  box.provider = {
    id: "fake",
    version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [],
    prepareImage: async () => ({ ok: true, value: "agentrun/computer:prepared" }),
    list: async () => ({ ok: true, value: [] }),
    async create(spec) {
      const ref = { id: `c${box.made.length + 1}`, name: `c${box.made.length + 1}` };
      box.made.push(ref.id);
      held.set(ref.id, fakeComputer(spec.mount.path));
      const mount = createdMount(spec);
      return { ok: true, value: { ...ref, ...(mount ? { mount } : {}) } };
    },
    async connect(ref) {
      const one = held.get(ref.id);
      return { ok: true, value: { client: { call: (method, params, options) => one.client.call(method, params, options), close() {} }, hello: HELLO, close: async () => {} } };
    },
    async attach(ref) {
      box.attaches += 1;
      const one = held.get(ref.id);
      if (!one) return { ok: false, error: { code: "not_found", message: `no fake computer has the id ${ref.id}` } };
      const read = await one.readBack();
      return { ok: true, value: { ...ref, spec: { image: "i", user: "1000:1000", network: "none", ...(read.ok ? { mount: read.value } : {}) } } };
    },
    async release(ref) {
      box.released.push(ref.id);
      held.delete(ref.id);
      return { ok: true, value: undefined };
    },
  };
  return box;
}

/** A pi run of an agent with a Docker sandbox over `box`'s provider, whose model calls bash twice, to its rest. */
async function bashRun(t, box) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "computer-create-readback-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  const runners = [];
  t.after(async () => {
    for (const runner of runners) await runner.close().catch(() => {});
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Box" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work.", computer: { kind: "sandbox", provider: "docker" }, tools: ["read", "write", "bash"] } });
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: PI });
  await server.flush?.();
  const computerDeps = { kinds: KINDS, providers: { docker: () => box.provider }, spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none" }), check: { readBackOf } };
  const requests = [];
  const origin = scriptedOrigin([{ call: "bash", args: { command: "echo first" } }, { call: "bash", args: { command: "echo second" } }, { say: "done" }], requests);
  const route = { model: "claude-sonnet-5.5", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "not-a-secret" }, fetch: origin };
  const deps = { env: {}, data: dir, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf: async () => route, computerForClaim, computerDeps };
  const ends = [];
  runners.push(startRunner({ store, name: "runner-a", ...TIMING, onEvent: (event) => event.type === "released" && ends.push(event.end), createLoop: createAdapterLoop((claim, run) => adapterRunSpecFromLaunch(PI, run, deps, claim)) }));
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return ["ended", "failed"].includes(now.state) && now.runner === null && ["ended", "failed"].includes(ends.at(-1)) && now;
  }, "the run is released");
  const results = (requests.at(-1)?.messages ?? []).flatMap((message) => (Array.isArray(message.content) ? message.content : [])).filter((block) => block.type === "tool_result");
  return { row, results };
}

test("a sandbox whose create read back the run's folder starts with no attach asked of its provider: both bash calls run on it", { timeout: 120_000 }, async (t) => {
  const box = sandboxes((spec) => readBackOf(spec.mount, 1));
  const run = await bashRun(t, box);
  assert.equal(run.row.state, "ended", String(run.row.summary));
  assert.deepEqual(run.results.map((block) => block.is_error === true), [false, false], JSON.stringify(run.results));
  assert.deepEqual(box.made, ["c1"], "one sandbox");
  assert.equal(box.attaches, 0, "the start's attach held the create's read-back: no attach asked of the provider");
  assert.deepEqual(box.released, ["c1"]);
});

test("a sandbox whose create read back another folder than the run's ends the run in the check's words, and is let go", { timeout: 120_000 }, async (t) => {
  const box = sandboxes(() => ({ kind: "bind", path: "/elsewhere" }));
  const run = await bashRun(t, box);
  assert.equal(run.row.state, "failed", String(run.row.summary));
  assert.match(String(run.row.summary), /could not start a sandbox computer: the computer c1 does not hold this run's folder at \/workspace: it mounts a bind of \/elsewhere/, String(run.row.summary));
  assert.deepEqual(box.made, ["c1"], "no second one");
  assert.deepEqual(box.released, ["c1"], "the sandbox let go");
});

test("a sandbox whose create read back no mount is read back through its provider's attach, as before", { timeout: 120_000 }, async (t) => {
  const box = sandboxes(() => undefined);
  const run = await bashRun(t, box);
  assert.equal(run.row.state, "ended", String(run.row.summary));
  assert.deepEqual(run.results.map((block) => block.is_error === true), [false, false], JSON.stringify(run.results));
  assert.ok(box.attaches >= 1, "the start's attach asked the provider");
});
