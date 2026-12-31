// A run's commands told the size of the run's computer (computer-size.ts): the four variables a held computer's commands
// get, and OMP_NUM_THREADS, from the computer's row in the store, asked as each command starts
// and kept by the claim for each computer. Through the runner, its
// store, the claim and the pi spec builder; the sandbox is a loopback stand-in for Docker's whose processes are real ones
// on this machine, so bash's env and `nproc` are the real ones. The model is a script.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { readBackOf } from "@parcha/agentrun-computer";
import { closeOpenSessions, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { realProcesses } from "./workspace-fake-processes.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";
import { storeOn } from "./store-helpers.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { claimComputer, localWorkspace } = await import("../dist/workspace/index.js");
const { runHands } = await import("../dist/workspace/run-tools.js");
const { keptSize, sizeOfRow } = await import("../dist/workspace/computer-intervals.js");
const { portOf } = await import("../dist/workspace/computer-ports.js");
const { sizedCommandEnv, THREADS_LINE } = await import("../dist/computer-size.js");

after(closeOpenSessions);
const dirs = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const scratch = () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "computer-size-"));
  dirs.push(dir);
  return dir;
};

const HELLO = { version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["exec", "files", "processes"] };

/** A computer whose programs are real ones, `image` the variables its own environment holds (its image's). */
function machine(root, image = {}) {
  const computer = realProcesses(fakeComputer(root), root);
  const start = computer.overrides["process.start"];
  computer.overrides["process.start"] = (params) => start({ ...params, env: { ...image, ...params.env } });
  return computer;
}

