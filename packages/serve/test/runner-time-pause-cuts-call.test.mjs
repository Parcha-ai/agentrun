// A refused time hold takes effect at once: a computer whose next stretch its run's budgets can't hold keeps billing while
// a long command runs on it, so the pause cuts the tool call in flight, as a person's stop does, and the run parks for
// money right then. Its computer goes with that park, nothing kept. Before, the pause was only recorded, and the run
// parked at its next model request, after the command's own timeout.
//
// Through the runner, the pi spec and the adapter loop as they really run, with a desktop on Daytona (which has a shell)
// from a stand-in for its vendor. The command is a script's computer.shell.run: it runs until its call is aborted, as
// computerd's exec.run does, and the model is a loopback gateway. The run's limits are grants and no cash: a $1 Daytona
// allowance for its desktop's time and a $1 Anthropic allowance for its model's requests (time and other $0), so its cap
// is $2 and the desktop stops at Daytona's $1. Daytona's vCPU is priced at $0.001 a second: the desktop's two cost $0.002 a second, $0.60 a
// stretch. The meter's clock and its stretches are the test's (computerForClaim's now, compute.every): the
// command runs for 10 minutes on that clock, never in a sleep.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readBackOf } from "@parcha/agentrun-computer";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { closeOpenSessions } from "./conformance-pi-adapter.mjs";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

