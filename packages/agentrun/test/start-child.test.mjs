import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { moveStartChild, startChildState } from "../lib/start-child-state.mjs";

const run = promisify(execFile);
const bin = fileURLToPath(new URL("../bin/agentrun.mjs", import.meta.url));
const adapter = fileURLToPath(new URL("./fixtures/start-child-adapter.mjs", import.meta.url));
const launcher = join(dirname(createRequire(import.meta.url).resolve("@parcha/agentrun-serve/package.json")), "launcher", "agentrun-serve");
const ready = "AgentRun is running at http://127.0.0.1:7399/\n";
const instructions = "Press Ctrl-C to stop it. Its data is in <data>.\nThe API token is in <data>/.token.\n";
const runningTimers = [["timeout", 60_000], ["clear", 60_000]];
const lateSignIn = "at=2026-11-01T00:00:00.000Z event=chatgpt chatgpt=sign_in_failed reason=authorize_other\n";

async function capture(t, scenario) {
  const dir = mkdtempSync(join(tmpdir(), "start-child-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const data = join(dir, "data");
  const trace = join(dir, "events.json");
  const env = { HOME: dir, CI: "1", START_CHILD_SCENARIO: scenario, START_CHILD_TRACE: trace,
    ...(scenario === "npm-parent" ? { npm_command: "exec" } : {}) };
  const result = await run(process.execPath, ["--import", adapter, bin, "--data", data, "--no-open"], { env, timeout: 5_000 }).then(
    ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
    (error) => { assert.equal(typeof error.code, "number", error.stderr); return { code: error.code, stdout: error.stdout, stderr: error.stderr }; },
  );
  const normalize = (text) => text.replaceAll(data, "<data>").replaceAll(launcher, "<launcher>");
  const out = {
    code: result.code, stdout: normalize(result.stdout), stderr: normalize(result.stderr),
    log: normalize(readFileSync(join(data, "start.log"), "utf8")), mode: statSync(join(data, "start.log")).mode & 0o777,
    events: JSON.parse(readFileSync(trace, "utf8")),
  };
  if (process.env.START_CHILD_CAPTURE) appendFileSync(process.env.START_CHILD_CAPTURE, JSON.stringify({ scenario, ...out }) + "\n");
  assert.equal(out.mode, 0o600);
  return out;
}

test("exit before close keeps the last stderr in the startup failure and log", async (t) => {
  const got = await capture(t, "tail");
  assert.equal(got.code, 3);
  assert.equal(got.stdout, "");
  const failure = "AgentRun did not start: the server exited with code 3 before it printed the address to open.\n"
    + "  step: wait for the server to print the address to open (at most 60 s)\n  exit: code 3\n"
    + "  stderr, last line:\n    Last stderr after exit\n  stdout, last line:\n    Opening the store\n  log: <data>/start.log\n";
  assert.equal(got.stderr, "Last stderr after exit\n" + failure);
  assert.equal(got.log, "Opening the store\nLast stderr after exit\n" + failure);
  assert.deepEqual(got.events, [...runningTimers, ["timeout", 2000], ["clear", 2000], ["timeout", 2000], ["clear", 2000]]);
});

test("a buffered Open after exit still announces readiness before held notices", async (t) => {
  const got = await capture(t, "buffered-open");
  assert.equal(got.code, 3);
  assert.equal(got.stdout, ready);
  assert.equal(got.stderr, instructions + "Boxes: held notice\n"
    + "AgentRun's ChatGPT sign-in did not finish (authorize_other): Settings → API Keys says why; start it again there.\n");
  assert.equal(got.log, "Boxes: held notice\nOpen http://127.0.0.1:7399/\n" + lateSignIn);
  assert.deepEqual(got.events, runningTimers);
});

test("Starting disarms the startup bound until Open", async (t) => {
  const got = await capture(t, "warming");
  assert.equal(got.code, 0);
  assert.equal(got.stdout, ready);
  assert.equal(got.stderr, "AgentRun is starting at http://127.0.0.1:7399/: it listens there now, and opens once its store is ready.\n" + instructions);
  assert.deepEqual(got.events, runningTimers);
});

const signalCases = [
  { name: "a forwarded hangup ends the ready child cleanly", scenario: "forwarded", code: 0, events: [...runningTimers, ["kill", "SIGTERM"]] },
  { name: "a spontaneous ready child exit keeps its signal outcome", scenario: "spontaneous", code: 1, events: runningTimers },
  { name: "npm departure stops the watch before forwarding TERM", scenario: "npm-parent", code: 0,
    events: [["interval", 1000], ...runningTimers, ["fire", 1000], ["clear", 1000], ["kill", "SIGTERM"]] },
];
for (const { name, scenario, code, events } of signalCases) {
  test(name, async (t) => {
    const got = await capture(t, scenario);
    assert.equal(got.code, code);
    assert.equal(got.stdout, ready);
    assert.equal(got.stderr, instructions);
    assert.deepEqual(got.events, events);
  });
}

test("a spawn error reports never ran even when the pipes close without exit", async (t) => {
  const got = await capture(t, "spawn-error");
  assert.equal(got.code, 1);
  assert.equal(got.stdout, "");
  assert.equal(got.stderr, "AgentRun did not start: the server could not be started (Fixture spawn EACCES).\n"
    + "  step: start the server (<launcher>)\n  exit: it never ran\n  stderr: nothing\n  stdout: nothing\n  log: <data>/start.log\n");
  assert.equal(got.log, got.stderr);
  assert.deepEqual(got.events, [...runningTimers, ["timeout", 2000], ["clear", 2000]]);
});

test("stdout EOF waits for exit or error before stopping a still-running child", async (t) => {
  const got = await capture(t, "stdout-ended");
  assert.equal(got.code, 1);
  assert.equal(got.stdout, "");
  assert.match(got.stderr, /its output closed while it ran; stopped with SIGTERM; then signal SIGTERM/);
  assert.deepEqual(got.events, [...runningTimers, ["timeout", 2000], ["fire", 2000], ["kill", "SIGTERM"],
    ["timeout", 10_000], ["clear", 10_000], ["timeout", 2000], ["clear", 2000]]);
});

test("an error after spawn wakes the startup wait without recording spawn failure", async (t) => {
  const got = await capture(t, "running-error");
  assert.equal(got.code, 1);
  assert.match(got.stderr, /its output closed while it ran; stopped with SIGTERM; then signal SIGTERM/);
  assert.deepEqual(got.events, [...runningTimers, ["timeout", 2000], ["clear", 2000], ["kill", "SIGTERM"],
    ["timeout", 10_000], ["clear", 10_000], ["timeout", 2000], ["clear", 2000]]);
});

test("timeout escalates through the TERM grace, final exit wait, and drain bound in order", async (t) => {
  const got = await capture(t, "timeout");
  assert.equal(got.code, 1);
  assert.equal(got.stdout, "");
  assert.match(got.stderr, /still running after 60 s; stopped with SIGTERM, then SIGKILL 10 s later; then not ended yet/);
  assert.deepEqual(got.events, [["timeout", 60_000], ["fire", 60_000], ["kill", "SIGTERM"],
    ["timeout", 10_000], ["fire", 10_000], ["kill", "SIGKILL"], ["timeout", 5000], ["fire", 5000], ["timeout", 2000], ["fire", 2000]]);
});

test("child events keep process, announcement, and pipe state independent", () => {
  const pending = startChildState();
  const exit = { kind: "exited", code: 3, signal: null };
  const spawnError = { kind: "spawn_failed", error: new Error("EACCES") };
  const listening = { kind: "listening", address: "http://127.0.0.1:7399/" };
  const isReady = { kind: "ready" };
  const announced = { kind: "announced" };
  const exited = { ...pending, result: exit };
  const failed = { ...pending, result: spawnError };
  const warming = { ...pending, announcement: listening };
  const readyChild = { ...pending, announcement: isReady };
  const closed = { kind: "closed" };
  const cases = [
    ["spawn failure", pending, spawnError, { result: spawnError }],
    ["first exit", pending, exit, { result: exit }],
    ["late exit after spawn failure", failed, exit, {}],
    ["late spawn error after exit", exited, spawnError, {}],
    ["second exit cannot replace code or signal", exited, { kind: "exited", code: null, signal: "SIGTERM" }, {}],
    ["close after spawn failure", failed, closed, { pipes: "closed" }],
    ["close after exit", exited, closed, { pipes: "closed" }],
    ["pipe close is idempotent", { ...exited, pipes: "closed" }, closed, {}],
    ["warming", pending, listening, { announcement: listening }],
    ["late warming cannot replace readiness", readyChild, listening, {}],
    ["Open after warming", warming, isReady, { announcement: isReady }],
    ["buffered Open after exit", exited, isReady, { announcement: isReady }],
    ["a held notice needs readiness", pending, announced, {}],
    ["announce after readiness", readyChild, announced, { announcement: announced }],
    ["record a forward in signal order", { ...exited, sent: ["SIGTERM"] }, { kind: "forward", signal: "SIGKILL" }, { sent: ["SIGTERM", "SIGKILL"] }],
  ];
  for (const [name, state, event, patch] of cases) {
    const expected = { ...state, ...patch };
    assert.deepEqual(moveStartChild(state, event), expected, name);
  }
});
