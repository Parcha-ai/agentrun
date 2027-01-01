// When background commands are still running at a run's end and are ended with the run, the timeline shows one plain
// host phase line ("Ended with the run: N background command(s) that was still running."), and nothing when none were
// running, without changing the run's state, answer, or ending behavior and without putting command text in the line
// or logs. Covers Pi (adapterRunSpecFromLaunch), a CLI harness (cliRunSpecFromLaunch), person's Stop, claim lost while
// ending, and isolated runs saving a moved project through the real child host (run-child-host.ts projectCheckpoint).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
import { agent, follow, serve } from "./support.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { cliRunSpecFromLaunch } = await import("../dist/runner/cli-run-spec.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { claimComputer } = await import("../dist/workspace/index.js");
const { runFolder } = await import("../dist/workspace/paths.js");
const { sourceSnapshotDigest } = await import("../dist/native/source-snapshot-types.js");
const { sourceWorkspace } = await import("../dist/source-sync/workspace.js");
const { commitSourceSnapshot } = await import("../dist/source-sync/snapshots.js");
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
    // The Linux daemon guards a foreground process as a subreaper. The normal
    // stand-in kills only the group, which cannot model a setsid child.
    const res = await origStart(computer.guard && params.orphans !== "keep"
      ? { ...params, argv: ["python3", "-c", guard, ...params.argv] } : params);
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
function sandboxes({ seeded = [], guarded } = {}) {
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
      const box = trackedRealProcesses(fakeComputer(spec.mount.path), spec.mount.path, seeded);
      box.guard = guarded;
      held.set(id, box);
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

async function opened(t, body, launch, { seeded = [], guarded } = {}) {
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
  const docker = sandboxes({ seeded, guarded });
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

async function piRun(t, script, { fetchWrap, commandSeconds, guarded } = {}) {
  const run = await opened(t, { tools: ["bash", "bash_background"] }, { ...PI, command_seconds: commandSeconds }, { guarded });
  const requests = [];
  const origin = scriptedOrigin(script, requests);
  const fetch = fetchWrap ? fetchWrap(origin, run) : origin;
  const route = { model: "claude-sonnet-5.5", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "not-a-secret" }, fetch };
  const deps = { env: {}, data: run.dir, journal: (claim) => run.store.journal(claim), store: run.store, sealKey: SEAL_KEY, routeOf: async () => route, computerForClaim: claimComputer, computerDeps: run.computerDeps };
  run.runners.push(startRunner({ store: run.store, name: "runner-a", ...TIMING, onEvent: run.onEvent, createLoop: createAdapterLoop((claim, run_) => adapterRunSpecFromLaunch({ ...PI, commandSeconds }, run_, deps, claim)) }));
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
  const env = { AGENT_MODEL_BASE_URL: `${gw.url}/v1`, AGENT_MODEL: "gpt-6.1-sol", AGENT_MODEL_API_KEY: "not-a-secret", AGENT_MODEL_PRICE: "1,2,0.5", AGENTRUN_HARNESS_TABLE: fauxTable(FAUX_HARNESS), NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT ?? "1" };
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

const CANDIDATE_KEYS = ["baselineDigest", "baselineRevision", "digest", "epoch", "revision", "runId", "sourceId", "status", "version"];
const UNCERTAIN_KEYS = ["epoch", "reason", "runId", "sourceId", "stage", "status", "version"];

async function runMovedProjectChild(t, { harness, runningCount, failSync = false }) {
  const logs = [];
  let server;
  const computerForClaim = async (launch) => {
    const folder = runFolder(server.data, launch.agentId, launch.runId);
    const processes = Array.from({ length: runningCount }, (_, i) => ({
      id: `bg-fake-${i + 1}`,
      pid: 100 + i,
      argv: ["sh", "-c", `echo SECRET_CHILD_CMD_${i} && sleep 60`, "agentrun-background", String(i + 1), `echo SECRET_CHILD_CMD_${i}`],
      argvClipped: false,
      pty: false,
      running: true,
      exitCode: null,
      signal: null,
      startedAt: 1,
      endedAt: null,
    }));
    const computer = fakeComputer(folder);
    realProcesses(computer, folder);
    const realList = computer.overrides["process.list"];
    const realSignal = computer.overrides["process.signal"];
    computer.overrides["process.list"] = (params) => {
      const base = realList ? realList(params) : { processes: [] };
      const merged = [...base.processes, ...processes];
      return { processes: merged, truncated: false, next: 0 };
    };
    computer.overrides["process.signal"] = (params) => {
      const target = processes.find((p) => p.id === params.id);
      if (target) {
        target.running = false;
        target.signal = params.signal;
        target.exitCode = 143;
        target.endedAt = 2;
        return {};
      }
      return realSignal ? realSignal(params) : {};
    };
    return {
      computer: { kind: "sandbox", computer, check: { readBackOf } },
      syncProject: failSync ? async () => { throw new Error("fixture failed sync after settle"); } : async () => {},
      release: async () => {},
    };
  };

  server = await serve(t, {
    ...(harness ? { harnessTable: fauxTable(FAUX_HARNESS) } : {}),
    childRuns: { log: (line) => logs.push(line) },
    computerForClaim,
  });

  const agentId = harness ? "moved-cli" : "moved-pi";
  const agentSpec = harness
    ? agent(agentId, { harness, tools: ["read", "write"] })
    : agent(agentId, { tools: ["read", "write"] });
  assert.equal((await server.api("POST", "/agents", agentSpec)).status, 201);

  const bytes = Buffer.from("source baseline");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const body = {
    version: 1,
    complete: true,
    source: { runtime: "codex", machine_id: "fixture", project: "/fixture/project", selector: { kind: "project" } },
    entries: [
      { path: "project", role: "project", type: "directory", mode: 0o755, bytes: 0 },
      { path: "project/state.txt", role: "project", type: "file", mode: 0o644, bytes: bytes.length, sha256 },
    ],
    blobs: { [sha256]: bytes.toString("base64") },
    instructions: { text: "", layers: [] },
    skills: [],
    configuration: { model: null, tools: [], permissions: {}, credentials: [] },
    project: { git: null },
    blockers: [],
  };
  const snapshot = { ...body, digest: sourceSnapshotDigest(body) };
  const entry = await server.store.agents.get(agentId);
  const revision = await server.store.agents.revision(entry.currentRevision);
  await server.store.agents.addRevision({
    agentId: entry.id,
    id: "moved-baseline",
    kind: revision.kind,
    ifCurrent: entry.currentRevision,
    body: { ...revision.body, sourceSync: { id: "a".repeat(64), snapshot: snapshot.digest, project: snapshot.digest, configuration: "b".repeat(64) } },
  });
  const cache = await sourceWorkspace(server.store, entry.id, { data: server.data, sealKey: undefined, env: {} });
  try { await commitSourceSnapshot(cache.workspace, snapshot); } finally { await cache.end(); }

  const started = await server.api("POST", `/agents/${entry.id}/runs`, { input: { content: "Finish with project." } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  await follow(server.api, runId, ["completed"], { deadlineMs: 60_000 });
  const rows = await runTimeline(server.store, runId, ctx);
  const receipts = await server.store.runs.projectCheckpoints({ agentId: entry.id, runId });
  return { rows, receipts, logs };
}

test("child host (pi): moved project with 1 background command running records one phase line (count 1) and keeps stored checkpoint unchanged", { timeout: 120_000 }, async (t) => {
  const { rows, receipts, logs } = await runMovedProjectChild(t, { runningCount: 1 });
  const lines = endedRows(rows);
  assert.equal(lines.length, 1, `expected one ended-background line: ${JSON.stringify(rows.map((r) => [r.kind, r.summary]))}`);
  assert.equal(lines[0].summary, "Ended with the run: 1 background command that was still running.");
  assert.ok(!JSON.stringify(rows).includes("SECRET_CHILD_CMD"), "no command text in timeline");
  assert.ok(!logs.join("\n").includes("SECRET_CHILD_CMD"), "no command text in logs");
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].checkpoint.status, "candidate");
  assert.deepEqual(Object.keys(receipts[0].checkpoint).sort(), CANDIDATE_KEYS, "stored checkpoint holds no new field");
});

test("child host (cli codex): moved project with 1 background command running records one phase line (count 1) and keeps stored checkpoint unchanged", { timeout: 120_000 }, async (t) => {
  const { rows, receipts, logs } = await runMovedProjectChild(t, { harness: "codex", runningCount: 1 });
  const lines = endedRows(rows);
  assert.equal(lines.length, 1, `expected one ended-background line: ${JSON.stringify(rows.map((r) => [r.kind, r.summary]))}`);
  assert.equal(lines[0].summary, "Ended with the run: 1 background command that was still running.");
  assert.ok(!JSON.stringify(rows).includes("SECRET_CHILD_CMD"), "no command text in timeline");
  assert.ok(!logs.join("\n").includes("SECRET_CHILD_CMD"), "no command text in logs");
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].checkpoint.status, "candidate");
  assert.deepEqual(Object.keys(receipts[0].checkpoint).sort(), CANDIDATE_KEYS, "stored checkpoint holds no new field");
});

