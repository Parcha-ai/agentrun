// Grok Build's terminal on a grok run and Muse Code's on a muse run (GET /v2/runs/{run_id}/attach/grok, /attach/muse): the hub that serves a run's clients from the
// record the loop keeps (runner/adapters/record-attach.ts), on a real run of a scripted CLI; and the route, whose
// hand-over the store keeps under pi's name.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { WebSocket, WebSocketServer } from "ws";
import { queue, STEADY_LEASE, stores, until } from "./runner-support.mjs";
import { serve, withEnv } from "./support.mjs";
import { putAgentAttach, paneAttach, readAgentAttach } from "../dist/agent-attach.js";
import { attachSlot, RUN_ATTACH_CLIS, runAttachCliOf } from "../dist/attach-clis.js";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { recordCallRunsOf, recordMessagesOf, recordTurnOf } from "../dist/runner/adapters/record-attach.js";
import { openCliRecord } from "../dist/runner/loop/cli-record.js";
import { launchBody } from "../dist/run-launch.js";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { piAttachHub } = await import("../dist/runner/adapters/pi-attach.js");

const secret = () => randomBytes(32).toString("base64url");
const user = (content) => ({ role: "user", content });
const said = (words) => ({ role: "assistant", content: [{ type: "text", text: words }] });

