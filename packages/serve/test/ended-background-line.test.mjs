// When background commands are still running at a run's end and are ended with the run, the timeline shows one plain
// host phase line ("Ended with the run: N background command(s) that was still running."), and nothing when none were
// running, without changing the run's state, answer, or ending behavior and without putting command text in the line
// or logs. Covers Pi (adapterRunSpecFromLaunch), a CLI harness (cliRunSpecFromLaunch), person's Stop, claim lost while
// ending, and a run that saves a project in its own process (runTools.settleProject + end).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { readBackOf } from "@parcha/agentrun-computer";
import { closeOpenSessions, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { realProcesses } from "./workspace-fake-processes.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";
import { queue, release, STEADY_LEASE, stores } from "./runner-support.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { cliRunSpecFromLaunch } = await import("../dist/runner/cli-run-spec.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { claimComputer, localWorkspace } = await import("../dist/workspace/index.js");
const { runTools } = await import("../dist/workspace/run-tools.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { viewOverStore } = await import("../dist/store-view.js");
const { renderText } = await import("../dist/timeline/render-text.js");

const RUN = "run-1";
const SEAL_KEY = Buffer.alloc(32, 7);
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30, interruptBackoffMs: 20 };
const FAUX_HARNESS = new URL("./fixtures/faux-harness.mjs", import.meta.url).pathname;
const HELLO = { version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["exec", "files", "processes"] };
const ENDED_RE = /^Ended with the run:/;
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

/** Real processes on fakeComputer with process.list reporting each started process's live state. */
function trackedRealProcesses(computer, root, seeded = []) {
  realProcesses(computer, root);
  const origStart = computer.overrides["process.start"];
  const origWait = computer.overrides["process.wait"];
  const origSignal = computer.overrides["process.signal"];
  const started = [];
  const fake = seeded.map((p) => ({ ...p }));
  computer.overrides["process.start"] = async (params) => {
    const res = await origStart(params);
    started.push({ id: res.id, argv: params.argv, startedAt: Date.now() });
    return res;
  };
  computer.overrides["process.signal"] = async (params) => {
    const one = fake.find((p) => p.id === params.id);
    if (one) {
      one.running = false;
      one.signal = params.signal;
      return {};
    }
    return origSignal(params);
  };
  computer.overrides["process.list"] = async () => {
    const processes = [...fake];
    for (const item of started) {
      const state = await origWait({ id: item.id, timeoutMs: 0 });
      processes.push({ id: item.id, argv: item.argv, running: state.running, exitCode: state.exitCode, signal: state.signal, startedAt: item.startedAt });
    }
    return { processes, truncated: false, next: 0 };
  };
  return computer;
}

/** Stand-in Docker provider whose sandboxes run real tracked processes (and optional seeded background processes). */
function sandboxes({ seeded = [] } = {}) {
  const held = new Map();
  let made = 0;
  const provider = {
    id: "fake",
    version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [],
    prepareImage: async () => ({ ok: true, value: "agentrun/computer:prepared" }),
    list: async () => ({ ok: true, value: [] }),
    async create(spec) {
      const id = `c${++made}`;
      held.set(id, trackedRealProcesses(fakeComputer(spec.mount.path), spec.mount.path, seeded));
      return { ok: true, value: { id, name: id } };
    },
    async connect(ref) {
      const one = held.get(ref.id);
      return { ok: true, value: { client: { call: (method, params, options) => one.client.call(method, params, options), close() {} }, hello: HELLO, close: async () => {} } };
    },
    async attach(ref) {
      const one = held.get(ref.id);
      if (!one) return { ok: false, error: { code: "not_found", message: `no fake computer has the id ${ref.id}` } };
      const read = await one.readBack();
      return { ok: true, value: { ...ref, spec: { image: "i", user: "1000:1000", network: "none", ...(read.ok ? { mount: read.value } : {}) } } };
    },
    async release(ref) {
      held.delete(ref.id);
      return { ok: true, value: undefined };
    },
  };
  return { provider, held };
}

async function opened(t, body, launch, { seeded = [] } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ended-bg-line-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  const runners = [];
  t.after(async () => {
    for (const runner of runners) await runner.close().catch(() => {});
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Box" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work.", computer: { kind: "sandbox", provider: "docker" }, ...body } });
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: launch });
  await server.flush?.();
  const docker = sandboxes({ seeded });
  const computerDeps = { kinds: KINDS, providers: { docker: () => docker.provider }, spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none" }), check: { readBackOf } };
  const ends = [];
  const onEvent = (event) => event.type === "released" && ends.push(event.end);
  const settled = (states = ["ended", "failed", "stopped"]) => until(async () => {
    const now = await server.runs.get(RUN);
    return states.includes(now.state) && now.runner === null && ends.length > 0 && now;
  }, "the run is released");
  const timeline = () => runTimeline(server, RUN, ctx);
  const served = () => viewOverStore(server, RUN, { origin: "https://run.test", serverSecrets: () => [] });
  return { dir, server, store, runners, docker, computerDeps, onEvent, settled, timeline, served };
}