test("child host (pi): moved project with 0 background commands running writes no ended-background phase line", { timeout: 120_000 }, async (t) => {
  const { rows, receipts } = await runMovedProjectChild(t, { runningCount: 0 });
  assert.deepEqual(endedRows(rows), [], `expected no ended-background line: ${JSON.stringify(rows.map((r) => [r.kind, r.summary]))}`);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].checkpoint.status, "candidate", JSON.stringify(receipts[0].checkpoint));
  assert.deepEqual(Object.keys(receipts[0].checkpoint).sort(), CANDIDATE_KEYS, "stored checkpoint holds no new field");
});

test("child host (pi): capture failing after background commands were ended still records the phase line and keeps stored checkpoint unchanged", { timeout: 120_000 }, async (t) => {
  const { rows, receipts, logs } = await runMovedProjectChild(t, { runningCount: 1, failSync: true });
  const lines = endedRows(rows);
  assert.equal(lines.length, 1, `expected one ended-background line even when capture fails: ${JSON.stringify(rows.map((r) => [r.kind, r.summary]))}`);
  assert.equal(lines[0].summary, "Ended with the run: 1 background command that was still running.");
  assert.ok(!JSON.stringify(rows).includes("SECRET_CHILD_CMD"), "no command text in timeline");
  assert.ok(!logs.join("\n").includes("SECRET_CHILD_CMD"), "no command text in logs");
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].checkpoint.status, "uncertain");
  assert.equal(receipts[0].checkpoint.stage, "sync");
  assert.deepEqual(Object.keys(receipts[0].checkpoint).sort(), UNCERTAIN_KEYS, "stored checkpoint holds no new field");
});