// No host model setting or model key from this process reaches the run below: its model is the loopback gateway's.
for (const name of Object.keys(process.env)) if (/^(AGENT_MODEL|ANTHROPIC_|OPENAI_|OPENROUTER_|AWS_)/.test(name)) delete process.env[name];

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { CONFORMANCE_TIMING } = await import("../dist/runner/conformance/harness.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { computerForClaim } = await import("../dist/workspace/index.js");
const { routeOf } = await import("../dist/runner/model-route.js");
const { putSealedKey } = await import("../dist/server-keys.js");
const { keptKeyOf } = await import("../dist/workspace/computer-kept.js");

const RUN = "run-1";
const SEAL_KEY = Buffer.alloc(32, 7);
after(closeOpenSessions);

/** Daytona's vCPU at $0.001 a second: the desktop's two are $0.002 a second. */
const PRICES = { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_DAYTONA: "0.001" };
const RATE = 0.002;
/** A stretch of the meter's clock (compute-cost.ts COMPUTE_STRETCH_S, in ms): $0.60 of the desktop's time. */
const STRETCH_MS = 300_000;
/** The command's own length on the meter's clock: 10 minutes. */
const COMMAND_MS = 600_000;

const until = async (done, what, ms = 60_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};
/** Whether `done` holds within `ms`: a bounded wait that never throws, so the assertions after it say what was missed. */
const within = (done, ms) => until(done, "", ms).then(() => true, () => false);

/** How far the test moves the meter's clock at a time while the command runs (as runner-compute-priced passes it). */
const CLOCK_STEP_MS = 1_000;

/** The meter's clock and its stretches, the test's: `pass(ms)` moves the clock on and runs each tick that falls due, at
 *  its own moment (a stretch cut to its budget's room ticks where it ends). `ticked`: the moment of the last tick run. */
function testClock() {
  let at = Date.now();
  let ticked = at;
  const ticks = new Set();
  return {
    now: () => at,
    ticked: () => ticked,
    every: (tick, ms) => {
      const one = { tick, ms, due: at + ms };
      ticks.add(one);
      return () => ticks.delete(one);
    },
    pass(ms) {
      const to = at + ms;
      for (;;) {
        const next = [...ticks].filter((one) => one.due <= to).sort((a, b) => a.due - b.due)[0];
        if (!next) break;
        at = Math.max(at, next.due);
        next.due += Math.max(1, next.ms);
        ticked = at;
        next.tick();
      }
      at = to;
    },
  };
}

/** Daytona's stand-in: each desktop made over a folder of its own, deleted at its release. A command its shell runs
 *  (exec.run) runs until its call is aborted, then answers refused "aborted", as computerd's does: `started` settles
 *  when the first starts, and `cut` holds each command an abort ended. */
function daytona(dir) {
  const held = new Map();
  const released = [];
  const cut = [];
  let made = 0;
  let begin;
  const started = new Promise((resolve) => (begin = resolve));
  /** The command `params` runs until `signal` aborts it. */
  const running = (params, signal) => {
    begin(params.argv);
    return new Promise((resolve) => {
      const end = () => {
        cut.push(params.argv.join(" "));
        resolve({ ok: false, error: { code: "aborted", message: "the command was aborted" } });
      };
      if (signal?.aborted) end();
      else signal?.addEventListener("abort", end, { once: true });
    });
  };
  const provider = {
    id: "daytona",
    version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [],
    async list(labels) {
      const listed = [...held.values()].filter((one) => Object.entries(labels).every(([name, value]) => one.labels[name] === value));
      return { ok: true, value: listed.map((one) => ({ ref: one.ref, labels: one.labels, state: "running", network: "none" })) };
    },
    async create(spec) {
      const ref = { id: `sb${(made += 1)}`, name: `sb${made}` };
      const computer = fakeComputer(spec.mount?.path ?? dir);
      const client = { ...computer.client, call: (method, params, options) => (method === "exec.run" ? running(params, options?.signal) : computer.client.call(method, params, options)) };
      held.set(ref.id, { ref, labels: spec.labels, client });
      return { ok: true, value: ref };
    },
    async connect(ref) {
      return { ok: true, value: { client: held.get(ref.id).client, hello: { version: "0", os: "linux", kind: "desktop", arch: "amd64", groups: ["exec", "files", "processes", "screen", "input.pointer", "input.keys", "apps"] }, close: async () => {} } };
    },
    async attach(ref) {
      if (!held.has(ref.id)) return { ok: false, error: { code: "not_found", message: `no desktop ${ref.id}` } };
      return { ok: true, value: { ...ref, spec: { image: "i", user: "1000:1000", network: "none" } } };
    },
    async release(ref, how) {
      released.push([ref.id, how]);
      if (how === "delete") held.delete(ref.id);
      return { ok: true, value: undefined };
    },
  };
  return { provider, held, released, cut, started };
}

/** run-1 on a Daytona desktop under a $1 Daytona allowance, its model asking for a 10-minute command and then saying
 *  done. Once the command runs, the meter's clock passes a second at a time: each stretch it ran is booked, the one
 *  after a whole stretch cut to the allowance's room, and the next one, which the allowance can't hold, is refused. Its row once it rests (or once `restMs` passed), the vendor, the
 *  pauses and the interval. */
async function longCommandRun(t, { restMs = 30_000 } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "runner-time-pause-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  const clock = testClock();
  const paused = [];
  const interval = async () => (await server.computerIntervals.forRun(RUN))[0];
  let asked = 0;
  const gw = await startFauxGateway({
    call: () => ((asked += 1) === 1 ? { name: "codemode", input: { script: `return await computer.shell.run("sleep ${COMMAND_MS / 1000}");` } } : undefined),
    text: "done",
  });
  const vendor = daytona(dir);
  let runner;
  t.after(async () => {
    await runner?.close().catch(() => {});
    await gw.close();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Box" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work.", computer: { kind: "desktop", provider: "daytona" }, tools: ["bash"] } });
  await putSealedKey(server, SEAL_KEY, "ANTHROPIC_API_KEY", "not-a-secret-time-pause");
  await putSealedKey(server, SEAL_KEY, "DAYTONA_API_KEY", "not-a-secret-time-pause");
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Work." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5-5" }, max_cost_usd: 2, limits: { time_usd: 0, other_usd: 0, allowances: [{ provider: "daytona", usd: 1 }, { provider: "anthropic", usd: 1 }] } } });
  await server.flush?.();
  const env = { PATH: process.env.PATH, TMPDIR: dir, ANTHROPIC_BASE_URL: gw.url, NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT ?? "1", ...PRICES };
  const computerDeps = { kinds: KINDS, providers: { daytona: () => vendor.provider }, spec: () => ({ image: "i", lifetimeMs: 3_600_000, network: "none", cpus: 2, memoryMb: 4096 }), check: { readBackOf } };
  // The runner's computerForClaim on the test's clock and stretches, each pause of the run's cap seen on its way.
  const metered = (launch, on, given) => {
    const compute = given.compute && { ...given.compute, every: clock.every, ledger: { ...given.compute.ledger, pause: async (refusal) => { paused.push(refusal); await given.compute.ledger.pause(refusal); } } };
    return computerForClaim(launch, on, { ...given, now: clock.now, ...(compute ? { compute } : {}) });
  };
  const deps = { env, data: dir, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf, computerForClaim: metered, computerDeps, log: () => {} };
  const createLoop = createDispatchLoop({ launchOf: (runId) => store.runs.launch(runId), resolve: (name, given) => (name === "pi" ? createAdapterLoop((claim, run) => adapterRunSpecFromLaunch(given, run, deps, claim)) : undefined) });
  runner = startRunner({ store, name: "runner-a", ...CONFORMANCE_TIMING, leaseMs: 60_000, stopMarginMs: 5_000, createLoop });
  await Promise.race([vendor.started, until(async () => ["ended", "failed", "stopped", "parked"].includes((await server.runs.get(RUN)).state), "the command starts", 60_000).then(async () => { const row = await server.runs.get(RUN); const records = await journalRecords(server.journal({ runId: RUN, runner: "reader", epoch: row.epoch, until: 0, from: row.state }), ctx); assert.fail(`the run rested before its command started: ${JSON.stringify(row)} ${JSON.stringify(records.entries.filter((e) => /tool|result/i.test(e.kind) || /bash/.test(JSON.stringify(e.data ?? "").slice(0, 2000))).map((e) => [e.kind, JSON.stringify(e.data).slice(0, 600)]))}`); })]);
  // The command runs: stretches pass on the meter's clock, each tick booking what ran and asking for the next, until the
  // allowance refuses one, at most the command's 10 minutes.
  // A second at a time, as runner-compute-priced passes it: a stretch cut to its budget's room ticks where it ends, so the
  // clock never runs past a tick before its booking and its next hold land. At most the command's 10 minutes.
  let passed = 0;
  await within(async () => paused.length > 0 || passed >= COMMAND_MS || (clock.pass(CLOCK_STEP_MS), (passed += CLOCK_STEP_MS), false), 60_000);
  // The pause's latency on the meter's clock: from the tick its hold was refused at to the step the pause landed in,
  // after which the clock stands still. The desktop ran that long past its allowance (pause to stop).
  const pauseMs = clock.now() - clock.ticked();
  await within(async () => {
    const now = await server.runs.get(RUN);
    return ["ended", "failed", "stopped", "parked"].includes(now.state) && now.runner === null;
  }, restMs);
  return { server, store, vendor, paused, pauseMs, row: await server.runs.get(RUN), interval: await interval() };
}