const PI = { input: { content: "Work." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5.5" } };
const CODEX = { input: { content: "Work." }, title: "t", place: { mode: "runner" }, harness: "codex", model: { provider: "openai", modelId: "gpt-6.1-sol" } };
const endedRows = (rows) => rows.filter((row) => row.kind === "phase" && ENDED_RE.test(row.summary ?? ""));

async function piRun(t, script, { fetchWrap } = {}) {
  const run = await opened(t, { tools: ["bash", "bash_background"] }, PI);
  const requests = [];
  const origin = scriptedOrigin(script, requests);
  const fetch = fetchWrap ? fetchWrap(origin, run) : origin;
  const route = { model: "claude-sonnet-5.5", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "not-a-secret" }, fetch };
  const deps = { env: {}, data: run.dir, journal: (claim) => run.store.journal(claim), store: run.store, sealKey: SEAL_KEY, routeOf: async () => route, computerForClaim: claimComputer, computerDeps: run.computerDeps };
  run.runners.push(startRunner({ store: run.store, name: "runner-a", ...TIMING, onEvent: run.onEvent, createLoop: createAdapterLoop((claim, run_) => adapterRunSpecFromLaunch(PI, run_, deps, claim)) }));
  const row = await run.settled();
  const rows = await run.timeline();
  return { ...run, row, rows, view: await run.served() };
}

const answerOf = (rows) => rows.find((r) => r.kind === "final_answer")?.summary;

test("pi: 1 background command left running at final answer shows one singular phase line, leaves answer/state unchanged, and omits command text", { timeout: 120_000 }, async (t) => {
  const secretCmd = "echo SECRET_BG_TOKEN_ONE && sleep 60";
  const run = await piRun(t, [
    { call: "bash_background", args: { command: secretCmd } },
    { say: "all done" },
  ]);
  assert.equal(run.row.state, "ended");
  assert.equal(answerOf(run.rows), "all done");
  const lines = endedRows(run.rows);
  assert.equal(lines.length, 1, JSON.stringify(run.rows.map((r) => [r.kind, r.summary])));
  assert.equal(lines[0].summary, "Ended with the run: 1 background command that was still running.");
  assert.ok(!lines[0].summary.includes("SECRET_BG_TOKEN_ONE"), "no command text in the phase line");
  assert.ok(!lines[0].summary.includes("sleep 60"), "no command text in the phase line");
  assert.ok(renderText(run.rows).includes("Ended with the run: 1 background command that was still running."));
});

test("pi: 0 background commands left running writes no ended-background phase line", { timeout: 120_000 }, async (t) => {
  const run = await piRun(t, [
    { call: "bash", args: { command: "true" } },
    { say: "clean finish" },
  ]);
  assert.equal(run.row.state, "ended");
  assert.equal(answerOf(run.rows), "clean finish");
  assert.deepEqual(endedRows(run.rows), []);
});

test("pi: 2 background commands left running shows one plural phase line with no command text", { timeout: 120_000 }, async (t) => {
  const run = await piRun(t, [
    { call: "bash_background", args: { command: "echo SECRET_FIRST && sleep 60" } },
    { call: "bash_background", args: { command: "echo SECRET_SECOND && sleep 60" } },
    { say: "two left" },
  ]);
  assert.equal(run.row.state, "ended");
  assert.equal(answerOf(run.rows), "two left");
  const lines = endedRows(run.rows);
  assert.equal(lines.length, 1, JSON.stringify(run.rows.map((r) => [r.kind, r.summary])));
  assert.equal(lines[0].summary, "Ended with the run: 2 background commands that were still running.");
  assert.ok(!lines[0].summary.includes("SECRET_FIRST") && !lines[0].summary.includes("SECRET_SECOND"));
});

test("pi: person's Stop with 1 background command running shows one phase line and keeps state stopped", { timeout: 120_000 }, async (t) => {
  let reqs = 0;
  let stopSent = false;
  const run = await piRun(
    t,
    [
      { call: "bash_background", args: { command: "echo SECRET_STOP_CMD && sleep 60" } },
      { say: "never reached" },
    ],
    {
      fetchWrap: (origin, r) => async (url, init) => {
        reqs += 1;
        if (reqs === 2 && !stopSent) {
          stopSent = true;
          await sendCommand(r.server, RUN, { kind: "stop" });
          await new Promise((resolve) => {
            if (init?.signal?.aborted) return resolve();
            init?.signal?.addEventListener("abort", resolve, { once: true });
          });
          throw Object.assign(new Error("aborted"), { name: "AbortError" });
        }
        return origin(url, init);
      },
    },
  );
  assert.equal(run.row.state, "stopped");
  const lines = endedRows(run.rows);
  assert.equal(lines.length, 1, JSON.stringify(run.rows.map((r) => [r.kind, r.summary])));
  assert.equal(lines[0].summary, "Ended with the run: 1 background command that was still running.");
  assert.ok(!lines[0].summary.includes("SECRET_STOP_CMD"));
});

test("cli (codex): 1 background command left running at end shows one phase line with no command text", { timeout: 120_000 }, async (t) => {
  const gw = await startFauxGateway();
  t.after(() => gw.close());
  const seeded = [{ id: "p-cli-1", argv: ["sh", "-c", "echo SECRET_CLI_BG && sleep 60", "agentrun-background", "1"], running: true, exitCode: null, signal: null, startedAt: 1 }];
  const run = await opened(t, { harness: "codex", instructions: "Comment, then write.", tools: ["read", "write"] }, CODEX, { seeded });
  const env = { AGENT_MODEL_BASE_URL: `${gw.url}/v1`, AGENT_MODEL: "gpt-6.1-sol", AGENT_MODEL_API_KEY: "not-a-secret-gateway", AGENT_MODEL_PRICE: "1,2,0.5", AGENTRUN_HARNESS_TABLE: fauxTable(FAUX_HARNESS), NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT ?? "1" };
  const deps = { env, data: run.dir, journal: (claim) => run.store.journal(claim), store: run.store, sealKey: SEAL_KEY, routeOf: async () => assert.fail("a CLI run takes no pi route"), computerForClaim: claimComputer, computerDeps: run.computerDeps };
  run.runners.push(startRunner({
    store: run.store, name: "runner-a", leaseMs: 30_000, stopMarginMs: 5_000, onEvent: run.onEvent,
    createLoop: createDispatchLoop({ launchOf: (runId) => run.store.runs.launch(runId), resolve: (id, given) => (id === "codex" ? createAdapterLoop((claim, run_) => cliRunSpecFromLaunch(given, run_, deps, claim)) : undefined) }),
  }));
  const row = await run.settled();
  const rows = await run.timeline();
  assert.equal(row.state, "ended");
  const lines = endedRows(rows);
  assert.equal(lines.length, 1, JSON.stringify(rows.map((r) => [r.kind, r.summary])));
  assert.equal(lines[0].summary, "Ended with the run: 1 background command that was still running.");
  assert.ok(!lines[0].summary.includes("SECRET_CLI_BG"));
});

/** Stand-in CLI adapter for loop-level tests (claim lost while ending, project save in own process). */
function standInAdapter(answer = "done") {
  return {
    id: "stand-in",
    check: () => [],
    async open(_spec, io) {
      const state = (await io.writer.read()).some((record) => record.kind === "stand-in.sent") ? "idle" : "new";
      let turn;
      return {
        get state() { return state; },
        async send() {
          await io.writer.append([{ kind: "stand-in.sent", data: null }]);
          turn = (async () => {
            io.onEvent({ type: "text", delta: answer });
            io.onEvent({ type: "turn_end", status: "completed" });
            return { status: "completed" };
          })();
        },
        async recover() {},
        async settleOpenTurn() {},
        turnEnd: () => turn,
        async interrupt() {},
        async close() {},
      };
    },
  };
}

test("claim lost while ending writes no line from the lost claim and no second line on takeover", { timeout: 60_000 }, async (t) => {
  const opened_ = await stores({ runners: 2, t });
  await queue(opened_.server, RUN);
  let claims = 0;
  let lostReleased;
  const waitLost = new Promise((resolve) => (lostReleased = resolve));
  let holdSecond;
  const waitSecond = new Promise((resolve) => (holdSecond = resolve));
  const loop = (runnerIndex) => createAdapterLoop(() => {
    const mine = ++claims;
    let endedCount = 0;
    return {
      adapter: standInAdapter("ok"),
      session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
      input: "Go.",
      runCap: { capUsd: () => undefined, modelOf: () => undefined },
      record: "loop",
      hooks: { beforeIntent: async () => {}, beforeResult: async () => {} },
      async endCheckout() {
        if (runnerIndex === 0 && mine === 1) {
          endedCount = 1;
          // Expire runner-0's lease before writeEnd commits, then let runner-1 take over.
          opened_.clock.skewMs += STEADY_LEASE.leaseMs + 1_000;
          holdSecond();
          await waitLost;
        }
      },
      backgroundEnded: () => endedCount,
    };
  });
  const r0 = startRunner({ store: opened_.runners[0], name: "r0", ...STEADY_LEASE, pollMs: 20, commandPollMs: 30, createLoop: loop(0) });
  let r1;
  t.after(async () => {
    await r0.close().catch(() => {});
    if (r1) await r1.close().catch(() => {});
    await release(opened_);
  });
  await waitSecond;
  let r1Claimed;
  const waitR1Claimed = new Promise((resolve) => (r1Claimed = resolve));
  r1 = startRunner({ store: opened_.runners[1], name: "r1", ...STEADY_LEASE, pollMs: 20, commandPollMs: 30, onEvent: (e) => { if (e.type === "claimed") r1Claimed(); }, createLoop: loop(1) });
  await waitR1Claimed;
  // Let runner-0 resume and attempt its fenced commit: it must fail with claim lost and write no line.
  lostReleased();
  await until(async () => {
    const now = await opened_.server.runs.get(RUN);
    return now.state === "ended" && now.runner === null && now;
  }, "run ended by r1", 15_000);
  const rows = await runTimeline(opened_.server, RUN, ctx);
  assert.deepEqual(endedRows(rows), [], `lost claim must not write a line and takeover must not write a second: ${JSON.stringify(rows.map((r) => [r.kind, r.summary]))}`);
});

test("run saving a project in its own process (settleProject then end) records one ended-background line", { timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ended-bg-project-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const processes = [{ id: "p1", argv: ["sh", "-c", "echo SECRET_PROJ_CMD && sleep 60", "agentrun-background", "7"], running: true, exitCode: null, signal: null, startedAt: 1 }];
  const computer = fakeComputer(root);
  computer.overrides["process.list"] = () => ({ processes, truncated: false, next: 0 });
  computer.overrides["process.signal"] = ({ id, signal }) => {
    assert.equal(id, "p1");
    assert.equal(signal, "TERM");
    processes[0].running = false;
    processes[0].signal = "TERM";
    return {};
  };
  const tools = await runTools(localWorkspace(root), { kind: "sandbox", computer, check: { readBackOf } }, { mode: 1, context: ctx });

  const opened_ = await stores({ runners: 1, t });
  await queue(opened_.server, RUN);
  const r = startRunner({
    store: opened_.runners[0],
    name: "r0",
    ...STEADY_LEASE,
    pollMs: 20,
    commandPollMs: 30,
    createLoop: createAdapterLoop(() => ({
      adapter: standInAdapter("saved"),
      session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
      input: "Save project.",
      runCap: { capUsd: () => undefined, modelOf: () => undefined },
      record: "loop",
      hooks: { beforeIntent: async () => {}, beforeResult: async () => {} },
      projectCheckpoint: {
        async capture() {
          const logs = await tools.settleProject();
          assert.deepEqual(logs, ["background/7/output.log"]);
          return { status: "saved", projectId: "proj-1", revision: 1 };
        },
        uncertain: () => ({ status: "uncertain", projectId: "proj-1" }),
      },
      async endCheckout() {
        await tools.end();
      },
      backgroundEnded: () => tools.backgroundEnded(),
    })),
  });
  t.after(async () => {
    await r.close().catch(() => {});
    await release(opened_);
  });
  const row = await until(async () => {
    const now = await opened_.server.runs.get(RUN);
    return now.state === "ended" && now.runner === null && now;
  }, "run ended", 15_000);
  assert.equal(row.state, "ended");
  assert.equal(tools.backgroundEnded(), 1, "settleProject counted 1 and subsequent end() added 0");
  const rows = await runTimeline(opened_.server, RUN, ctx);
  const lines = endedRows(rows);
  assert.equal(lines.length, 1, JSON.stringify(rows.map((x) => [x.kind, x.summary])));
  assert.equal(lines[0].summary, "Ended with the run: 1 background command that was still running.");
  assert.ok(!lines[0].summary.includes("SECRET_PROJ_CMD"));
});