test("a completed turn leaves its background command running until its exit", async t => {
  const run = await piRun(t, [
    { call: "bash_background", args: { command: "sleep 2 && echo done" } },
    { say: "working" },
  ], { commandSeconds: 60 });
  assert.equal(run.row.state, "ended");
  assert.equal(answerOf(run.rows), "working");
  assert.deepEqual(endedRows(run.rows), []);
  assert.equal(run.docker.held.size, 1);
  assert.ok(run.view.command_running?.until);
  assert.equal(run.view.files_writing, true);
  const { lookCommands } = await import("../dist/workspace/command-watch.js");
  await until(async () => {
    await lookCommands(run.store.settings, RUN);
    return (await run.server.triggers.list("agent-1")).length;
  }, "the run's wake", 8000);
  const [wake] = await run.server.triggers.list("agent-1");
  assert.match(wake.target.wake.reason, /exited with code 0/);
  assert.equal(run.docker.held.size, 0);
  assert.equal((await run.served()).command_running, undefined);
});
const guard = `
import ctypes, os, signal, subprocess, sys
assert ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) == 0
rc = subprocess.call(sys.argv[1:])
while True:
    kids = open(f"/proc/self/task/{os.getpid()}/children").read().split()
    if not kids: break
    for kid in kids:
        try: os.kill(int(kid), signal.SIGKILL)
        except ProcessLookupError: pass
        os.waitpid(int(kid), 0)
sys.exit(rc)
`;

test("a setsid child of bash is gone while bash_background keeps the computer", { skip: process.platform === "linux" ? false : "the guard uses Linux's prctl and /proc" }, async t => {
  const { readFileSync } = await import("node:fs");
  const run = await piRun(t, [
    { call: "bash_background", args: { command: "sleep 30" } },
    { call: "bash", args: { command: "setsid sh -c 'echo $$ > detached.pid; exec sleep 30' </dev/null >/dev/null 2>&1 & until test -s detached.pid; do sleep 0.01; done" } },
    { say: "ready" },
  ], { commandSeconds: 60, guarded: true });
  assert.equal(run.row.state, "ended");
  const [box] = run.docker.held.values();
  const pid = Number(readFileSync(box.plant.at("/workspace/detached.pid"), "utf8"));
  assert.ok(Number.isInteger(pid) && pid > 1);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  const processes = (await box.overrides["process.list"]()).processes;
  assert.deepEqual(processes.filter(p => p.running).map(p => p.argv[3]), ["agentrun-background"]);
  const { stopCommands } = await import("../dist/workspace/command-watch.js");
  await stopCommands(run.store, RUN, "stop");
  assert.equal(run.docker.held.size, 0);
});

