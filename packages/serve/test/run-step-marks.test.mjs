// A run's step marks (src/step-marks.ts): one log line per awaited step from its create to its first model answer, each
// with its run's id, so scripts/run-steps.mjs rebuilds its timeline from the log alone.
//
// The server's create marks through the API; then a run in a process of its own (run-child-host.ts childLoops, as the
// CLI's runner runs it) on a sandbox from a loopback vendor, its model a loopback gateway that asks one bash call and
// then answers: every step the runner, the run's process, the computer and the loop say, in order, each line its run's.
// Names and order are asserted, never times. No line carries the run's sealed key, the gateway's key or its prompt.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { readBackOf } from "@parcha/agentrun-computer";
import { closeOpenSessions } from "./conformance-pi-adapter.mjs";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { serve, startRun } from "./support.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

// No host model setting or model key from this process reaches the run below: its model is the loopback gateway's.
for (const name of Object.keys(process.env)) if (/^(AGENT_MODEL|ANTHROPIC_|OPENAI_|OPENROUTER_|AWS_)/.test(name)) delete process.env[name];

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { CONFORMANCE_TIMING } = await import("../dist/runner/conformance/harness.js");
const { claimComputer } = await import("../dist/workspace/index.js");
const { childLoops } = await import("../dist/runner/run-child-host.js");
const { routeOf } = await import("../dist/runner/model-route.js");
const { putSealedKey } = await import("../dist/server-keys.js");
const { metricLine } = await import("../dist/runner/runner-metrics.js");

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "run-steps.mjs");
const { stepMarksOf, tableOf, timelinesOf } = await import(SCRIPT);

const RUN = "run-1";
const SEAL_KEY = Buffer.alloc(32, 7);
/** The run's model key, sealed in the store: a fake, never a real key's shape. */
const SEALED = "fake-test-key-step-marks-sealed-0001";
const PROMPT = "List the step-marks folder please.";
const COMMAND = "echo step-marks-command-body";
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

/** A sandbox vendor on loopback: each create a fake computer over the run's folder, its process calls answered ok. */
function sandboxVendor() {
  const held = new Map();
  const provider = {
    id: "fake",
    version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [],
    prepareImage: async () => ({ ok: true, value: "agentrun/computer:prepared" }),
    async list(labels) {
      const listed = [...held.values()].filter((one) => Object.entries(labels).every(([name, value]) => one.labels[name] === value));
      return { ok: true, value: listed.map((one) => ({ ref: one.ref, labels: one.labels, state: "running", network: "none" })) };
    },
    async create(spec, context) {
      // A hosted vendor's own steps reach the run's log through the create's mark hook (CreateContext.mark).
      context.mark?.("create", 0);
      const ref = { id: `c${held.size + 1}`, name: `c${held.size + 1}` };
      held.set(ref.id, { ref, labels: spec.labels, computer: fakeComputer(spec.mount.path) });
      return { ok: true, value: ref };
    },
    async connect(ref) {
      const one = held.get(ref.id);
      return { ok: true, value: { client: one.computer.client, hello: { version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["exec", "files", "processes"] }, close: async () => {} } };
    },
    async attach(ref) {
      const one = held.get(ref.id);
      if (!one) return { ok: false, error: { code: "not_found", message: `no fake computer has the id ${ref.id}` } };
      const read = await one.computer.readBack();
      return { ok: true, value: { ...ref, spec: { image: "i", user: "1000:1000", network: "none", ...(read.ok ? { mount: read.value } : {}) } } };
    },
    async release(ref) {
      held.delete(ref.id);
      return { ok: true, value: undefined };
    },
  };
  return { provider, held };
}

/** run-1 on a sandbox, in a process of its own, its model asking one bash call and then answering: until it rests. The
 *  log (every line the runner, its loops and the run's process said, in order), the gateway and the run's row. */
