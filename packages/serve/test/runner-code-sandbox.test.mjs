// A workflow's `code` nodes run in a sandbox of the run's own, never in the runner's process (runner/code-sandbox.ts).
//
// Through the real loop (startRunner over createWorkflowLoop and workflowSpecOf) on a real store, with the real
// claim-time computer (computerForClaim) and its compute meter. The sandbox is a vendor of this test's: its client runs
// each exec as a child process in a folder of its own, so a code node's code that ran there never ran in this process
// (its counter on this process's Math stays unset), and its time is booked as any sandbox's is. Nothing is rented.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readBackOf } from "@parcha/agentrun-computer";
import { anthropicPolicy } from "@parcha/agentrun-harness-claude";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";

for (const name of Object.keys(process.env)) if (/^(AGENTRUN_ARCHIL_|AGENTRUN_SERVE_CODE_NODES|AGENTRUN_CODE_NODES_SANDBOX|AGENTRUN_COMPUTE_)/.test(name)) delete process.env[name];

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createWorkflowLoop } = await import("../dist/runner/workflow-loop.js");
const { workflowSpecOf } = await import("../dist/runner/workflow-spec.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { claimComputer } = await import("../dist/workspace/computer-deps.js");
const { fauxComputers } = await import("../dist/faux-computers.js");
const { runUsageOverStore } = await import("../dist/run-usage.js");
const { viewOverStore } = await import("../dist/store-view.js");
const { codeSandbox, CODE_NODE_MAX_BYTES } = await import("../dist/runner/code-sandbox.js");

const FAUX = fauxComputers();
const RUN = "run-1";
const PRICED = Object.freeze({ id: "faux-priced", api: "anthropic-messages", price: { input: 0, output: 100, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 16_384 });
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };
/** $0.01 a vCPU-second and $0.001 a GiB-second on faux-sandbox. */
const PRICES = { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_FAUX_SANDBOX: "0.01", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_FAUX_SANDBOX: "0.001" };
/** The sandbox a server names for code nodes, as a hosted server's operator sets it. */
const NAMED = { AGENTRUN_CODE_NODES_SANDBOX: "faux-sandbox" };
/** A Mode 2 (hosted) server: run folders on Archil. */
const MODE_2 = { AGENTRUN_ARCHIL_REGION: "aws-us-east-1" };

/** Where a code node counts its calls in the process it runs in: unset here means it never ran in the runner. */
const CALLS = "__agentrunCodeNodeCalls";
const counted = (ret) => `(s) => { Math.${CALLS} = (Math.${CALLS} || 0) + 1; return ${ret}; }`;
const OUT = { type: "object", required: ["n"], properties: { n: { type: "integer" } } };
const flowOf = (root, out = OUT) => ({ v: 2, name: "tally", schemas: { In: { type: "object", additionalProperties: true }, Out: out }, input: { schemaId: "In" }, output: { schemaId: "Out", path: "result" }, root });

const FLOWS = {
  // Its sum is the code's own work on the state, so the run's output is what the sandbox computed.
  plain: { flow: flowOf({ node: "code", label: "sum", code: counted("{ result: { n: s.values.reduce((a, b) => a + b, 0) } }") }), input: { values: [1, 2, 3] }, output: { n: 6 }, execs: 1 },
  "map body": {
    flow: flowOf({ node: "chain", steps: [
      { node: "map", label: "each", itemsPath: "items", as: "doubled", resultPath: "v", body: { node: "code", label: "double", as: "v", code: counted("s.item * 2") } },
      { node: "code", label: "total", code: counted("{ result: { n: s.doubled.reduce((a, b) => a + b, 0) } }") },
    ] }),
    input: { items: [1, 2] },
    output: { n: 6 },
    execs: 3,
  },
};

/** A vendor of sandboxes whose exec runs here as a child process, in a folder of each sandbox's own: create makes one,
 *  connect hands its client, delete ends it. `execs` counts the programs run, `made` the sandboxes created. */
function sandboxVendor(root) {
  const computers = new Map();
  const seen = { made: 0, execs: 0, argv: [], launches: [] };
  const client = (home) => {
    const at = (path) => join(home, path);
    return {
      async call(method, params) {
        try {
          if (method === "files.mkdir") { mkdirSync(at(params.path), { recursive: true }); return { ok: true, value: {} }; }
          if (method === "files.write") {
            const bytes = Buffer.from(params.data, "base64");
            writeFileSync(at(params.path), bytes, params.append ? { flag: "a" } : {});
            return { ok: true, value: { size: statSync(at(params.path)).size } };
          }
          if (method === "files.read") {
            const all = readFileSync(at(params.path));
            const part = all.subarray(params.offset ?? 0, (params.offset ?? 0) + (params.length ?? all.length));
            return { ok: true, value: { data: part.toString("base64"), eof: (params.offset ?? 0) + part.length >= all.length, size: all.length } };
          }
          if (method === "files.remove") { rmSync(at(params.path), { recursive: true, force: true }); return { ok: true, value: {} }; }
          if (method === "exec.run") {
            seen.execs += 1;
            seen.argv.push(params.argv);
            const [program, ...args] = params.argv;
            return await new Promise((resolve) => {
              execFile(program === "node" ? process.execPath : program, args, { cwd: at(params.cwd), env: params.env, timeout: params.timeoutMs }, (error, stdout, stderr) => {
                const timedOut = error?.killed === true;
                resolve({ ok: true, value: { exitCode: error ? (typeof error.code === "number" ? error.code : timedOut ? null : 1) : 0, stdout: Buffer.from(stdout).toString("base64"), stderr: Buffer.from(stderr).toString("base64"), timedOut, truncated: false } });
              });
            });
          }
          return { ok: false, error: { code: "unsupported", message: `this test's sandbox answers no ${method}` } };
        } catch (error) {
          return { ok: false, error: { code: "failed", message: String(error?.message ?? error) } };
        }
      },
      close() {},
    };
  };
  const hello = { protocol: "0.2", version: "test", os: "linux", kind: "linux", arch: "amd64", groups: ["exec", "files", "processes"] };
  const provider = {
    id: "faux-sandbox",
    version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [],
    async list(labels) {
      const held = [...computers.values()].filter((one) => Object.entries(labels).every(([name, value]) => one.labels[name] === value));
      return { ok: true, value: held.map((one) => ({ ref: { id: one.id, name: one.id }, labels: { ...one.labels }, deadline: new Date(Date.now() + 3_600_000), state: "running", network: "open" })) };
    },
    async create(spec) {
      const id = `s${++seen.made}`;
      const home = join(root, id);
      mkdirSync(home, { recursive: true });
      computers.set(id, { id, labels: { ...spec.labels }, home });
      return { ok: true, value: { id, name: id } };
    },
    async attach({ id }) {
      if (!computers.has(id)) return { ok: false, error: { code: "not_found", message: `no computer ${id}` } };
      return { ok: true, value: { id, name: id, spec: { image: "faux", user: "1000:1000", network: "open" } } };
    },
    async connect({ id }) {
      const one = computers.get(id);
      if (!one) return { ok: false, error: { code: "gone", message: `no computer ${id}` } };
      return { ok: true, value: { client: client(one.home), hello, close: async () => {} } };
    },
    async release(ref, how) {
      if (how === "delete") computers.delete(ref.id);
      return { ok: true, value: undefined };
    },
  };
  return { provider, computers, seen };
}

/** run-1 of `shape` through a runner on the workflow loop, until it rests: its view, its row, the vendor, the server. */
async function ranOn(t, env, shape, { sandbox = true, capUsd = 20 } = {}) {
  delete Math[CALLS];
  t.after(() => { delete Math[CALLS]; });
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-code-sandbox-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  let runner;
  t.after(async () => {
    await runner?.close().catch(() => {});
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Flow" }, { id: "rev-1", kind: "workflow", body: { workflow: shape.flow } });
  // The run's launch lets its computer reach a host, as a server's default allow-list does: a code sandbox reaches none.
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: shape.input ?? {}, title: "t", place: { mode: "runner" }, max_cost_usd: capUsd, box_allow: ["github.com"] } });
  const fetch = async () => { throw new Error("a workflow with no model node sends no model request"); };
  const providerOf = () => ({
    modelId: "faux-priced", api: "anthropic-messages", origin: "https://faux.invalid", credential: () => `not-a-secret-${"o"}`,
    policy: anthropicPolicy({ model: "faux-priced", tools: [] }), price: () => 0, capModel: PRICED, fetch,
  });
  const vendor = sandboxVendor(join(dir, "sandboxes"));
  const computerDeps = {
    kinds: FAUX.kinds, keyTable: FAUX.keyTable, providers: { "faux-sandbox": () => vendor.provider },
    keyOf: async (name) => (name === "FAUX_SANDBOX_KEY" ? "not-a-secret" : undefined),
    spec: () => ({ image: "faux", lifetimeMs: 600_000, network: "open", cpus: 2, memoryMb: 4096 }), check: { readBackOf },
  };
  // The claim as production makes it (claimComputer, which fills an absent allow-list from the run's launch), each
  // launch kept for the test to read.
  const computerForClaim = (launch, ...rest) => { vendor.seen.launches.push(launch); return claimComputer(launch, ...rest); };
  const codeSandbox = sandbox ? { computerForClaim, computerDeps, store } : undefined;
  runner = startRunner({ store, createLoop: createWorkflowLoop(workflowSpecOf({ store, providerOf, env, ...(codeSandbox ? { codeSandbox } : {}) })), name: "runner-a", ...TIMING });
  const from = Date.now();
  let row;
  for (;;) {
    row = await server.runs.get(RUN);
    if (["ended", "failed", "stopped", "parked"].includes(row.state) && row.runner === null) break;
    if (Date.now() - from > 60_000) assert.fail(`the run never ended: ${JSON.stringify({ state: row.state, summary: row.summary })}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const view = await viewOverStore(server, RUN, { origin: "http://127.0.0.1:1", serverSecrets: () => [] });
  return { view, row, vendor, server };
}

for (const [name, shape] of Object.entries(FLOWS)) {
  test(`a code node (${name}) runs in the run's sandbox, one sandbox for the run, and never in the runner's process`, { timeout: 120_000 }, async (t) => {
    const { view, vendor } = await ranOn(t, { ...NAMED }, shape);
    assert.equal(view.status, "completed", JSON.stringify({ status: view.status, error: view.error }));
    assert.deepEqual(view.result?.output, shape.output, "the run's output is what the sandbox computed");
    assert.equal(Math[CALLS], undefined, `the code node's code ran ${Math[CALLS]} time(s) in the runner's process`);
    assert.equal(vendor.seen.made, 1, "one sandbox for the whole run");
    assert.equal(vendor.seen.execs, shape.execs, "one program on the sandbox for each code node reached");
    assert.ok(vendor.seen.argv.every((argv) => argv[0] === "node"), "each ran under node on the sandbox");
    assert.equal(vendor.computers.size, 0, "the run's end let the sandbox go");
  });
}

test("a code node's sandbox reaches no network, whatever the run's launch lets its computer reach", { timeout: 120_000 }, async (t) => {
  const { view, vendor } = await ranOn(t, { ...NAMED }, FLOWS.plain);
  assert.equal(view.status, "completed", JSON.stringify({ status: view.status, error: view.error }));
  assert.equal(vendor.seen.launches.length, 1);
  assert.equal(vendor.seen.launches[0].boxAllow, "none", "the code sandbox's claim says no network, so the launch's allow-list is never filled in");
});

test("a run whose cap has no room for its code sandbox's first stretch parks for a raise, and nothing runs", { timeout: 120_000 }, async (t) => {
  // A stretch of the test's sandbox is 300 s of 2 vCPU and 4 GiB: $7.20 at these prices, over a $1 cap.
  const { row, vendor } = await ranOn(t, { ...NAMED, ...PRICES }, FLOWS.plain, { capUsd: 1 });
  assert.equal(row.state, "parked", JSON.stringify({ state: row.state, summary: row.summary }));
  assert.equal(vendor.seen.made, 0, "no sandbox was made");
  assert.equal(vendor.seen.execs, 0, "the code never ran");
  assert.equal(Math[CALLS], undefined);
});

test("a code node stopped short of an outcome on its sandbox fails the run as code_node_failed, in words that name it", { timeout: 120_000 }, async (t) => {
  const shape = { flow: flowOf({ node: "code", label: "sum", code: "() => ({ result: { n: 1, pad: \"x\".repeat(9 * 1024 * 1024) } })" }), input: {} };
  const { view, vendor } = await ranOn(t, { ...NAMED }, shape);
  assert.equal(view.status, "failed");
  assert.equal(view.error?.code, "code_node_failed", JSON.stringify(view.error));
  assert.match(view.error?.message ?? "", new RegExp(`code node "sum" gave a result of \\d+ bytes, over the ${CODE_NODE_MAX_BYTES}`));
  assert.equal(vendor.computers.size, 0, "the failed run let its sandbox go");
});

test("a workflow whose code node is never reached rents no sandbox", { timeout: 120_000 }, async (t) => {
  const shape = { flow: flowOf({ node: "map", label: "each", itemsPath: "items", as: "result", body: { node: "code", label: "double", code: counted("s.item * 2") } }, { type: "array" }), input: { items: [] } };
  const { view, vendor } = await ranOn(t, { ...NAMED }, shape);
  assert.equal(view.status, "completed", JSON.stringify({ status: view.status, error: view.error }));
  assert.equal(vendor.seen.made, 0, "no sandbox was made");
});

test("a code node's sandbox time is booked on the run's ledger as an agent run's sandbox is: compute_time lines, in the run's cost", { timeout: 120_000 }, async (t) => {
  const { view, row, server } = await ranOn(t, { ...NAMED, ...PRICES }, FLOWS.plain);
  assert.equal(view.status, "completed", JSON.stringify({ status: view.status, error: view.error }));
  const records = await journalRecords(server.journal({ runId: RUN, runner: "reader", epoch: row.epoch, until: 0, from: row.state }), ctx);
  const booked = records.entries.filter((entry) => entry.kind === "runner.request" && entry.data?.tool === "compute" && entry.data.hold !== true);
  assert.deepEqual([...new Set(booked.map((entry) => entry.data.tag))].sort(), ["memory", "vcpu"], "its time booked by resource");
  const usage = await runUsageOverStore(server, RUN);
  const lines = usage.lines.filter((line) => line.meter === "compute_time");
  assert.deepEqual(lines.map((line) => [line.provider, line.resource, line.unit]), [["faux-sandbox", "vcpu", "vcpu_second"], ["faux-sandbox", "memory", "gib_second"]]);
  const computeUsd = lines.reduce((sum, line) => sum + line.usd, 0);
  assert.ok(computeUsd > 0, `its sandbox time cost something: $${computeUsd}`);
  assert.ok(Math.abs(row.costUsd - computeUsd) < 1e-9, `the run's cost ${row.costUsd} holds its sandbox time ${computeUsd}`);
  const [interval] = await server.computerIntervals.forRun(RUN);
  assert.ok(interval?.bookedMs > 0, "its interval says how much was booked");
});

test("a hosted (Mode 2) runner never runs a code node in its own process, even with AGENTRUN_SERVE_CODE_NODES=1: it runs in the sandbox", { timeout: 120_000 }, async (t) => {
  const { view, vendor } = await ranOn(t, { ...MODE_2, ...NAMED, AGENTRUN_SERVE_CODE_NODES: "1" }, FLOWS.plain);
  assert.equal(view.status, "completed", JSON.stringify({ status: view.status, error: view.error }));
  assert.equal(Math[CALLS], undefined, "the escape hatch did not open on a hosted runner");
  assert.equal(vendor.seen.execs, 1, "the code node ran in the sandbox");
});

test("a hosted (Mode 2) runner with no sandbox for code nodes never runs one in process, flag or not: the run ends saying so", { timeout: 120_000 }, async (t) => {
  const { view, vendor } = await ranOn(t, { ...MODE_2, AGENTRUN_SERVE_CODE_NODES: "1" }, FLOWS.plain);
  assert.equal(Math[CALLS], undefined, "its code never ran in the runner's process");
  assert.equal(vendor.seen.made, 0);
  assert.equal(view.status, "failed");
  assert.equal(view.error?.code, "code_nodes_off");
  assert.match(view.error?.message ?? "", /code nodes run in a sandbox, and the step "sum" got none.*AGENTRUN_CODE_NODES_SANDBOX/);
});

test("a self-hosted (Mode 1) runner with AGENTRUN_SERVE_CODE_NODES=1 keeps the in-process escape hatch: no sandbox is made", { timeout: 120_000 }, async (t) => {
  const { view, vendor } = await ranOn(t, { ...NAMED, AGENTRUN_SERVE_CODE_NODES: "1" }, FLOWS.plain);
  assert.equal(view.status, "completed", JSON.stringify({ status: view.status, error: view.error }));
  assert.ok(Math[CALLS] >= 1, "the code node ran in this process");
  assert.equal(vendor.seen.made, 0, "no sandbox");
});

test("a code node that fails in the sandbox fails its run, and no sandbox outlives it", { timeout: 120_000 }, async (t) => {
  const shape = { flow: flowOf({ node: "code", label: "sum", code: counted("{ result: { n: s.missing.length } }") }), input: {} };
  const { view, vendor } = await ranOn(t, { ...NAMED }, shape);
  assert.equal(view.status, "failed");
  assert.equal(Math[CALLS], undefined);
  assert.equal(vendor.seen.execs, 1, "it ran on the sandbox");
  assert.equal(vendor.computers.size, 0, "the failed run let its sandbox go");
});

/** A sandbox claim over `vendor`-style client calls: `answer(method, params)` answers each daemon call. */
function heldOver(answer) {
  const calls = [];
  const client = { call: async (method, params) => { calls.push(method); return answer(method, params); }, close() {} };
  let released = 0;
  return { calls, released: () => released, claim: async () => ({ computer: { kind: "sandbox", computer: { id: "s1", client } }, release: async () => { released += 1; } }) };
}
const NODE = { node: "code", label: "sum", code: "() => 1" };
const CTX = { label: "sum", executionPath: "root" };

test("codeSandbox: a code node's own failure is the DSL's WorkflowCodeError, in the words it gives in process", async (t) => {
  const run = ranHere(t);
  for (const [code, words] of [["() => { throw new Error('bad input') }", /code node "sum" failed: bad input/], ["() => 10n", /code node "sum" failed: .*BigInt/], ["() => process.pid", /code node "sum" failed: Cannot read properties of undefined \(reading 'pid'\)/]]) {
    await assert.rejects(run({ ...NODE, code }), (error) => error.name === "WorkflowCodeError" && error.code === "code_transform_failed" && words.test(error.message), code);
  }
});

test("codeSandbox: a program stopped at its time limit, a sandbox with no node, and a failed exit each fail the node in words naming it", async () => {
  const fail = async (exec, words) => {
    const held = heldOver((method) => (method === "exec.run" ? { ok: true, value: exec } : { ok: true, value: {} }));
    const { runCode } = codeSandbox(held.claim, (call) => ({ call }));
    await assert.rejects(runCode(NODE, {}, CTX), (error) => error.code === "code_node_failed" && words.test(error.message));
    assert.ok(held.calls.includes("files.remove"), "its directory is removed whatever happened");
  };
  const b64 = (text) => Buffer.from(text).toString("base64");
  await fail({ exitCode: null, timedOut: true, stdout: "", stderr: "" }, /code node "sum" ran past 30 s/);
  await fail({ exitCode: 127, timedOut: false, stdout: "", stderr: b64("sh: node: not found") }, /code node "sum" did not run: this sandbox has no node/);
  await fail({ exitCode: 1, timedOut: false, stdout: "", stderr: b64("Segmentation fault") }, /code node "sum" failed on the sandbox \(exit 1\): Segmentation fault/);
});

test("codeSandbox: a result over the size a code node may give fails the node, read no further", async () => {
  const held = heldOver((method) => {
    if (method === "exec.run") return { ok: true, value: { exitCode: 0, timedOut: false, stdout: "", stderr: "" } };
    if (method === "files.read") return { ok: true, value: { data: Buffer.from("{").toString("base64"), eof: false, size: CODE_NODE_MAX_BYTES + 1 } };
    return { ok: true, value: {} };
  });
  const { runCode } = codeSandbox(held.claim, (call) => ({ call }));
  await assert.rejects(runCode(NODE, {}, CTX), (error) => error.code === "code_node_failed" && /gave a result of \d+ bytes, over the/.test(error.message));
  assert.equal(held.calls.filter((method) => method === "files.read").length, 1);
});

test("codeSandbox: a state over the size a code node is given is refused before anything is written", async () => {
  const held = heldOver(() => ({ ok: true, value: {} }));
  const { runCode } = codeSandbox(held.claim, (call) => ({ call }));
  await assert.rejects(runCode(NODE, { big: "x".repeat(CODE_NODE_MAX_BYTES) }, CTX), (error) => error.code === "code_node_failed" && /its state is \d+ bytes/.test(error.message));
  assert.ok(!held.calls.includes("files.write"));
});

test("codeSandbox: one claim for the run however many nodes run", async (t) => {
  let claims = 0;
  const run = ranHere(t, { onClaim: () => { claims += 1; } });
  assert.equal(await run({ ...NODE, code: "(s) => s.n + 1" }, { n: 1 }), 2);
  assert.equal(await run({ ...NODE, code: "() => undefined" }), undefined);
  assert.equal(claims, 1);
});

test("codeSandbox: a claim that fails, or a computer that is no sandbox, fails the node with code_nodes_off, told first", async () => {
  for (const claim of [async () => { throw new Error("no key saved for the provider"); }, async () => ({ computer: { kind: "none" }, release: async () => {} })]) {
    const told = [];
    const { runCode } = codeSandbox(claim, (call) => ({ call }), { refused: (error) => told.push(error) });
    await assert.rejects(runCode(NODE, {}, CTX), (error) => error.code === "code_nodes_off" && /code nodes run in a sandbox, and the step "sum" got none/.test(error.message));
    assert.equal(told.length, 1);
  }
});

/** runCode over a sandbox that runs each program here, as a child process in a folder of its own. */
function ranHere(t, { onClaim = () => {} } = {}) {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-code-here-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vendor = sandboxVendor(root);
  const sandbox = codeSandbox(async () => {
    onClaim();
    await vendor.provider.create({ labels: {} });
    const [id] = vendor.computers.keys();
    const connected = await vendor.provider.connect({ id });
    return { computer: { kind: "sandbox", computer: { id, client: connected.value.client } }, release: async () => { rmSync(root, { recursive: true, force: true }); } };
  }, (call) => ({ call }));
  return (node, state = {}) => sandbox.runCode(node, state, CTX);
}