const until = async (done, what, ms = 60_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

/** A pi run whose sandbox's create answers `resources`, on the model's `calls`: each call's result text, in order. */
async function run(t, { resources, image, calls }) {
  const dir = scratch();
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  const held = new Map();
  const provider = {
    id: "fake",
    version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [],
    prepareImage: async () => ({ ok: true, value: "agentrun/computer:prepared" }),
    list: async () => ({ ok: true, value: [] }),
    async create(spec) {
      held.set("c1", machine(spec.mount.path, image));
      return { ok: true, value: { id: "c1", name: "c1", ...(resources ? { resources } : {}) } };
    },
    async connect(ref) {
      const one = held.get(ref.id);
      return { ok: true, value: { client: { call: (method, params, options) => one.client.call(method, params, options), close() {} }, hello: HELLO, close: async () => {} } };
    },
    async attach(ref) {
      const read = await held.get(ref.id).readBack();
      return { ok: true, value: { ...ref, spec: { image: "i", user: "1000:1000", network: "none", ...(read.ok ? { mount: read.value } : {}) } } };
    },
    release: async () => ({ ok: true, value: undefined }),
  };
  const launch = { input: { content: "Work." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5.5" } };
  await server.agents.create({ id: "agent-1", name: "Box" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work.", computer: { kind: "sandbox", provider: "docker" }, tools: ["read", "bash", "bash_background"] } });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: launch });
  await server.flush?.();
  const requests = [];
  const origin = scriptedOrigin([...calls, { say: "done" }], requests);
  const route = { model: "claude-sonnet-5.5", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "not-a-secret" }, fetch: origin };
  const computerDeps = { kinds: KINDS, providers: { docker: () => provider }, spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none" }), check: { readBackOf } };
  const deps = { env: {}, data: dir, journal: (claim) => store.journal(claim), store, sealKey: Buffer.alloc(32, 7), routeOf: async () => route, computerForClaim: claimComputer, computerDeps };
  let ended;
  const runner = startRunner({ store, name: "runner-a", leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30, interruptBackoffMs: 20, onEvent: (event) => event.type === "released" && (ended = event.end), createLoop: createAdapterLoop((claim, run_) => adapterRunSpecFromLaunch(launch, run_, deps, claim)) });
  t.after(async () => {
    await runner.close().catch(() => {});
    await store.close().catch(() => {});
    await server.close().catch(() => {});
  });
  await until(async () => ["ended", "failed"].includes(ended) && (await server.runs.get("run-1")).runner === null, "the run is released");
  const results = (requests.at(-1)?.messages ?? []).flatMap((message) => (Array.isArray(message.content) ? message.content : [])).filter((block) => block.type === "tool_result");
  assert.equal(results.length, calls.length, JSON.stringify(results));
  return results.map((block) => (Array.isArray(block.content) ? block.content.map((part) => part.text ?? "").join("") : String(block.content)));
}

const PRINT = 'echo "cpus=${AGENTRUN_CPUS-unset} mem=${AGENTRUN_MEMORY_MB-unset} disk=${AGENTRUN_DISK_GB-unset} size=${AGENTRUN_SIZE-unset} omp=${OMP_NUM_THREADS-unset} left=${AGENTRUN_THREADS_DEFAULT-unset}"';
const bash = (command) => ({ call: "bash", args: { command } });
const background = (command) => [{ call: "bash_background", args: { command: `{ ${command}; } > bg.txt` } }, bash("sleep 1; cat bg.txt")];
const BIG = { cpus: 4, memoryMb: 8192, diskGb: 20 };
const SAID = /cpus=4 mem=8192 disk=20 size=unset omp=4 left=unset\n4\b/;

test("a run's command sees its computer's size once the computer is made and its row says it, and nproc answers by it", { timeout: 120_000 }, async (t) => {
  // The first command is what starts the sandbox: its size is not known as it starts.
  const [first, second] = await run(t, { resources: BIG, calls: [bash(PRINT), bash(`${PRINT}; nproc`)] });
  assert.match(first, /cpus=unset mem=unset disk=unset size=unset omp=unset/);
  assert.match(second, SAID);
});

test("a background command sees the size too", { timeout: 120_000 }, async (t) => {
  const [, , log] = await run(t, { resources: BIG, calls: [bash("true"), ...background(`${PRINT}; nproc`)] });
  assert.match(log, SAID);
});

test("half a processor: AGENTRUN_CPUS says 0.5 and OMP_NUM_THREADS is 1", { timeout: 120_000 }, async (t) => {
  const [, out] = await run(t, { resources: { cpus: 0.5, memoryMb: 512 }, calls: [bash("true"), bash(PRINT)] });
  assert.match(out, /cpus=0\.5 mem=512 disk=unset size=unset omp=1 /);
});

test("a computer whose row says no size: none of the names is set", { timeout: 120_000 }, async (t) => {
  const [, out, , log] = await run(t, { calls: [bash("true"), bash(PRINT), ...background(PRINT)] });
  for (const text of [out, log]) assert.match(text, /cpus=unset mem=unset disk=unset size=unset omp=unset left=unset/);
});

test("an OMP_NUM_THREADS the computer's own environment sets, or the command sets, stays", { timeout: 120_000 }, async (t) => {
  const [, out, own, , log] = await run(t, { resources: BIG, image: { OMP_NUM_THREADS: "7" }, calls: [bash("true"), bash(PRINT), bash(`OMP_NUM_THREADS=2; ${PRINT}`), ...background(PRINT)] });
  for (const text of [out, log]) assert.match(text, /cpus=4 .* omp=7 /);
  assert.match(own, /omp=2 /);
});

test("a desktop that does not mount the run's folder lends its size to no command that runs elsewhere; its script shell, which runs on it, gets it", async () => {
  const root = scratch();
  const size = async () => ({ cpus: 4 });
  mkdirSync(join(root, "work"));
  // With no computer of the folder's, the command runs on this machine (Mode 2, the local Workspace).
  const here = await runHands(localWorkspace(join(root, "work")), undefined, { mode: 2, noExec: undefined, context: ctx, size });
  const out = [];
  await here.hands.exec('echo "cpus=${AGENTRUN_CPUS-unset}"', { timeoutS: 30, onOutput: ({ data }) => out.push(data) });
  assert.match(out.join(""), /cpus=unset/);
  // The script shell's port: a command given as text takes the thread count in its shell, an argv by its variable.
  const sent = [];
  const port = portOf({ card: { groups: ["exec"] }, call: async (op, args) => void sent.push(args) }, { shell: { env: {}, prelude: THREADS_LINE, commandEnv: sizedCommandEnv(size) } });
  await port.call("shell.run", { command: "nproc" });
  await port.call("processes.start", { argv: ["nproc"] });
  await port.call("processes.start", { argv: ["nproc"], env: { OMP_NUM_THREADS: "2" } });
  assert.equal(sent[0].command, `${THREADS_LINE}nproc`);
  assert.deepEqual(sent[0].env, { AGENTRUN_CPUS: "4", AGENTRUN_THREADS_DEFAULT: "4" });
  assert.deepEqual(sent[1].env, { AGENTRUN_CPUS: "4", OMP_NUM_THREADS: "4" });
  assert.deepEqual(sent[2].env, { AGENTRUN_CPUS: "4", OMP_NUM_THREADS: "2" });
});

test("a size that cannot be read is not said, and the command's own environment is as it was", async () => {
  const env = await sizedCommandEnv(async () => { throw new Error("the store is closed"); })({ A: "x" });
  assert.deepEqual(env, { A: "x" });
});

const rowIn = (store, runId) => (providerId, cpus, memoryMb) => store.computerIntervals.opened({ runId, provider: "docker", providerId, kind: "sandbox", gpuType: null, gpuCount: null, cpus, memoryMb, diskGb: null, startedAt: 1 });

test("a run's computer's size is the row of that computer's id: an earlier computer's row is not it", async (t) => {
  const { store } = await storeOn(t);
  const row = rowIn(store, "run-1");
  const of = (id) => sizeOfRow(store, "run-1", { entry: "docker", id });
  await row("a", 2, 4096);
  await row("b", 4, 8192);
  await row("c", null, null);
  assert.deepEqual(await of("a"), { cpus: 2, memory_gb: 4 });
  assert.deepEqual(await of("b"), { cpus: 4, memory_gb: 8 });
  assert.equal(await of("c"), null, "its row says none: no figure of another one");
  assert.equal(await of("d"), null, "it has no row: no figure of another one");
});

test("a size is read again after a read that failed, and while no row says anything", async () => {
  const answers = [new Error("the store is closed"), [], [{ provider: "docker", providerId: "a", cpus: 2, memoryMb: null, diskGb: null }]];
  let reads = 0;
  const forRun = async () => {
    const answer = answers[reads++];
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const size = keptSize({ computerIntervals: { forRun } }, "run-1", () => ({ entry: "docker", id: "a" }));
  await assert.rejects(size());
  assert.equal(await size(), null);
  assert.deepEqual(await size(), { cpus: 2 });
  assert.deepEqual(await size(), { cpus: 2 });
  assert.equal(reads, 3);
});

test("a run in a process of its own asks its computer's size of its runner, which keeps it until the computer is another", async (t) => {
  const host = await import("../dist/runner/run-child-host.js");
  const { childDeps } = await import("../dist/runner/run-child-deps.js");
  const { Channel } = await import("../dist/runner/run-channel.js");
  const { heldRedactor } = await import("../dist/runner/redact.js");
  const { store } = await storeOn(t);
  const data = scratch();
  const row = rowIn(store, "run-own");
  await row("a", 2, null);
  await row("b", 8, null);
  let asks = 0;
  const counted = { computerIntervals: { forRun: (runId) => (asks++, store.computerIntervals.forRun(runId)) } };
  let id = "a";
  const size = keptSize(counted, "run-own", () => ({ entry: "docker", id }));
  const deps = { store, sealKey: Buffer.alloc(32, 7), env: {}, data, computerForClaim: async () => ({ size, release: async () => {} }) };
  const reads = { claim: { runId: "run-own", epoch: 1 }, run: { agentId: "agent-own", revisionId: "rev-own", signInHanded: null }, launch: { input: { content: "Hello." } }, revision: { kind: "agentic", body: {} }, claimed: {} };
  const side = host.heldFor(deps, reads, heldRedactor((text) => text), () => {});
  const [a, b] = duplexPair();
  const [runner, child] = [new Channel(a), new Channel(b)];
  t.after(() => (runner.close(), child.close()));
  runner.expose("held", (method, args) => side.held[method](...args));
  const got = await childDeps({ claim: reads.claim, data, signal: new AbortController().signal }, {}, {}, child.remote("held"), child).computerForClaim({}, {}, { hadComputer: async () => false });
  assert.deepEqual(await got.size(), { cpus: 2 });
  assert.deepEqual(await got.size(), { cpus: 2 });
  assert.equal(asks, 1);
  id = "b";
  assert.deepEqual(await got.size(), { cpus: 8 });
  assert.equal(asks, 2);
});