async function bashRun(t) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "run-step-marks-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  const lines = [];
  const log = (line) => lines.push(line);
  let asked = 0;
  const gw = await startFauxGateway({
    call: (request) => (request.path.endsWith("/v1/messages") && (asked += 1) === 1 ? { name: "bash", input: { command: COMMAND } } : undefined),
    text: "done",
  });
  let runner;
  t.after(async () => {
    await runner?.close().catch(() => {});
    await gw.close();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Box" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work.", computer: { kind: "sandbox", provider: "docker" }, tools: ["bash"] } });
  await putSealedKey(server, SEAL_KEY, "ANTHROPIC_API_KEY", SEALED);
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: PROMPT }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } } });
  await server.flush?.();
  const env = { PATH: process.env.PATH, TMPDIR: dir, ANTHROPIC_BASE_URL: gw.url, AGENTRUN_TELEMETRY: "0", NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT ?? "1" };
  const vendor = sandboxVendor();
  const computerDeps = { kinds: KINDS, providers: { docker: () => vendor.provider }, spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none" }), check: { readBackOf }, log };
  const deps = { env, data: dir, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf, computerForClaim: claimComputer, computerDeps, log };
  const createLoop = childLoops({ deps, isolation: { kind: "process", why: "a test's runner" }, log });
  // The runner's own events as its CLI writes them (runner-metrics.ts metricLine), on the same log.
  const onEvent = (event) => {
    const line = metricLine("runner-a", event);
    if (line) log(line);
  };
  runner = startRunner({ store, name: "runner-a", ...CONFORMANCE_TIMING, leaseMs: 60_000, stopMarginMs: 5_000, createLoop, onEvent });
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return ["ended", "failed", "stopped", "parked"].includes(now.state) && now.runner === null && now;
  }, "the run rests");
  return { lines, gw, row };
}

/** The steps a run on a sandbox says from its claim to its first model answer, in the order their lines are said (each as
 *  its step ends). Not here: runner.wake (the runner may find the run on its poll first), runner.own (a slot's own uid
 *  only), computer.folder and computer.mount_spec (a folder synced in, or on Archil: this one is bound). */
const ORDER = [
  "runner.claim",
  "runner.claim.reads",
  "runner.reseed",
  "runner.place",
  "runner.reads",
  "runner.gateway",
  // Begun with the claim's keys (Mode 2's Archil claim needs none of the steps after it): its one settings read ends first.
  "claim.archil.settings",
  "claim.secrets",
  "runner.slot",
  "runner.viewer",
  "runner.tracing",
  "runner.scratch",
  "workspace.open",
  "runner.inputs",
  "child.spawn",
  "runner.reach",
  "child.start",
  "child.import",
  "child.reach",
  "child.reads",
  "child.archil",
  "child.workspace",
  "child.inputs",
  "child.checkout",
  "child.skills",
  "child.learning",
  "child.mcp",
  // The sandbox starts at the run's first call of it (lazy start): its claim releases older claims' and launches
  // nothing...
  "computer.release_older",
  "computer.launch",
  "computer.claim",
  "child.computer",
  "child.tools",
  "child.secrets",
  "child.route",
  "child.session",
  "loop.spec",
  "loop.user_message",
  "loop.model.request",
  "loop.model.first_token",
  "loop.model.response",
  // ...and the model's bash call, through the gate (its parts, then the whole), pi's checkpoint and the flush before its
  // side effect, makes it: the hop to the runner, its image, the vendor's create, the connect, the provider's read of
  // the machine under the folder's attach, and its scratch folder made; then the call's computer calls kept, the
  // beforeResult point, and its result up to the next model request.
  "loop.gate.intent",
  "loop.gate.wrap_up",
  "loop.gate.spec",
  "loop.gate",
  "loop.tool.checkpoint",
  "loop.tool.flush",
  "computer.hop",
  "computer.image",
  "computer.meter",
  "computer.vendor.create",
  "computer.create",
  "computer.interval",
  "computer.connect",
  "computer.provider_attach",
  "computer.attach",
  "computer.scratch",
  "loop.tool.calls",
  "loop.tool.before_result",
  "loop.tool.result",
];