/** What the run's journal booked of the desktop's time, in USD: its compute steps' settled charges (no hold-only step). */
async function bookedComputeUsd(server, row) {
  const records = await journalRecords(server.journal({ runId: RUN, runner: "reader", epoch: row.epoch, until: 0, from: row.state }), ctx);
  const requests = records.entries.filter((entry) => entry.kind === "runner.request" && entry.data?.tool === "compute" && entry.data.hold !== true);
  const turns = records.entries.filter((entry) => entry.kind === "runner.turn");
  return requests.reduce((sum, request) => sum + (turns.find((turn) => turn.data?.turn === request.data.turn)?.data?.usd ?? 0), 0);
}

test("a 10-minute shell command on a $1 Daytona allowance stops within one tick of $1, with no kept row: the refused stretch cuts the command and parks the run for money, its desktop deleted", { timeout: 120_000 }, async (t) => {
  const { server, vendor, paused, pauseMs, row, interval } = await longCommandRun(t);
  assert.equal(paused.length, 1, `the allowance refused the next stretch once: ${JSON.stringify(paused)}`);
  assert.equal(paused[0].code, "spend_cap_reached");
  // Within the one tick that was refused: the command cut, and the run parked, with no more of the meter's clock passing.
  assert.ok(vendor.cut.length === 1 && vendor.cut[0].endsWith(`sleep ${COMMAND_MS / 1000}`), `the command in flight was cut at the refused tick: ${JSON.stringify(vendor.cut)}`);
  assert.equal(row.state, "parked", `the run parked at the refused tick, its command cut: ${JSON.stringify(row)}`);
  assert.equal(row.runner, null);
  // A park for money keeps nothing: no kept row, the desktop deleted at the park.
  assert.equal(await server.settings.get(keptKeyOf(RUN)), undefined, "no kept row");
  assert.deepEqual(vendor.released.filter(([, how]) => how === "delete").map(([id]) => id), ["sb1"], `the desktop deleted at the park: ${JSON.stringify(vendor.released)}`);
  assert.equal(vendor.held.size, 0, "Daytona holds none of the run's desktops");
  // What it ran is booked, within one tick of the allowance's $1: its last stretch cut to end at $1, where it was
  // refused. The clock passes CLOCK_STEP_MS at a time while that refusal lands (pauseMs), and the desktop's time over
  // those steps is owed and booked at its stop: at most RATE × pauseMs past $1, the pause-to-stop term (R × P) of
  // #4419's overshoot table, and the pause lands well within a stretch.
  assert.ok(pauseMs >= 0 && pauseMs < STRETCH_MS, `the pause landed within a stretch of its refused tick: ${pauseMs} ms`);
  const usd = await bookedComputeUsd(server, row);
  t.diagnostic(`pause landed ${pauseMs} ms (meter clock) after its refused tick; booked $${usd}`);
  assert.ok(usd <= 1 + RATE * (pauseMs / 1000) + 1e-9 && usd >= 1 - RATE * (STRETCH_MS / 1000) - 1e-9, `booked within one tick of $1, plus ${pauseMs} ms owed: ${usd}`);
  assert.ok(interval?.bookedMs >= STRETCH_MS && interval.bookedMs < COMMAND_MS, `the desktop's time booked up to the cut, never the command's 10 minutes: ${interval?.bookedMs} ms`);
});
