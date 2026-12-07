// A run's process that dies while its runner closes (the machine stopping: a runtime that signals every process in the
// container, not only the runner) is handed back for the next claim to resume, as a run its close stopped is: its
// attempt cut "drain", the run left running with no runner. It never ends the run failed. A process that dies while its
// runner goes on still ends the run failed, as before.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { childLoops } = await import("../dist/runner/run-child-host.js");
const { CONFORMANCE_TIMING } = await import("../dist/runner/conformance/harness.js");

const RUN = "run-1";

const until = async (done, what, ms = 30_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

/** A run's process that writes its pid to the file its one argument names and then waits, reading its channel and never
 *  answering its loop's start: a turn in flight, until something kills it. */
const WAITS = `const fs = require("node:fs"); const net = require("node:net"); new net.Socket({ fd: 3, readable: true, writable: false }).resume(); new net.Socket({ fd: 4, readable: true, writable: true }).resume(); fs.writeFileSync(process.argv.at(-1), String(process.pid));`;

/** A runner on a store of its own with one run queued, its runs each in a process running WAITS. */
async function runnerWithRun(t, extra = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "drain-gone-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  const events = [];
  const pidFile = join(dir, "pid");
  let runner;
  t.after(async () => {
    if (existsSync(pidFile)) try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL"); } catch {}
    await runner?.close().catch(() => {});
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Waits" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work.", tools: [] } });
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Work." }, title: "t", place: { mode: "runner" }, harness: "pi" } });
  await server.flush?.();
  const deps = { env: { PATH: process.env.PATH, TMPDIR: dir }, data: dir, journal: (claim) => store.journal(claim), store, log: () => {} };
  const createLoop = childLoops({ deps, isolation: { kind: "process", why: "a test's runner" }, log: () => {}, subreaper: false, argv: [process.execPath, "-e", WAITS, pidFile] });
  runner = startRunner({ store, name: "runner-a", live: false, ...CONFORMANCE_TIMING, leaseMs: 60_000, stopMarginMs: 5_000, createLoop, onEvent: (event) => events.push(event), ...extra });
  const pid = await until(() => existsSync(pidFile) && Number(readFileSync(pidFile, "utf8")), "the run's process started");
  return { server, runner, pid, events };
}

const handedBack = (events) => events.filter((event) => event.type === "handed-back").map((event) => event.cause);

test("a run's process killed (SIGTERM) during its runner's drain is handed back, cut drain, and the drain ends with it: never failed", { timeout: 60_000 }, async (t) => {
  const { server, runner, pid, events } = await runnerWithRun(t, { drainMs: 20_000 });
  const from = Date.now();
  const closing = runner.close();
  // The machine stopping: the runtime signals the run's process beside its runner.
  process.kill(pid, "SIGTERM");
  await closing;
  assert.ok(Date.now() - from < 10_000, "the drain ended when the run's process died, not at its bound");
  const row = await server.runs.get(RUN);
  assert.deepEqual([row.state, row.runner], ["running", null], `handed back still running: ${JSON.stringify({ state: row.state, error: row.error ?? row.summary })}`);
  assert.deepEqual(handedBack(events), ["drain"]);
  const attempts = await server.runAttempts.forRun(RUN);
  assert.deepEqual(attempts.map((one) => [one.runner, one.attempt, one.cut]), [["runner-a", 1, "drain"]]);
});

test("a run's process killed just before its runner's close begins (the runner's own signal handled a moment later) is handed back too", { timeout: 60_000 }, async (t) => {
  const { server, runner, pid, events } = await runnerWithRun(t, { drainMs: 20_000 });
  process.kill(pid, "SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 300));
  await runner.close();
  const row = await server.runs.get(RUN);
  assert.deepEqual([row.state, row.runner], ["running", null], `handed back still running: ${JSON.stringify({ state: row.state, error: row.error ?? row.summary })}`);
  assert.deepEqual(handedBack(events), ["drain"]);
});

test("a run's process that dies while its runner goes on still ends the run failed, in the process's words", { timeout: 60_000 }, async (t) => {
  const { server, pid, events } = await runnerWithRun(t);
  process.kill(pid, "SIGTERM");
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return now.state !== "running" && now;
  }, "the run ended");
  assert.equal(row.state, "failed");
  assert.match(JSON.stringify(row), /the run's process ended with its run/);
  assert.deepEqual(handedBack(events), []);
});

test("a run's process gone whose loop throws only after the drain's bound has stopped it for the shutdown (its cleanup outlasting the drain) is handed back too", { timeout: 60_000 }, async (t) => {
  const { RunProcessGone } = await import("../dist/runner/loop-contract.js");
  const { queue, STEADY_LEASE, stores } = await import("./runner-support.mjs");
  const { server, runners: [store] } = await stores();
  await queue(server, RUN);
  const events = [];
  const stops = [];
  let started;
  const begun = new Promise((resolve) => (started = resolve));
  let die;
  const gone = new Promise((resolve) => (die = resolve));
  // The process host's order: the process dies, its cleanup runs, and only then does start() throw; the close's stop for
  // the shutdown lands while the cleanup runs.
  const createLoop = () => ({
    async start() {
      started();
      await gone;
      throw new RunProcessGone("the run's process ended with its run: it broke its channel: the channel's socket closed");
    },
    async command() {
      return { taken: true };
    },
    async stop(reason) {
      stops.push(reason.kind);
    },
  });
  const runner = startRunner({ store, createLoop, name: "runner-a", live: false, ...STEADY_LEASE, pollMs: 25, commandPollMs: 20, drainMs: 50, onEvent: (event) => events.push(event) });
  t.after(() => runner.close());
  await begun;
  const closing = runner.close();
  await until(() => stops.includes("shutdown"), "the drain's bound stopped the loop for the shutdown");
  die();
  await closing;
  const row = await server.runs.get(RUN);
  assert.deepEqual([row.state, row.runner], ["running", null], `handed back still running: ${JSON.stringify({ state: row.state, error: row.error ?? row.summary })}`);
  assert.deepEqual(handedBack(events), ["drain"]);
  const attempts = await server.runAttempts.forRun(RUN);
  assert.deepEqual(attempts.map((one) => one.cut), ["drain"]);
});