test("the server's create says the run's create and its queue, each line its run's", { timeout: 60_000 }, async (t) => {
  const lines = [];
  const { api } = await serve(t, { runner: false, log: (line) => lines.push(line) });
  const run = await startRun(api, "marks-1", PROMPT);
  const marks = stepMarksOf(lines.join("\n"));
  assert.deepEqual(marks.map((mark) => mark.step), ["run.create", "run.queued"], lines.join("\n"));
  assert.ok(marks.every((mark) => JSON.stringify(run).includes(`"${mark.run}"`)), `each line names the run the create answered: ${JSON.stringify(run)}`);
  for (const line of lines.filter((one) => / event=step /.test(one))) assert.ok(!line.includes(PROMPT), line);
  assert.ok(marks.every((mark) => mark.ms >= 0));
  assert.equal(marks[1].ms, 0, "the queue is a point");
});

test("an inline create (POST /runs) says the run's create, from before its agent and revision work, and its queue; a replay of its key says neither again", { timeout: 60_000 }, async (t) => {
  const lines = [];
  const { api } = await serve(t, { runner: false, log: (line) => lines.push(line) });
  const body = { external: { source: "host", kind: "expert", id: "marks-9", version: 1 }, definition: { name: "Marks 9", description: "Answers questions.", instructions: "Answer.", skills: [], tools: [] }, input: { content: PROMPT } };
  const sent = Date.now();
  const run = await api("POST", "/runs", body, { "idempotency-key": "step-marks-inline" });
  const answered = Date.now();
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const marks = stepMarksOf(lines.join("\n"));
  assert.deepEqual(marks.map((mark) => mark.step), ["run.create", "run.queued"], lines.join("\n"));
  assert.ok(marks.every((mark) => mark.run === run.body.run_id), `each line names the run the create answered: ${run.body.run_id}`);
  // The create's mark holds the inline agent's work (its first run makes the agent and its revision): it began after the
  // request was sent and ended before its answer.
  assert.ok(marks[0].start >= sent - 1 && marks[0].end <= answered + 1, `the create is inside the request: ${JSON.stringify(marks[0])} sent ${sent} answered ${answered}`);
  assert.equal(marks[1].ms, 0, "the queue is a point");
  assert.ok(marks[1].end >= marks[0].end);
  for (const line of lines.filter((one) => / event=step /.test(one))) assert.ok(!line.includes(PROMPT), line);
  const again = await api("POST", "/runs", body, { "idempotency-key": "step-marks-inline" });
  assert.equal(again.body.run_id, run.body.run_id, "the replay is the same run");
  assert.equal(stepMarksOf(lines.join("\n")).length, 2, "a replay creates nothing: no marks");
});

