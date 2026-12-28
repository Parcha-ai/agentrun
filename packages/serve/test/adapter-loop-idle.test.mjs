// A claim that started a turn waits for that turn's end. A session's state is the session as open found it (the
// adapter contract's SessionState), and a CLI adapter reads idle from the moment it sends its turn (the Claude Agent,
// Codex and OpenCode adapters do): the adapter loop must not take that for "no turn" and end the run before the model's
// first call. Here the session is a stand-in that reads idle once its turn is sent, and whose turn makes its call only
// once the loop waits for the turn's end (turnEnd()): a loop that never waits ends the run with the call never made.
import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { WebSocket } from "ws";
import { observed, queue, recorder, STEADY_LEASE, stores, until } from "./runner-support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { startRunFront } = await import("../dist/runner/codex-run-front.js");
// One runner that never loses its claim: a lease no stall of a loaded machine runs out (a claim lost to a stall would be
// retaken, and the run read back would be the takeover's).
const TIMING = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 };
const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };

/** A session that reads idle as soon as its turn is sent, as the CLI adapters do. Its turn calls `tool` once, when the
 *  loop first waits for the turn's end. */
function idleOnSend(tool) {
  return {
    id: "idle-on-send",
    check: () => [],
    async open(spec, io) {
      let state = "new";
      let release;
      const waited = new Promise((resolve) => (release = resolve));
      let turn;
      return {
        get state() { return state; },
        async send() {
          state = "idle";
          turn = (async () => {
            await waited;
            await spec.tools.find((each) => each.name === tool).call({}, { callId: "call-1", signal: io.signal });
            return { status: "completed" };
          })();
        },
        async recover() {},
        async settleOpenTurn() {},
        turnEnd: () => {
          release();
          return turn;
        },
        async interrupt() {},
        async close() {},
      };
    },
  };
}

test("a session that reads idle once its turn is sent: the run waits for the turn, and ends only after its call", async (t) => {
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  const ran = [];
  const lookup = { name: "lookup", description: "Look it up.", inputSchema: { type: "object" }, replay: "safe", call: async () => { ran.push("lookup"); return { text: "found" }; } };
  const createLoop = createAdapterLoop(() => ({
    adapter: idleOnSend("lookup"),
    session: { key: "root", label: "root", system: [], tools: [lookup], context: "fresh" },
    input: "Find it.",
    runCap: { capUsd: () => undefined, modelOf: () => undefined },
    hooks: quiet,
  }));
  const runner = startRunner({ store: observed(opened.runners[0], recorder()), createLoop, name: "runner-a", ...TIMING });
  t.after(() => runner.close());
  const row = await until(async () => {
    const now = await opened.server.runs.get("run-1");
    return !["queued", "running"].includes(now.state) && now.runner === null && now;
  }, "the run settled", 5_000);
  assert.equal(row.state, "ended");
  assert.deepEqual(ran, ["lookup"], "the turn's call ran before the run ended");
});

test("a client that attaches, or a person's !command that starts, shortly before the pause is held for: no pause, the command ends with its output, and the run pauses once idle again", { timeout: 60_000 }, async (t) => {
  const IDLE_MS = 2_000;
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let commandEnds;
  let commandSignal;
  const shell = {
    cwd: "/workspace", maxMs: 60_000, admit: async () => ({ release: () => {} }),
    run: (command, { signal }) => new Promise((resolve) => ((commandSignal = signal), (commandEnds = () => resolve({ exitCode: 0, output: "bang-out\n", timedOut: false })))),
  };
  const front = await startRunFront({
    session: { attach: (client) => ({ receive: (m) => client.send({ id: m.id, result: {} }), close: () => {} }) },
    door: { submit: async () => {}, interrupt: async () => {}, check: async (text) => text },
    listen: { bind: "127.0.0.1" }, redact: (text) => text, idleMs: IDLE_MS, shell,
  });
  t.after(() => front.close());
  const got = [];
  const join = async (headers) => {
    const ws = new WebSocket(`ws://127.0.0.1:${front.port}`, { headers: { authorization: `Bearer ${front.token}`, ...headers } });
    t.after(() => ws.terminate());
    ws.on("message", (data) => got.push(JSON.parse(String(data))));
    await once(ws, "open");
    return ws;
  };
  const tui = await join();

  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  let sent = false;
  const adapter = {
    id: "done-at-once",
    check: () => [],
    async open() {
      let state = "new";
      return {
        get state() { return state; },
        async send() { state = "idle"; sent = true; },
        async recover() {},
        async settleOpenTurn() {},
        turnEnd: async () => ({ status: "completed" }),
        async interrupt() {},
        // As the run's own session: closed with its front.
        close: () => front.close(),
      };
    },
  };
  const createLoop = createAdapterLoop(() => ({
    adapter,
    session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
    input: "Find it.",
    runCap: { capUsd: () => undefined, modelOf: () => undefined },
    hooks: quiet,
    attached: { held: () => front.held(), used: () => front.used(), idle: () => front.idle() },
  }));
  const runner = startRunner({ store: observed(opened.runners[0], recorder()), createLoop, name: "runner-a", ...TIMING });
  t.after(() => runner.close());
  const state = async () => (await opened.server.runs.get("run-1")).state;

  await until(() => sent, "the run's turn", 10_000);
  await wait(IDLE_MS * 0.5);
  // A person's own attach sends it; a client that dials again by itself does not.
  await join({ "agentrun-wake": "1" });
  await wait(IDLE_MS * 0.6);
  assert.equal(await state(), "running", "the bound counts from the client that attached");

  tui.send(JSON.stringify({ id: 1, method: "thread/shellCommand", params: { threadId: "th-1", command: "echo bang-out" } }));
  await until(() => commandEnds !== undefined, "the command runs", 10_000);
  await wait(IDLE_MS * 2);
  assert.deepEqual([await state(), commandSignal.aborted], ["running", false], "no pause under a person's command");
  const ended = Date.now();
  commandEnds();
  await until(() => got.some((m) => m.method === "item/completed"), "the command's item ends", 10_000);
  assert.equal(got.find((m) => m.method === "item/completed").params.item.aggregatedOutput, "bang-out\n");

  await until(async () => (await state()) === "parked", "the run pauses once idle again", 20_000);
  assert.ok(Date.now() - ended >= IDLE_MS, "the bound counts from the command's end");
});