/** A CLI's adapter that says a line, calls `look` through its gate, and says what it answered; its hub is `onOpen`'s. */
const scripted = (onOpen) => ({
  id: "scripted-cli",
  check: () => [],
  async open(spec, io) {
    await onOpen();
    let turn;
    return {
      state: "new",
      async send() {
        turn = (async () => {
          io.onEvent({ type: "text", delta: "Looking." });
          const call = { callId: "c1", tool: "look", args: { path: "a.txt" } };
          await io.gate(call);
          io.onEvent({ type: "tool_start", callId: "c1", name: "look", args: call.args });
          const { text: found } = await spec.tools[0].call(call.args, { callId: "c1", signal: io.signal });
          io.onEvent({ type: "tool_end", callId: "c1", name: "look", isError: false, result: found });
          io.onEvent({ type: "text", delta: `It said ${found}.` });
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
});

test("a run whose record the loop keeps is served as pi's frames: each commit live, and to one that joins mid-turn its history, the turn open", { timeout: 60_000 }, async (t) => {
  const { server, runners: [store] } = await stores({ runners: 1 });
  await queue(server, "run-1");
  const client = () => ({ frames: [], send(frame) { this.frames.push(JSON.parse(JSON.stringify(frame))); } });
  const [first, late] = [client(), client()];
  const door = { submit: async () => {}, interrupt: async () => {} };
  let hub;
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let running;
  const started = new Promise((resolve) => (running = resolve));
  const look = { name: "look", description: "Look.", inputSchema: { type: "object" }, replay: "never", call: async () => (running(), await held, { text: "found" }) };
  const createLoop = createAdapterLoop((_claim, run) => ({
    adapter: scripted(async () => {
      hub = await piAttachHub(await run.harness.root(BACKGROUND_CONTEXT), BACKGROUND_CONTEXT, undefined, { model: "grok-4.7" });
      hub.attach(first, door);
    }),
    session: { key: "root", label: "root", system: [], tools: [look], context: "fresh" },
    input: "Find it.",
    runCap: { capUsd: () => undefined, modelOf: () => undefined },
    record: "loop",
    hooks: { beforeIntent: async () => {}, beforeResult: async () => {} },
    gate: () => "allow",
  }));
  const runner = startRunner({ store, createLoop, name: "runner-a", ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 });
  t.after(async () => (release(), await runner.close()));
  await started;
  await until(async () => first.frames.some(({ message }) => message?.type === "tool_execution_start"), "the call's start");
  hub.attach(late, door);
  await until(async () => late.frames.length, "the late client's history");
  release();
  await until(async () => late.frames.at(-1).message?.type === "agent_settled", "the turn's end");
  await hub.close();

  const call = { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "look", arguments: { path: "a.txt" } }] };
  const rest = [
    { type: "tool_execution_end", toolCallId: "c1", toolName: "look", result: { content: [{ type: "text", text: "found" }] }, isError: false },
    { type: "message_end", message: said("It said found.") },
    { type: "agent_settled" },
  ];
  assert.deepEqual(first.frames[0], { history: [], open: false, model: "grok-4.7" });
  assert.deepEqual(first.frames.slice(1).map(({ message }) => message), [
    { type: "message_end", message: user("Find it.") }, { type: "agent_start" }, { type: "message_end", message: said("Looking.") }, { type: "message_end", message: call }, { type: "tool_execution_start", toolCallId: "c1", toolName: "look", args: { path: "a.txt" } }, ...rest,
  ]);
  assert.deepEqual(late.frames[0], { history: [user("Find it."), said("Looking."), call], open: true, model: "grok-4.7" });
  assert.deepEqual(late.frames.slice(1).map(({ message }) => message), [{ type: "tool_execution_start", toolCallId: "c1", toolName: "look", args: { path: "a.txt" } }, ...rest], "and told its call runs");
});

test("the loop's record shows only the origin kind live and on a later join, absent for a person and an API key", async (t) => {
  const journal = new MemoryStorage();
  const harness = await Harness.open(journal, { models: createModels(), registry: createRegistry() }, BACKGROUND_CONTEXT);
  const record = await openCliRecord(harness, journal, BACKGROUND_CONTEXT, Date.now);
  const hub = await piAttachHub(await harness.root(BACKGROUND_CONTEXT), BACKGROUND_CONTEXT, undefined, {});
  t.after(async () => {
    await hub.close();
    await harness.close(BACKGROUND_CONTEXT);
  });
  const join = async () => {
    const frames = [];
    hub.attach({ send: (frame) => frames.push(frame) }, { submit: async () => {}, interrupt: async () => {} });
    await until(() => frames.length, "the client's history");
    return frames;
  };
  const first = await join();
  await record.person("Check it.");
  await record.steered("Check it.", "mail", { kind: "trigger", source: "email", trigger_id: "private-id", owner: false });
  await record.steered("Continue.", "resume", { kind: "server", reason: "continue" });
  // A message sent with an API key reaches the record with a request id and no origin.
  await record.steered("Continue.", "api");
  const live = () => first.flatMap(({ message }) => message?.type === "message_end" ? [message.message] : []);
  await until(() => live().length === 4, "all four inputs");
  const later = await join();
  const expected = [user("Check it."), { ...user("Check it."), origin: "trigger" }, { ...user("Continue."), origin: "server" }, user("Continue.")];
  assert.deepEqual(live(), expected);
  assert.deepEqual(later[0].history, expected);
});

test("the record's other entries: a trigger's message without its sender, a failed call and a failed turn in words, a stop; the host's own entries never", () => {
  assert.deepEqual(recordMessagesOf({ kind: KINDS.input, data: { origin: { kind: "trigger", name: "secret-name" } }, model: [{ ...user("Check it."), timestamp: 1 }] }), [user("Check it.")]);
  assert.deepEqual(recordMessagesOf({ kind: KINDS.callEnd, data: { callId: "c1", status: "refused" } }), [{ role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "The call ended refused." }], isError: true }]);
  assert.deepEqual(recordMessagesOf({ kind: KINDS.turnEnd, data: { status: "failed", error: "no credit" } }), [{ role: "assistant", content: [], stopReason: "error", errorMessage: "no credit" }]);
  assert.deepEqual(recordMessagesOf({ kind: KINDS.endOfRunTurn, data: { role: "person", text: "sum up" } }), []);
  assert.deepEqual([[KINDS.callStart, {}], [KINDS.callStart, { parked: true }], [KINDS.callSent, {}], [KINDS.callEnd, {}]].map(([kind, data]) => recordCallRunsOf({ kind, data: { callId: "c1", ...data } })), ["c1", undefined, "c1", undefined], "a call waiting on an approval does not run yet");
  assert.deepEqual([KINDS.turnStart, KINDS.turnEnd, KINDS.message].map((kind) => recordTurnOf({ kind, data: { status: "interrupted" } })), ["open", { aborted: true }, undefined]);
});

test("a grok run attaches at /attach/grok alone and a muse run at /attach/muse, each hand-over kept under pi's name and never read at pi's route; off unless the server's list names it", { timeout: 60_000 }, async (t) => {
  for (const cli of ["grok", "muse"]) assert.deepEqual([RUN_ATTACH_CLIS.includes(cli), runAttachCliOf(cli, {}, { mode: "runner" }), attachSlot(cli)], [true, cli, "pi"]);
  assert.deepEqual([attachSlot("pi"), attachSlot("claude")], ["pi", "claude"]);
  const key = randomBytes(32);
  withEnv(t, { AGENTRUN_SEAL_KEY: key.toString("base64"), AGENTRUN_SERVE_HARNESSES: "grok,muse,pi" });
  const token = secret();
  const { store, url } = await serve(t, { runner: false, apiOnly: true, tokens: [{ id: "admin", token }] });
  const session = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(session, "listening");
  t.after(() => session.close());
  session.on("connection", (peer) => peer.on("message", (bytes) => peer.send(bytes)));
  for (const [id, harness] of [["g", "grok"], ["m", "muse"], ["p", "pi"]]) {
    await store.agents.create({ id, name: id }, { id: `${id}-rev`, kind: "agentic", body: { instructions: "Answer.", harness } });
    await store.runs.create({ id: `run-${id}`, agentId: id, revisionId: `${id}-rev` }, { body: launchBody({ input: { content: "" }, title: "t", place: { mode: "sandbox", box: "docker" } }) });
    const claim = await store.claim(`run-${id}`, "runner", { leaseMs: 60_000 });
    assert.equal(await putAgentAttach(store, key, claim, { cli: harness, port: session.address().port, token: secret() }), true);
  }
  assert.equal((await readAgentAttach(store, key, "run-g", "grok")).port, session.address().port);
  assert.deepEqual([await paneAttach(store, key, "run-g", "pi"), await paneAttach(store, key, "run-p", "grok"), await paneAttach(store, key, "run-m", "grok"), await paneAttach(store, key, "run-g", "muse")], Array(4).fill(undefined), "the other's session is never handed over");
  const dial = (run, cli) => new Promise((resolve, reject) => {
    const ws = new WebSocket(`${url.replace(/^http/, "ws")}/v2/runs/${run}/attach/${cli}`, { headers: { authorization: `Bearer ${token}` }, handshakeTimeout: 10_000 });
    t.after(() => ws.terminate());
    ws.once("error", reject);
    ws.once("open", () => (ws.send("hello"), ws.once("message", (reply) => (ws.close(), resolve(String(reply))))));
    ws.once("unexpected-response", (_req, res) => text(res).then(() => resolve(res.statusCode), reject));
  });
  assert.deepEqual([await dial("run-g", "grok"), await dial("run-m", "muse")], ["hello", "hello"]);
  const missing = await dial("no-such-run", "grok");
  assert.deepEqual([await dial("run-g", "pi"), await dial("run-p", "grok"), await dial("run-m", "grok"), await dial("run-g", "muse"), missing >= 403], [missing, missing, missing, missing, true]);
  // Off again: a server that serves others offers each only when its list names it.
  delete process.env.AGENTRUN_SERVE_HARNESSES;
  assert.deepEqual([await dial("run-g", "grok"), await dial("run-m", "muse")], [409, 409]);
});