test("a run on a sandbox in a process of its own: one bash call, and every step from its claim to its first model answer is said once, in order, each line its run's, none with a key or the prompt", { timeout: 120_000 }, async (t) => {
  const { lines, gw, row } = await bashRun(t);
  assert.equal(row.state, "ended", `the run ran: ${JSON.stringify(row)}\n${lines.join("\n")}`);
  assert.ok(gw.requests.some((request) => request.headers["x-api-key"] === SEALED), "the sealed key reached the model, so its absence below is a cut, not a key never held");
  const answered = gw.requests.filter((request) => request.path.endsWith("/v1/messages")).at(-1);
  assert.ok(JSON.stringify(answered?.body?.messages ?? []).includes("tool_result"), "the bash call ran and its result went back to the model");
  const steps = lines.filter((line) => /(?:^|\s)event=step(?:\s|$)/.test(line));
  const marks = stepMarksOf(steps.join("\n"));
  assert.equal(marks.length, steps.length, `every step line parses:\n${steps.join("\n")}`);
  assert.ok(marks.every((mark) => mark.run === RUN), `each line its run's:\n${steps.join("\n")}`);
  // In the order the lines were said: each as its step ends, so a step that holds others (the spec, the claim's computer)
  // follows those it holds. Its timeline (the script's) orders them by their start.
  const said = marks.map((mark) => mark.step).filter((step) => step !== "runner.wake");
  assert.deepEqual(said, ORDER, `every step once, in order:\n${said.join("\n")}`);
  const [timeline] = timelinesOf(marks);
  assert.deepEqual(timeline.steps.map((step) => step.step).sort(), marks.map((mark) => mark.step).sort(), "the timeline holds every step");
  t.diagnostic(tableOf(timeline));
  for (const step of ["claim.secrets", "child.secrets"]) assert.match(steps.find((line) => line.includes(`step=${step} `)), / count=\d+/, `${step} says its count`);
  for (const step of ["computer.create", "computer.vendor.create"]) assert.match(steps.find((line) => line.includes(`step=${step} `)), / vendor=docker(\s|$)/, `${step} names its vendor`);
  assert.match(steps.find((line) => line.includes("step=computer.launch ")), / vendor=docker lazy=1$/, "the claim's launch makes nothing: it says so");
  for (const step of ["loop.model.request", "runner.claim.reads"]) assert.ok(marks.find((mark) => mark.step === step), step);
  assert.equal(marks.find((mark) => mark.step === "loop.model.request").ms, 0, "a request's leaving is a point");
  // Only run ids, step names, vendor labels, counts and ms: never the key, the prompt or the command.
  for (const line of lines) {
    assert.ok(!line.includes(SEALED), `a line carries the sealed key: ${line}`);
    assert.ok(!line.includes("fake-test-key"), `a line carries a key: ${line}`);
  }
  for (const line of steps) for (const word of [PROMPT, COMMAND, "Work.", gw.url]) assert.ok(!line.includes(word), `a step line carries ${word}: ${line}`);
  for (const mark of marks) for (const [name, value] of Object.entries(mark.fields)) assert.match(`${name}=${value}`, /^(vendor=[a-z0-9-]+|count=\d+|mode=[a-z0-9_]+|from=[a-z_]+|epoch=\d+|kept=1|lazy=1|ordinal=\d+|caller=[a-z_]+|bytes=\d+|files=\d+)$/, `a step's fields are labels and counts: ${name}=${value}`);
  assert.deepEqual(marks.find((mark) => mark.step === "computer.provider_attach").fields, { ordinal: "1", caller: "setup" }, "the claim's first read of its machine, by the sandbox's set-up");
  assert.deepEqual(marks.find((mark) => mark.step === "runner.inputs").fields, { bytes: String(Buffer.byteLength(JSON.stringify({ content: PROMPT }))), files: "0" }, "the inputs step says its input's size in bytes and how many uploads it placed");
});

const FIXTURE = [
  "noise before any mark",
  "at=2026-12-02T10:00:00.120Z event=step run=run-a step=run.create ms=120",
  "at=2026-12-02T10:00:00.120Z event=step run=run-a step=run.queued ms=0",
  "at=2026-12-02T10:00:00.130Z event=step run=run-b step=run.create ms=10",
  "agentrun-serve runner: at=2026-12-02T10:00:01.000Z event=step run=run-a step=computer.create ms=700 vendor=daytona",
  "at=2026-12-02T10:00:00.250Z event=runner_claim runner=r run=run-a",
  "at=2026-12-02T10:00:00.200Z event=step run=run-a step=runner.claim ms=50 from=queued epoch=1",
  "at=2026-12-02T10:00:01.500Z event=step run=run-a step=loop.model.response ms=200",
  "at=2026-12-02T10:00:01.300Z event=step run=run-a step=loop.model.request ms=0",
  "at=2026-12-02T10:00:01.300Z event=step run=run-a step=claim.secrets ms=bad",
].join("\n");