for (const [result, refuse, fail, idle, retry] of [
  ["takes back the first save warning when the second copy succeeds", false, false, true, true],
  ["copies only once when no program started", false, false, true],
  ["keeps a running command", false, false],
  ["saves a refused command's last write", true, false],
  ["reports a lost write after a refused keep", true, true],
]) test("copied folder at the real end " + result, { timeout: 60000 }, async t => {
  const { vendor } = await import("./workspace-unsaved-run.mjs");
  const { FakeArchilDisk } = await import("./fixtures/archil-fake.mjs");
  const { mode2Run, KEY } = await import("./fixtures/mode2-mounted-run.mjs");
  const { stopCommands } = await import("../dist/workspace/command-watch.js");
  const disk = new FakeArchilDisk();
  const launch = { ...PI, command_seconds: 60 };
  const { deps, scratch } = await mode2Run(t, { disk, synced: true, body: { tools: ["bash_background"] }, launch });
  const { END_LEFT } = await import("@parcha/agentrun-computer");
  const box = trackedRealProcesses(vendor(scratch, { exec: ({ argv }) => {
    // The last writer the daemon stops after the shell handles TERM.
    if (retry && argv[2] === END_LEFT) disk.putObject = putFile;
    if (!idle && argv[2] === END_LEFT) {
      box.plant.file("/workspace/last.txt", "last bytes");
      if (fail) disk.putObject = async () => { throw new Error("disk unavailable"); };
    }
  } }), scratch);
  const running = async () => (await box.overrides["process.list"]()).processes.filter(p => p.running);
  const putFile = disk.putObject;
  const copies = [];
  let refused, failed;
  deps.computerForClaim = async (launch, store, given) => {
    const got = await claimComputer(launch, store, {
      ...given, log: line => { if (line.includes("step=computer.sync") && line.includes("why=claim")) copies.push(performance.now()); },
      startNow: true, compute: undefined, providers: { daytona: () => box.provider },
      kinds: KINDS, check: { readBackOf }, spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 60000, network: "none" }),
    });
    if (refuse) {
      const put = store.settings.putIfAbsent.bind(store.settings);
      store.settings.putIfAbsent = (key, row, ...args) => {
        if (row?.commands) { refused = performance.now(); throw new Error("keep refused"); }
        return put(key, row, ...args);
      };
    }
    return got;
  };
  const command = "trap 'printf late > final.txt; exit 0' TERM; printf ready > ready.txt; sleep 30";
  const answer = scriptedOrigin([...(idle ? [] : [{ call: "bash_background", args: { command } }]), { say: "ready" }], []);
  const fetch = (...args) => {
    if (retry) {
      box.plant.file("/workspace/retry.txt", "whole");
      disk.putObject = async () => { failed = true; throw new Error("disk unavailable"); };
    }
    return answer(...args);
  };
  deps.routeOf = async () => ({ model: "claude-sonnet-5.5", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "not-a-secret" }, fetch });
  const { store } = deps;
  const released = Promise.withResolvers();
  const runner = startRunner({ store, name: "runner-a", ...TIMING, onEvent: event => event.type === "released" && released.resolve(),
    createLoop: createAdapterLoop((claim, run) => adapterRunSpecFromLaunch({ ...PI, commandSeconds: 60 }, run, deps, claim)) });
  t.after(() => runner.close());
  await released.promise;
  const row = await store.runs.get(RUN);
  const view = await viewOverStore(store, RUN, { origin: "https://run.test", serverSecrets: () => [] });
  assert.equal(row.state, "ended", row.summary);
  if (retry) {
    assert.ok(failed);
    assert.equal(copies.length, 2);
    assert.equal(new TextDecoder().decode(disk.files.get(KEY + "/retry.txt")), "whole");
    assert.equal(view.folder_sync_failed, undefined);
    assert.deepEqual(box.calls, [["create", "c1"], ["delete", "c1"]]);
    return;
  }
  if (idle) {
    assert.equal(view.command_running, undefined);
    assert.deepEqual(box.calls, [["create", "c1"], ["delete", "c1"]]);
    assert.equal(copies.length, 1);
    return;
  }
  assert.equal(new TextDecoder().decode(disk.files.get(KEY + "/ready.txt")), "ready");
  if (!refuse) {
    assert.ok(view.command_running?.until);
    assert.equal((await running()).length, 1);
    await stopCommands(store, RUN, "stop");
  } else {
    const { releaseBoundMs } = await import("../dist/runner/loop-contract.js");
    const { COMMANDS_END_MS } = await import("../dist/workspace/open-commands.js");
    const { FINAL_SYNC_MAX_MS } = await import("../dist/workspace/synced-folder.js");
    const limit = releaseBoundMs() + 2 * COMMANDS_END_MS + FINAL_SYNC_MAX_MS;
    const elapsed = copies.at(-1) - refused;
    t.diagnostic(`Refusal through last copy took ${Math.round(elapsed)} ms under ${limit} ms of computer and copy allowances`);
    assert.ok(elapsed >= 0 && elapsed <= limit);
    assert.equal(view.command_running, undefined);
    assert.equal((await running()).length, 0);
    assert.equal(new TextDecoder().decode(disk.files.get(KEY + "/final.txt")), "late");
    if (fail) assert.match(view.folder_sync_failed?.message, /may be missing/);
    else {
      assert.equal(new TextDecoder().decode(disk.files.get(KEY + "/last.txt")), "last bytes");
      assert.equal(view.folder_sync_failed, undefined);
    }
  }
  assert.deepEqual(box.calls, [["create", "c1"], ["delete", "c1"]]);
});