test("a point reads 0 whatever ms its moment falls on: a step under a ms is never 1 by its two ends' rounding", async (t) => {
  const { stepSpan } = await import("../dist/step-marks.js");
  const origin = performance.timeOrigin;
  // A start whose epoch ms ends in .4 and its end 0.2 ms later, in .6: each end rounded alone reads a ms apart.
  const start = 1000 + 0.4 - (origin % 1);
  const now = t.mock.method(performance, "now", () => start + 0.2);
  assert.deepEqual(stepSpan(start), { ms: 0, at: Math.round(origin + start) }, "a point: 0, at its start's ms");
  // A step past a ms keeps each end read to the ms, so steps begun at one moment share their start.
  now.mock.mockImplementation(() => start + 5.3);
  assert.deepEqual(stepSpan(start), { ms: Math.round(origin + start + 5.3) - Math.round(origin + start), at: Math.round(origin + start + 5.3) });
});

test("a model request's leaving is a point on one clock read: it reads 0 at the request's moment, however far the clock moves after it", async (t) => {
  const { observeTrace } = await import("../dist/runner/loop/observe.js");
  const lines = [];
  const observation = observeTrace(Promise.resolve(undefined), { log: (line) => lines.push(line), redact: (text) => text, mcp: () => false, run: async () => ({}) });
  observation.bindSteps(RUN);
  // The request is read at 100; any later read of the clock is a whole ms on, at 101.
  const reads = [100];
  t.mock.method(performance, "now", () => reads.shift() ?? 101);
  assert.equal(observation.ownRequest(1), true);
  const [mark] = stepMarksOf(lines.join("\n"));
  assert.equal(mark.step, "loop.model.request");
  assert.equal(mark.ms, 0, "a request's leaving is a point");
  assert.equal(mark.end, Math.round(performance.timeOrigin + 100), "at the moment the request was read");
});

test("run-steps.mjs: each run's steps from a log, in the order they began, offsets from the create's start, as a table and as JSON", () => {
  const json = JSON.parse(execFileSync(process.execPath, [SCRIPT, "--json"], { input: FIXTURE, encoding: "utf8" }));
  assert.deepEqual(json.runs.map((run) => run.run), ["run-a", "run-b"]);
  const [a, b] = json.runs;
  assert.equal(a.at, "2026-12-02T10:00:00.000Z", "zero is the create's start");
  assert.deepEqual(a.steps.map((s) => [s.step, s.offsetMs, s.ms]), [
    ["run.create", 0, 120],
    ["run.queued", 120, 0],
    ["runner.claim", 150, 50],
    ["computer.create", 300, 700],
    ["loop.model.request", 1300, 0],
    ["loop.model.response", 1300, 200],
  ]);
  assert.deepEqual(a.steps.find((s) => s.step === "runner.claim").fields, { from: "queued", epoch: "1" });
  assert.deepEqual(a.steps.find((s) => s.step === "computer.create").fields, { vendor: "daytona" });
  assert.deepEqual(b.steps, [{ step: "run.create", offsetMs: 0, ms: 10, fields: {} }]);
  const table = execFileSync(process.execPath, [SCRIPT, "--run", "run-a"], { input: FIXTURE, encoding: "utf8" });
  const rows = table.trimEnd().split("\n");
  assert.equal(rows[0], "run run-a (from 2026-12-02T10:00:00.000Z)");
  assert.match(rows[1], /^offset_ms\s+ms\s+step\s+fields$/);
  assert.match(rows[5], /^\s*300\s+700\s+computer\.create\s+vendor=daytona$/);
  assert.equal(rows.length, 8, table);
  assert.ok(!table.includes("run-b"));
  assert.equal(execFileSync(process.execPath, [SCRIPT], { input: "nothing here\n", encoding: "utf8" }), "no step marks\n");
});
