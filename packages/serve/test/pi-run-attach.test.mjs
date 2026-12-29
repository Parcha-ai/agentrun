// pi's terminal UI on a regular pi run whose computer is a sandbox (docs/pi-attach.md): one run, one session, as Codex's
// TUI on a Codex run and Claude Code's on a claude-agent run. The rule that only such a pi run takes a terminal (attach-
// clis.ts runAttachCliOf), read at each place that decides it; pi's screen (runner/pi-run-screen.ts) alone and on the
// run's front over pi's real hub; and the whole path on a server, its runner's pi adapter made with its attach point, the
// model the faux one.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { MODEL, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { queue, STEADY_LEASE, stores } from "./runner-support.mjs";
import { streamingSandbox } from "./fixtures/streaming-sandbox.mjs";
import { raw } from "./store-target.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";
import { RUN_ATTACH_CLIS, runAttachCliOf, runAttachHarnessOf } from "../dist/attach-clis.js";
import { putAgentAttach, readAgentAttach } from "../dist/agent-attach.js";
import { launchBody } from "../dist/run-launch.js";
import { sealRunLaunch } from "../dist/store/index.js";
import { callerProof } from "../dist/run-caller.js";
import { IDLE_END_WORDS } from "../dist/idle-pause.js";
import { MAX_MESSAGE } from "../dist/routes/run-commands.js";
import { runFolder } from "../dist/workspace/index.js";
import { SECRETS_FD_ENV } from "../dist/secrets.js";
import { heldRedactor } from "../dist/runner/redact.js";
import { heldFor } from "../dist/runner/run-child-host.js";
import { ATTACH_ASKED_MAX, ATTACH_FD_ENV, startRunFront, WITHHELD_ANSWER } from "../dist/runner/codex-run-front.js";
import { CLAUDE_FRAME_MAX, HISTORY_WITHHELD } from "../dist/runner/claude-run-screen.js";
import { PI_TURN_MAX, piFrameIn, piFrameOut, TOO_LONG } from "../dist/runner/pi-run-screen.js";
import { NEW_RUN, NOT_OFFERED, TEXT_ONLY } from "../dist/runner/adapters/pi-attach.js";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { piAdapter } = await import("../dist/runner/adapters/pi.js");

const until = async (check, what, ms = 30_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (await check()) return;
  assert.fail(`timed out: ${what}`);
};
const secret = () => randomBytes(32).toString("base64url");
const redact = (text) => text.replaceAll("hold-me", "[redacted]");
const SANDBOX = { mode: "sandbox", box: "docker" };
const RUNNER = { mode: "runner" };

// The rule: one function, its inputs what the run's claim reads of its computer.

test("a pi run takes a terminal only on a sandbox: its revision's computer, else its revision's place, else its launch's place; a Codex or claude-agent run as before", () => {
  assert.ok(RUN_ATTACH_CLIS.includes("pi"));
  assert.equal(runAttachHarnessOf("pi"), "pi");
  assert.equal(runAttachCliOf("pi", { computer: { kind: "sandbox", provider: "docker" } }, RUNNER), "pi", "its revision's computer");
  assert.equal(runAttachCliOf("pi", { place: SANDBOX }, RUNNER), "pi", "its revision's place");
  assert.equal(runAttachCliOf("pi", {}, SANDBOX), "pi", "its launch's place");
  // The revision decides before the launch: a computer that is no sandbox, or a place on the runner, takes none.
  for (const kind of ["none", "desktop", "phone", "browser", "embedded"]) assert.equal(runAttachCliOf("pi", { computer: { kind, provider: "x" } }, SANDBOX), undefined, kind);
  assert.equal(runAttachCliOf("pi", { place: RUNNER }, SANDBOX), undefined);
  for (const place of [RUNNER, undefined, null, "sandbox"]) assert.equal(runAttachCliOf("pi", {}, place), undefined, JSON.stringify(place));
  assert.equal(runAttachCliOf("pi", undefined, undefined), undefined);
  for (const body of [{}, { computer: { kind: "none" } }, { place: SANDBOX }]) {
    assert.equal(runAttachCliOf("codex", body, RUNNER), "codex");
    assert.equal(runAttachCliOf("claude-agent", body, RUNNER), "claude");
  }
  for (const harness of [undefined, "opencode", "agy", ""]) assert.equal(runAttachCliOf(harness, { place: SANDBOX }, SANDBOX), undefined, String(harness));
});

// pi's screen, alone.

const user = (content) => ({ role: "user", content, timestamp: 1 });
const said = (text, more = {}) => ({ role: "assistant", content: [{ type: "text", text }], api: "anthropic-messages", provider: "anthropic", model: "m", usage: { input: 1, output: 1 }, stopReason: "stop", timestamp: 2, ...more });
const result = (text) => ({ role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text }], isError: false, timestamp: 3 });
const out = (frame, redactor = redact) => {
  const sent = piFrameOut(frame, redactor, WITHHELD_ANSWER);
  return sent === undefined ? undefined : JSON.parse(sent);
};
const live = (event, redactor = redact) => out({ message: event }, redactor)?.message;

test("out: a history's user, assistant and tool result messages, each redacted whole apart from the others, and its model; one a held value runs across is withheld whole", () => {
  const history = [user("the key is hold-me"), said("fine"), result("ran"), { role: "system", content: "the run's own" }, { role: "bashExecution", command: "ls" }, "a line", null];
  assert.deepEqual(out({ history, open: false, model: "m-hold-me", truncated: true, cwd: "/data/runs/x" }), { history: [user("the key is [redacted]"), said("fine"), result("ran")], open: false, model: "m-[redacted]", truncated: true });
  assert.deepEqual(out({ history: [], open: true, error: "agentrun: the run's hold-me could not be read" }), { history: [], open: true, error: "agentrun: the run's [redacted] could not be read" });
  // A redactor that finds a value only once two messages are side by side: the history goes as no history.
  const across = (text) => (text.includes("left-half") && text.includes("right-half") ? text.replace(/left-half[\s\S]*right-half/, "[redacted]") : text);
  assert.deepEqual(out({ history: [user("left-half"), said("right-half")], open: true, model: "m" }, across), { history: [], open: true, error: HISTORY_WITHHELD });
  assert.equal(out({ other: 1 }), undefined);
});

test("out, live: pi's six events alone, each built again from the fields its type has; a message of any other role, and any other event, never sent", () => {
  assert.deepEqual(live({ type: "agent_start", cwd: "/data" }), { type: "agent_start" });
  assert.deepEqual(live({ type: "message_end", message: said("said hold-me"), cwd: "/data" }), { type: "message_end", message: said("said [redacted]") });
  for (const message of [{ role: "bashExecution", command: "ls" }, { role: "custom", customType: "x" }, "text", undefined]) assert.equal(live({ type: "message_end", message }), undefined, JSON.stringify(message));
  const call = { toolCallId: "c1", toolName: "bash" };
  assert.deepEqual(live({ type: "tool_execution_start", ...call, args: { command: "cat hold-me" }, partialResult: 1 }), { type: "tool_execution_start", ...call, args: { command: "cat [redacted]" } });
  assert.deepEqual(live({ type: "tool_execution_start", ...call, args: "ls" }), { type: "tool_execution_start", ...call, args: {} });
  assert.equal(live({ type: "tool_execution_start", toolCallId: 1, toolName: "bash" }), undefined);
  assert.deepEqual(live({ type: "tool_execution_end", ...call, result: { content: [{ type: "text", text: "hold-me" }], details: { exit: 0 }, cwd: "/data" }, isError: "yes" }), { type: "tool_execution_end", ...call, result: { content: [{ type: "text", text: "[redacted]" }], details: { exit: 0 } }, isError: false });
  assert.equal(live({ type: "tool_execution_end", ...call, result: { content: "ran" } }), undefined);
  assert.deepEqual(live({ type: "queue_update", steering: ["a hold-me", 7], followUp: "b", cwd: "/data" }), { type: "queue_update", steering: ["a [redacted]"], followUp: [] });
  assert.deepEqual(live({ type: "agent_settled", aborted: true, reason: "x" }), { type: "agent_settled", aborted: true });
  assert.deepEqual(live({ type: "agent_settled", aborted: "yes" }), { type: "agent_settled" });
  for (const type of ["message_start", "message_update", "turn_start", "turn_end", "agent_end", "tool_execution_update", "extension_ui_request", "compaction_start", "auto_retry_start", "response", undefined]) {
    assert.equal(live({ type, message: said("x") }), undefined, String(type));
  }
});

test("out: a message the redactor leaves no longer JSON, or too large, goes in its shape keeping only what places it; a shape that would carry a held value is dropped; an ack's words redacted", () => {
  const broken = (text) => text.replaceAll("hold-me", '"');
  const answer = { ...said("a hold-me b", { stopReason: "toolUse" }), content: [{ type: "text", text: "a hold-me b" }, { type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } }] };
  assert.deepEqual(live({ type: "message_end", message: answer }, broken), {
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "[redacted]" }, { type: "toolCall", id: "c1", name: "[redacted]", arguments: { command: "[redacted]" } }], api: "[redacted]", provider: "[redacted]", model: "[redacted]", usage: { input: 1, output: 1 }, stopReason: "toolUse", timestamp: 2 },
  });
  assert.deepEqual(live({ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", result: { content: [{ type: "text", text: "hold-me" }] }, isError: true }, broken), { type: "tool_execution_end", toolCallId: "c1", toolName: "bash", result: { content: [{ type: "text", text: "[redacted]" }] }, isError: true });
  assert.equal(live({ type: "message_end", message: said("x".repeat(CLAUDE_FRAME_MAX)) }).message.content[0].text, "[too large to show]");
  // What a shape keeps that would carry a held value (a call's id, a key): the message is dropped whole.
  assert.equal(live({ type: "tool_execution_start", toolCallId: "hold-me", toolName: "bash", args: {} }, broken), undefined);
  assert.equal(live({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { "hold-me": 1 } }, broken), undefined);
  assert.deepEqual(out({ ack: "a1", error: { message: "agentrun: no hold-me", data: { error: { code: "conflict" } } } }), { ack: "a1", error: { message: "agentrun: no [redacted]", data: { error: { code: "conflict" } } } });
  assert.deepEqual(out({ ack: "a2", error: { message: "a hold-me" } }, broken), { ack: "a2", error: { message: WITHHELD_ANSWER } });
  assert.equal(out({ ack: "a b" }), undefined);
});

test("out: the run's background commands, rebuilt from their id and description, each as a string and redacted", () => {
  const redact = (text) => text.replaceAll("hunter2", "[cut]");
  const sent = piFrameOut({ message: { type: "background", tasks: [{ task_id: 1, description: "watch --token hunter2", command: "hunter2", cwd: "/x" }, "no task"], more: "hunter2" } }, redact, WITHHELD_ANSWER);
  assert.deepEqual(JSON.parse(sent), { message: { type: "background", tasks: [{ task_id: "1", description: "watch --token [cut]" }] } });
  assert.deepEqual(JSON.parse(piFrameOut({ message: { type: "background" } }, redact, WITHHELD_ANSWER)), { message: { type: "background", tasks: [] } });
});

test("in: a turn with an ack, its text alone and within the door's bound; abort; any other command by its name alone, for the hub to answer; anything else refused in words or dropped", () => {
  const frame = (event, ack) => JSON.stringify({ event, ...(ack ? { ack } : {}) });
  for (const type of ["prompt", "steer", "follow_up"]) {
    assert.deepEqual(piFrameIn(frame({ type, message: "hi" }, "a1"), false), { event: { type, message: "hi" }, ack: "a1" });
    assert.equal(piFrameIn(frame({ type, message: "hi" }), false), undefined, `${type} with no ack is never counted, so never taken`);
    assert.deepEqual(piFrameIn(frame({ type, message: "hi", images: [{ type: "image", data: "AAAA", mimeType: "image/png" }] }, "a2"), false), { refused: "a2", words: TEXT_ONLY });
    assert.deepEqual(piFrameIn(frame({ type, message: 7 }, "a3"), false), { refused: "a3", words: TEXT_ONLY });
    assert.deepEqual(piFrameIn(frame({ type, message: "x".repeat(PI_TURN_MAX + 1) }, "a4"), false), { refused: "a4", words: TOO_LONG });
    assert.deepEqual(piFrameIn(frame({ type, message: "x".repeat(PI_TURN_MAX) }, "a5"), false), { event: { type, message: "x".repeat(PI_TURN_MAX) }, ack: "a5" });
  }
  assert.equal(PI_TURN_MAX, MAX_MESSAGE, "the door's own bound");
  assert.deepEqual(piFrameIn(frame({ type: "abort", reason: "x" }), false), { event: { type: "abort" } });
  assert.deepEqual(piFrameIn(frame({ type: "abort" }, "a6"), false), { event: { type: "abort" }, ack: "a6" });
  assert.deepEqual(piFrameIn(frame({ type: "set_model", provider: "x", modelId: "hold-me" }, "a7"), false), { event: { type: "set_model" }, ack: "a7" });
  assert.deepEqual(piFrameIn(frame({ type: "bash", command: "rm -rf /" }, "a8"), false), { event: { type: "bash" }, ack: "a8" });
  assert.equal(piFrameIn(frame({ type: "set_model" }), false), undefined, "a command with no ack is dropped");
  for (const type of [undefined, 7, "Set-Model", "x".repeat(65), ""]) assert.deepEqual(piFrameIn(frame({ type }, "a9"), false), { refused: "a9", words: NOT_OFFERED }, String(type));
  for (const [data, binary] of [[frame({ type: "prompt", message: "hi" }, "a1"), true], ["not json", false], [JSON.stringify([1]), false], [JSON.stringify({ event: { type: "prompt", message: "hi" }, ack: "a b" }), false], [JSON.stringify({ event: "prompt", ack: "a1" }), false]]) {
    assert.equal(piFrameIn(data, binary), undefined, String(data));
  }
});

// The front, with pi's screen, on the hub of a real pi run (its runner, adapter loop and pi adapter made with `attach`,
// the model scripted). Its door is a stand-in that records each call.

const TIMING = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 };

async function piFront(t, { script = [{ say: "the key is hold-me" }], submit = async () => {}, interrupt = async () => {}, redactor = redact } = {}) {
  const { server, runners: [store] } = await stores({ runners: 1 });
  await queue(server, "run-1");
  let holding = true;
  let opened;
  const session = new Promise((resolve) => (opened = resolve));
  // The run starts its turn once the test says so: a client attached first sees all of it live, its start too.
  let go;
  const going = new Promise((resolve) => (go = resolve));
  const scripted = scriptedOrigin(script);
  const createLoop = createAdapterLoop((_claim, run) => {
    const adapter = piAdapter({ run, redact: run.redact, model: MODEL, provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => "not-a-secret" }, fetch: scripted, price: () => 0, attach: true });
    return {
      adapter: { ...adapter, open: async (spec, io) => { const one = await adapter.open(spec, io); opened(one); await going; return one; } },
      session: { key: "root", label: "root", system: ["Follow the script."], tools: [], context: "fresh" },
      input: "List the files.",
      runCap: { capUsd: () => undefined, modelOf: () => undefined },
      hooks: { beforeIntent: async () => {}, beforeResult: async () => {} },
      gate: () => "allow",
      attached: { held: () => holding, used: () => {} },
    };
  });
  const runner = startRunner({ store, createLoop, name: "runner-a", ...TIMING });
  t.after(async () => ((holding = false), await runner.close()));
  const turns = [];
  let stops = 0;
  const front = await startRunFront({
    session: await session,
    door: { submit: async (text, id, caller) => (turns.push({ text, id, caller }), submit(text, id, caller)), interrupt: async () => (stops += 1, await interrupt()) },
    listen: { bind: "127.0.0.1" },
    redact: redactor,
    screen: "pi",
  });
  t.after(() => front.close());
  return { front, turns, stops: () => stops, go };
}

async function dialPi(t, front, headers = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${front.port}`, { headers: { authorization: `Bearer ${front.token}`, ...headers } });
  t.after(() => ws.terminate());
  const got = [];
  ws.on("message", (raw) => got.push(JSON.parse(String(raw))));
  await once(ws, "open");
  await until(() => got.some((frame) => Array.isArray(frame.history)), "its history first");
  return { ws, got, send: (frame) => ws.send(JSON.stringify(frame)), answer: (ack) => got.find((f) => f.ack === ack) };
}
const events = (client, type) => client.got.filter((f) => f.message?.type === type).map((f) => f.message);

test("a pi client's turn goes through the run's door as the person its attach named, answered under its ack; the run's events reach it redacted; Esc is the run's stop; every other command is refused in words", async (t) => {
  const { front, turns, stops, go } = await piFront(t);
  const caller = "token:t1/user:alice";
  const proof = callerProof(Buffer.alloc(32, 9), "run-1", caller);
  const client = await dialPi(t, front, { "agentrun-caller": caller, "agentrun-caller-proof": proof });
  go();
  await until(() => events(client, "agent_settled").length === 1, "the run's turn, live");
  assert.equal(events(client, "agent_start").length, 1);
  assert.deepEqual(events(client, "message_end").map((event) => [event.message.role, event.message.content]), [["user", "List the files."], ["assistant", [{ type: "text", text: "the key is [redacted]" }]]]);
  assert.doesNotMatch(JSON.stringify(client.got), /hold-me/);
  client.send({ event: { type: "prompt", message: "from the tui" }, ack: "a1" });
  await until(() => client.answer("a1"), "its ack");
  assert.deepEqual(client.answer("a1"), { ack: "a1" });
  assert.equal(turns.length, 1);
  assert.equal(turns[0].text, "from the tui");
  assert.deepEqual(turns[0].caller, { caller, proof }, "as the person it named, with the proof the runner checks");
  assert.equal(front.held(), true);
  client.send({ event: { type: "abort" }, ack: "a2" });
  await until(() => client.answer("a2"), "the stop answered");
  assert.equal(stops(), 1);
  const refused = { a3: { type: "set_model", provider: "x", modelId: "y" }, a4: { type: "new_session" }, a5: { type: "bash", command: "ls" }, a6: { type: "prompt", message: "look", images: [] }, a7: { type: "prompt", message: "x".repeat(PI_TURN_MAX + 1) }, a8: { type: "Not-A-Command" } };
  for (const [ack, event] of Object.entries(refused)) client.send({ event, ack });
  await until(() => Object.keys(refused).every((ack) => client.answer(ack)), "each answered");
  const words = Object.fromEntries(Object.keys(refused).map((ack) => [ack, client.answer(ack).error?.message]));
  assert.deepEqual(words, { a3: NOT_OFFERED, a4: NEW_RUN, a5: NOT_OFFERED, a6: TEXT_ONLY, a7: TOO_LONG, a8: NOT_OFFERED });
  assert.equal(turns.length, 1, "none reached the door");
});

test("a pi client has at most ATTACH_ASKED_MAX turns unanswered: the next is refused in words; an id still waiting, sent again, is dropped; one answered frees its place", async (t) => {
  const answers = [];
  let at = false;
  const { front, turns, go } = await piFront(t, { submit: () => (at ? Promise.resolve() : new Promise((resolve) => answers.push(resolve))) });
  go();
  const client = await dialPi(t, front);
  const turn = (ack, message = ack) => client.send({ event: { type: "prompt", message }, ack });
  for (let n = 1; n <= ATTACH_ASKED_MAX; n += 1) turn(`a${n}`);
  turn("a1", "a1 sent again");
  turn("over");
  await until(() => client.answer("over"), "the one past the bound refused");
  assert.match(client.answer("over").error.message, new RegExp(`^agentrun: ${ATTACH_ASKED_MAX} messages from this terminal are still waiting for an answer`));
  assert.equal(client.answer("a1"), undefined, "the one sent again is dropped: nothing under a1 before the first's answer");
  // The hub sends one client's turns one after another: the first is at the door, the rest wait behind it.
  await until(() => answers.length === 1, "the first turn at the door");
  answers.shift()();
  await until(() => client.answer("a1"), "the first answered");
  turn("again");
  at = true;
  answers.splice(0).forEach((answer) => answer());
  await until(() => turns.length === ATTACH_ASKED_MAX + 1 && client.answer("again"), "every turn at the door, and answered");
  assert.deepEqual(turns.filter((one) => one.text === "a1 sent again"), [], "never a turn");
  assert.deepEqual(client.got.filter((f) => f.ack === "a1"), [{ ack: "a1" }], "answered once");
  assert.deepEqual(client.answer("again"), { ack: "again" }, "taken, not refused");
});

test("a live message past the frame bound goes to a pi client in its shape, its words withheld; the client is served on", async (t) => {
  // The front's redactor makes the answer larger than the bound, as a long tool output would be.
  const grow = (text) => text.replaceAll("grow-me", "y".repeat(CLAUDE_FRAME_MAX));
  const { front, go } = await piFront(t, { script: [{ say: "grow-me" }], redactor: grow });
  const client = await dialPi(t, front);
  go();
  await until(() => events(client, "agent_settled").length === 1, "the turn's end");
  const answer = events(client, "message_end").find((event) => event.message.role === "assistant");
  assert.deepEqual(answer.message.content, [{ type: "text", text: "[too large to show]" }]);
  assert.equal(answer.message.stopReason, "stop", "what places it kept");
  client.send({ event: { type: "prompt", message: "next" }, ack: "a1" });
  await until(() => client.answer("a1"), "served on");
});

// The route, on a server with no runner: a loopback session handed over under pi in the run's runner's place.

async function routeServer(t) {
  const key = randomBytes(32);
  const team = "org:team.one";
  withEnv(t, { AGENTRUN_SEAL_KEY: key.toString("base64") }, ["AGENTRUN_EXPERIMENTAL_CODEX_TUI", "AGENTRUN_SERVE_HARNESSES"]);
  const scoped = secret();
  const server = await serve(t, { runner: false, apiOnly: true, workspaceTokens: ["scoped"], tokens: [{ id: "admin", token: secret() }, { id: "scoped", token: scoped }] });
  const { store, url } = server;
  const bodies = { box: { computer: { kind: "sandbox", provider: "docker" } }, placed: { place: SANDBOX }, plain: {}, desk: { computer: { kind: "desktop", provider: "faux-desktop" } }, claude: { harness: "claude-agent" } };
  for (const [id, body] of Object.entries(bodies)) await store.agents.create({ id, name: id, workspace: team }, { id: `${id}-rev`, kind: "agentic", body: { instructions: "Answer.", ...body } });
  /** A run of `agentId` launched at `place`, claimed, its session handed over under `cli`: an echo on loopback. */
  async function running(id, agentId, place, cli = "pi") {
    await store.runs.create({ id, agentId, revisionId: `${agentId}-rev`, workspace: team }, { body: launchBody({ input: { content: "" }, title: "t", place }) });
    const claim = await store.claim(id, "runner", { leaseMs: 60_000 });
    const session = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(session, "listening");
    t.after(() => session.close());
    session.on("connection", (peer) => peer.on("message", (bytes) => peer.send(bytes)));
    assert.equal(await putAgentAttach(store, key, claim, { cli, port: session.address().port, token: secret() }), true);
  }
  function raw(run, cli) {
    return new Promise((resolve, reject) => {
      const socket = connect(server.port, "127.0.0.1");
      const chunks = [];
      socket.on("data", (chunk) => chunks.push(chunk)).once("error", reject);
      socket.once("close", () => resolve(Buffer.concat(chunks).toString("latin1")));
      const lines = [`GET /v2/runs/${run}/attach/${cli} HTTP/1.1`, `Host: 127.0.0.1:${server.port}`, `Authorization: Bearer ${scoped}`, `AgentRun-Workspace: ${team}`];
      socket.write([...lines, "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`, "Sec-WebSocket-Version: 13", "", ""].join("\r\n"));
      setTimeout(() => socket.destroy(), 5_000).unref();
    });
  }
  function dial(run) {
    const ws = new WebSocket(`${url.replace(/^http/, "ws")}/v2/runs/${run}/attach/pi`, { headers: { authorization: `Bearer ${scoped}`, "AgentRun-Workspace": team }, handshakeTimeout: 10_000 });
    t.after(() => ws.terminate());
    return new Promise((resolve, reject) => {
      ws.once("error", reject);
      ws.once("open", () => (ws.send("hello"), ws.once("message", (reply) => (ws.close(), resolve({ status: 101, reply: String(reply) })))));
      ws.once("unexpected-response", (_req, res) => text(res).then((body) => resolve({ status: res.statusCode, body }), reject));
    });
  }
  return { running, raw, dial };
}

test("the attach route takes a pi run on a sandbox at /attach/pi (its revision's computer or place, or its launch's place); any other pi run, even with a hand-over under pi, is answered as a missing run, byte for byte", async (t) => {
  const { running, raw, dial } = await routeServer(t);
  await running("run-box", "box", RUNNER);
  await running("run-placed", "placed", RUNNER);
  await running("run-launched", "plain", SANDBOX);
  for (const run of ["run-box", "run-placed", "run-launched"]) assert.deepEqual(await dial(run), { status: 101, reply: "hello" }, run);
  const missing = await raw("no-such-run", "pi");
  assert.match(missing, /^HTTP\/1\.1 403 Forbidden\r\n/);
  await running("run-plain", "plain", RUNNER);
  await running("run-desk", "desk", SANDBOX);
  for (const run of ["run-plain", "run-desk"]) assert.equal(await raw(run, "pi"), missing, run);
  // A sandbox pi run is no Codex's or Claude Code's client, and a claude-agent run no pi client.
  for (const cli of ["codex", "claude"]) assert.equal(await raw("run-box", cli), await raw("no-such-run", cli), cli);
  await running("run-claude", "claude", SANDBOX, "claude");
  assert.equal(await raw("run-claude", "pi"), missing);
});

// The whole path on a server: the runner's pi adapter, made with its attach point, on a sandbox (the claim's computer a
// fake whose processes run here), the model the faux one; in the runner and in a run's own process.

/** The key the run holds (the server's model key), which the faux model quotes: final-answer-redact.test.mjs's. Its case
 *  runs in the runner: a run's own process is never handed the server's model key, so a model there quoting it from its
 *  own source is no case a run meets. */
const CUT_KEY = `not-a-secret-${"cut-key-0123456789abcdef"}`;
const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "AGENTRUN_EXPERIMENTAL_CODEX_TUI"];
const noKey = (frames, where) => {
  const sent = JSON.stringify(frames);
  for (const form of [CUT_KEY, Buffer.from(CUT_KEY).toString("base64").slice(0, 24), "cut-key-0123"]) assert.ok(!sent.includes(form), `${where} holds ${form}`);
};

async function sandboxServe(t, more = {}) {
  const sealKey = randomBytes(32);
  withEnv(t, { AGENTRUN_SEAL_KEY: sealKey.toString("base64"), AGENT_MODEL: "openai/gpt-6.1-sol", OPENAI_API_KEY: CUT_KEY }, NAMES);
  let data;
  // The hold for clients past the last one's leave, shortened as the CLI spec's tests shorten it (adapters.ts codexStandIn).
  const server = await serve(t, { fauxDocker: true, computerForClaim: async (launch) => streamingSandbox(runFolder(data, launch.agentId, launch.runId)), envWith: { AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ attachGraceMs: 1_500 }) }, ...more });
  data = server.data;
  for (const [id, extra] of [["box", { computer: { kind: "sandbox", provider: "docker" } }], ["plain", { computer: { kind: "none" } }]]) {
    const made = await server.api("POST", "/agents", agent(id, extra));
    assert.equal(made.status, 201, JSON.stringify(made.body));
  }
  return { ...server, sealKey };
}

/** A client on the attach route of run `runId`, once the run's front is handed over. */
async function attachPi(t, url, token, runId, more = {}) {
  for (const end = Date.now() + 60_000; ; await new Promise((r) => setTimeout(r, 250))) {
    const ws = new WebSocket(`${url.replace(/^http/, "ws")}/v2/runs/${runId}/attach/pi`, { headers: { authorization: `Bearer ${token}`, ...more }, handshakeTimeout: 60_000 });
    t.after(() => ws.terminate());
    const got = [];
    const closed = once(ws, "close").then(([code, reason]) => [code, String(reason)], () => []);
    ws.on("message", (data) => got.push(JSON.parse(String(data))));
    // A run that ends closes its clients: one already closed has no close left to wait for.
    const close = async () => {
      if (ws.readyState === WebSocket.CLOSED) return;
      ws.close();
      await once(ws, "close");
    };
    const opened = await new Promise((resolve) => (ws.once("open", () => resolve(true)), ws.once("error", () => resolve(false)), ws.once("unexpected-response", () => resolve(false))));
    if (opened) {
      await until(() => got.some((f) => Array.isArray(f.history)), "its history first");
      return { ws, got, closed, send: (frame) => ws.send(JSON.stringify(frame)), answer: (ack) => got.find((f) => f.ack === ack), close };
    }
    if (Date.now() > end) assert.fail("the route never took the client");
  }
}
/** Every message a client holds, history and live: its role and text. */
const transcript = (client) => client.got.flatMap((f) => (f.history ?? (f.message?.type === "message_end" ? [f.message.message] : []))).map((message) => `${message.role}: ${typeof message.content === "string" ? message.content : message.content.map((part) => part.text ?? "").join("")}`);
const answered = (client, words) => transcript(client).includes(`assistant: ${words}`);

/** A sandbox pi run started blank, once its front is handed over: its id. */
async function blankRun(api, store) {
  const run = await api("POST", "/agents/box/runs", { input: { content: "" } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  await until(async () => (await store.agentAttaches.of(run.body.run_id)).some((row) => row.cli === "pi"), "the session's front handed over", 120_000);
  return run.body.run_id;
}

const MODES = [["in the runner", {}], ["in a run's own process", { childRuns: {} }]];

for (const [where, more] of MODES) {
  test(`${where}: a sandbox pi run started blank waits for its first terminal, whose turn is the run's own; another terminal's and the console's turns reach both; it ends past the grace once they leave, each turn sent once`, { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
    const { api, url, token, store } = await sandboxServe(t, more);
    const id = await blankRun(api, store);
    const tui = await attachPi(t, url, token, id);
    assert.deepEqual(tui.got[0].history, [], "no turn before the terminal's");
    tui.send({ event: { type: "prompt", message: "Hello from the tui" }, ack: "a1" });
    await until(() => tui.answer("a1"), "its ack", 60_000);
    assert.deepEqual(tui.answer("a1"), { ack: "a1" });
    await until(() => answered(tui, "On Hello from the tui: done."), "the terminal hears its turn's answer", 120_000);
    // A second terminal: the conversation so far, then each turn live, whoever sent it.
    const second = await attachPi(t, url, token, id);
    assert.deepEqual(transcript(second), ["user: Hello from the tui", "assistant: On Hello from the tui: done."]);
    second.send({ event: { type: "prompt", message: "from the second" }, ack: "b1" });
    await until(() => [tui, second].every((client) => answered(client, "On from the second: done.")), "both hear the second's turn", 120_000);
    assert.equal((await api("POST", `/runs/${id}/messages`, { content: "from the api" })).status, 202);
    await until(() => [tui, second].every((client) => answered(client, "On from the api: done.")), "both hear the console's turn", 120_000);
    assert.deepEqual(transcript(tui), transcript(second), "one conversation");
    await second.close();
    await tui.close();
    // Past the grace the run ends as any run does, each turn on its timeline once: taken as it was sent, never sent again
    // at the run's end.
    const { rows } = await follow(api, id, ["completed"], { deadlineMs: 120_000 });
    assert.deepEqual(rows.filter((row) => row.kind === "user_message").map((row) => row.text), ["Hello from the tui", "from the second", "from the api"]);
    assert.equal(rows.findLast((row) => row.kind === "usage")?.usage?.requests, 3, "a model request a turn");
    assert.deepEqual(await store.agentAttaches.of(id), [], "its hand-over gone with its session");
  });

  test(`${where}: Esc on a sandbox pi run's terminal stops the turn: it ends interrupted, the run holds, and the next message is its next turn`, { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
    const { api, url, token, store } = await sandboxServe(t, more);
    // Attached before the first turn: a run no terminal holds ends with its turn, under one that joins just then.
    const id = await blankRun(api, store);
    const tui = await attachPi(t, url, token, id);
    tui.send({ event: { type: "prompt", message: "Hello there" }, ack: "a0" });
    await until(() => answered(tui, "On Hello there: done."), "the run's first turn", 120_000);
    tui.send({ event: { type: "prompt", message: "Slowly, please." }, ack: "a1" });
    await until(() => transcript(tui).includes("user: Slowly, please."), "the slow turn going", 60_000);
    tui.send({ event: { type: "abort" }, ack: "a2" });
    await until(() => events(tui, "agent_settled").some((event) => event.aborted), "the stopped turn's end", 60_000);
    // The stop's answer comes once the door's stop returns, the turn's end once the conversation's watch sees it: either
    // may reach the client first.
    await until(() => tui.answer("a2"), "the stop answered", 60_000);
    assert.deepEqual(tui.answer("a2"), { ack: "a2" });
    assert.ok(!transcript(tui).includes("assistant: Done slowly."));
    const { status } = (await api("GET", `/runs/${id}`)).body;
    assert.ok(!["completed", "failed", "cancelled", "stopped"].includes(status), `the run holds: ${status}`);
    tui.send({ event: { type: "prompt", message: "after the stop" }, ack: "a3" });
    await until(() => answered(tui, "On after the stop: done."), "the next turn", 120_000);
    await tui.close();
    const { rows } = await follow(api, id, ["completed"], { deadlineMs: 120_000 });
    assert.deepEqual(rows.filter((row) => row.kind === "user_message").map((row) => row.text), ["Hello there", "Slowly, please.", "after the stop"], "each message once");
    assert.ok(!rows.some((row) => row.kind === "final_answer" && row.text?.includes("Done slowly.")), "the stopped turn's answer on the timeline");
  });
}

/** A pi run on a sandbox whose terminal's turn starts a command of `seconds` in the background, and leaves once answered. */
async function watcherLeft(t, { more, bounds, seconds }) {
  const served = await sandboxServe(t, { ...more, envWith: { AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify(bounds) } });
  const made = await served.api("POST", "/agents", agent("watcher", { computer: { kind: "sandbox", provider: "docker" }, tools: ["bash", "bash_background", "bash_output"] }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const run = await served.api("POST", "/agents/watcher/runs", { input: { content: "" } });
  const id = run.body.run_id;
  await until(async () => (await served.store.agentAttaches.of(id)).some((row) => row.cli === "pi"), "the session's front handed over", 120_000);
  const tui = await attachPi(t, served.url, served.token, id);
  tui.send({ event: { type: "prompt", message: `Start a watcher of ${seconds} seconds.` }, ack: "a1" });
  await until(() => answered(tui, "Started."), "the command started", 120_000);
  await tui.close();
  return { ...served, id };
}
const answers = (rows) => rows.filter((row) => row.kind === "final_answer").map((row) => row.text);

for (const [where, more] of MODES) {
  test(`${where}: a background command holds a pi run past its terminal's grace; its end is one turn of the model's, then the run ends`, { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
    const { api, id } = await watcherLeft(t, { more, bounds: { attachGraceMs: 1_500 }, seconds: 10 });
    const { rows } = await follow(api, id, ["completed"], { deadlineMs: 120_000 });
    assert.equal(answers(rows).at(-1), "Saw it end.", JSON.stringify(rows.map((row) => [row.kind, row.text])));
    assert.deepEqual(rows.filter((row) => row.kind === "user_message").map((row) => row.text), ["Start a watcher of 10 seconds."], "the word of its end is never the person's");
  });
}

test("a background command holds a pi run no longer than its bound once the terminal left", { timeout: 180_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
  const { api, id } = await watcherLeft(t, { more: {}, bounds: { attachGraceMs: 500, attachBackgroundMs: 3_000 }, seconds: 600 });
  const { rows } = await follow(api, id, ["completed"], { deadlineMs: 60_000 });
  assert.equal(answers(rows).at(-1), "Started.");
});

// A held run with nothing to do pauses (idle-pause.ts): its claim is released, and a message wakes it, or a terminal that
// asks to. IDLE: the bound these rows shorten it to. A run handed nothing ends instead, after a turn that completed:
// handKey is how a row's run pauses there too.
const IDLE = 3_000;
// A grace shorter than that: a terminal that leaves ends the run, never pauses it.
const PAUSE_BOUNDS = { attachIdleMs: IDLE, attachGraceMs: 1_000 };
const WAKE = { "agentrun-wake": "1" };
const read = async (api, id) => (await api("GET", `/runs/${id}`)).body;
const paused = (api, id) => until(async () => { const run = await read(api, id); return run.idle_paused === true && run.claim === null; }, "paused idle, its claim released", 120_000);

/** A tool's key sealed into run `id`'s launch, as one handed with a message is. */
async function handKey({ data, sealKey }, id) {
  const db = await raw(join(data, "store.sqlite"));
  await db.run("UPDATE run_launch SET sealed = ? WHERE run_id = ?", sealRunLaunch(sealKey, id, { keys: { HELD_TOOL_KEY: `not-a-secret-${"handed"}` } }), id);
  await db.close();
}

/** A sandbox pi run with its terminal attached, the run's first turn `words`, answered. */
async function idleRun(t, { more = {}, words = "first words", handed = true } = {}) {
  const served = await sandboxServe(t, { ...more, envWith: { AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify(PAUSE_BOUNDS) } });
  const id = await blankRun(served.api, served.store);
  if (handed) await handKey(served, id);
  const tui = await attachPi(t, served.url, served.token, id);
  tui.send({ event: { type: "prompt", message: words }, ack: "a1" });
  return { ...served, id, tui };
}

for (const [where, more] of MODES) {
  test(`${where}: a sandbox pi run with its terminal open and nothing to do pauses, its end not written; a message wakes it once on the same conversation, and a terminal that asks wakes it with no model request`, { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
    const { api, url, token, id, tui } = await idleRun(t, { more });
    await until(() => answered(tui, "On first words: done."), "the first turn", 120_000);
    await paused(api, id);
    assert.deepEqual(await tui.closed, [1000, "the run is paused"]);
    const first = await read(api, id);
    assert.deepEqual([first.state, first.ended_at, first.claim], ["idle", null, null], JSON.stringify(first));
    assert.equal((await api("POST", `/runs/${id}/messages`, { content: "wake words" })).status, 202);
    await until(async () => (await read(api, id)).idle_paused !== true, "woken", 60_000);
    await paused(api, id);
    // A terminal that asks: the run is claimed, holds for it, and pauses again with nothing asked of the model.
    const again = await attachPi(t, url, token, id, WAKE);
    assert.deepEqual(transcript(again), ["user: first words", "assistant: On first words: done.", "user: wake words", "assistant: On wake words: done."], "one conversation, the message once");
    assert.ok(!(await read(api, id)).idle_paused, "claimed, its paused words off the row");
    await paused(api, id);
    const last = await attachPi(t, url, token, id, WAKE);
    assert.deepEqual(transcript(last), transcript(again), "nothing sent to the model by a wake with no message");
    last.send({ event: { type: "prompt", message: "after the wake" }, ack: "a2" });
    await until(() => answered(last, "On after the wake: done."), "the next turn", 120_000);
    await last.close();
    const { rows } = await follow(api, id, ["completed"], { deadlineMs: 120_000 });
    assert.deepEqual(rows.filter((row) => row.kind === "user_message").map((row) => row.text), ["first words", "wake words", "after the wake"]);
    assert.equal(rows.findLast((row) => row.kind === "usage")?.usage?.requests, 3, "a model request a message, none for a wake");
  });
}

/** Until run `id` ended at its idle bound and is let go; every such end has its line on the timeline. */
const endedIdle = async (api, id) => {
  await until(async () => { const run = await read(api, id); return run.status === "completed" && run.claim === null; }, "ended, its claim released", 120_000);
  const { rows } = (await api("GET", `/runs/${id}/timeline`)).body;
  assert.ok(rows.some((row) => row.kind === "phase" && row.summary === IDLE_END_WORDS), JSON.stringify(rows.slice(-5).map((row) => [row.kind, row.summary])));
};

for (const [where, more] of MODES) {
  test(`${where}: a sandbox pi run handed nothing ends completed with its terminal open and nothing to do; a message goes on with it once on the same conversation, and a terminal attached to a later turn holds it until it is idle again`, { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
    const { api, url, token, id, tui } = await idleRun(t, { more, handed: false });
    await endedIdle(api, id);
    assert.deepEqual(await tui.closed, [1001, "the session stopped"]);
    const first = await read(api, id);
    assert.deepEqual([first.state, typeof first.ended_at, first.idle_paused, first.result?.final_answer], ["idle", "string", undefined, "On first words: done."], JSON.stringify(first));
    assert.equal((await api("POST", `/runs/${id}/messages`, { content: "next words" })).status, 202);
    await until(async () => (await read(api, id)).result?.final_answer === "On next words: done." && (await read(api, id)).claim === null, "the message's turn, then its end", 120_000);
    assert.equal((await api("POST", `/runs/${id}/messages`, { content: "Take your time" })).status, 202);
    const again = await attachPi(t, url, token, id);
    await until(() => transcript(again).includes("user: Take your time"), "the turn going", 60_000);
    assert.deepEqual(transcript(again).slice(0, 5), ["user: first words", "assistant: On first words: done.", "user: next words", "assistant: On next words: done.", "user: Take your time"], "one conversation, each message once");
    again.send({ event: { type: "abort" }, ack: "a2" });
    await until(() => events(again, "agent_settled").some((event) => event.aborted), "the stopped turn's end", 60_000);
    again.send({ event: { type: "prompt", message: "after that" }, ack: "a3" });
    await until(() => answered(again, "On after that: done."), "the next turn", 120_000);
    assert.deepEqual(await again.closed, [1001, "the session stopped"]);
    await endedIdle(api, id);
    const { rows } = (await api("GET", `/runs/${id}/timeline`)).body;
    assert.deepEqual(rows.filter((row) => row.kind === "user_message").map((row) => row.text), ["first words", "next words", "Take your time", "after that"]);
    assert.equal(rows.filter((row) => row.kind === "phase" && row.summary === IDLE_END_WORDS).length, 2, "a line for each idle end");
  });
}

// An agent whose output schema no answer here meets: a turn read again after a pause is never asked for more either.
const SCHEMA = { type: "object", required: ["done"], properties: { done: { type: "boolean" } } };
/** The store's claim on run `id` taken from its runner, as a lost one's. */
async function loseClaim(data, id) {
  const db = await raw(join(data, "store.sqlite"));
  await db.exec(`UPDATE runs SET runner = NULL, claimed_until = 0, epoch = epoch + 1 WHERE id = '${id}'`);
  await db.close();
}

// `asked`: the run started with that turn as its input; else blank, its turns the terminal's.
for (const [later, asked] of [[false, false], [true, false], [false, true]]) {
  test(`a pi run's ${asked ? "input's" : later ? "later" : "first"} turn an Esc stopped before the pause never comes back: not on a terminal's wake, a lost runner's or the next message`, { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
    const served = await sandboxServe(t, { envWith: { AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify(PAUSE_BOUNDS) } });
    const { api, url, token, store, data } = served;
    const made = await api("POST", "/agents", agent("asked", { computer: { kind: "sandbox", provider: "docker" }, output_schema: SCHEMA }));
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const words = later ? "Slowly, please." : "Take your time";
    const id = (await api("POST", "/agents/asked/runs", { input: { content: asked ? words : "" } })).body.run_id;
    await until(async () => (await store.agentAttaches.of(id)).some((row) => row.cli === "pi"), "the session's front handed over", 120_000);
    const tui = await attachPi(t, url, token, id);
    if (later) {
      tui.send({ event: { type: "prompt", message: "first words" }, ack: "a0" });
      await until(() => answered(tui, "On first words: done."), "the first turn", 120_000);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    if (!asked) tui.send({ event: { type: "prompt", message: words }, ack: "a1" });
    await until(() => transcript(tui).includes(`user: ${words}`), "the turn going", 60_000);
    await new Promise((resolve) => setTimeout(resolve, IDLE * 2));
    assert.ok(!(await read(api, id)).idle_paused && (await read(api, id)).claim !== null, "a turn still runs");
    tui.send({ event: { type: "abort" }, ack: "a2" });
    await paused(api, id);
    const again = await attachPi(t, url, token, id, WAKE);
    const said = transcript(again);
    // The woken claim's runner is lost: the next one holds the run and pauses it, never ends it on the stopped turn.
    const { epoch } = await store.runs.get(id);
    await loseClaim(data, id);
    await until(async () => (await store.runs.get(id)).epoch > epoch + 1, "claimed again", 60_000);
    await paused(api, id);
    assert.equal((await read(api, id)).status, "working");
    const last = await attachPi(t, url, token, id, WAKE);
    assert.deepEqual(transcript(last), said, "nothing sent to the model by a wake with no message");
    assert.ok(!answered(last, "Done slowly."));
    await paused(api, id);
    assert.equal((await api("POST", `/runs/${id}/messages`, { content: "after the stop" })).status, 202);
    await until(async () => {
      const after = await attachPi(t, url, token, id, WAKE);
      const heard = transcript(after);
      await after.close();
      assert.ok(!heard.includes("assistant: Done slowly."), "the stopped turn's answer");
      assert.ok(heard.filter((line) => line === `user: ${words}`).length === 1, "the stopped turn's words once");
      return heard.includes("assistant: On after the stop: done.");
    }, "the message's turn", 120_000);
    const stopped = await api("POST", `/runs/${id}/stop`);
    assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
  });
}

// A woken claim can be handed back (a lost lease, a deploy) mid-turn, the pause's words already off the row: its turn is
// still the run's to finish, unlike one an Esc stopped before the pause.
test("a woken pi run whose claim is lost mid-turn finishes that turn on the next claim and pauses again, never ends for want of a client", { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
  const { api, url, token, store, data, id, tui } = await idleRun(t);
  await until(() => answered(tui, "On first words: done."), "the first turn", 120_000);
  await paused(api, id);
  const out = join(data, "asked");
  const words = `Take your time, and mark ${out} as you start.`;
  assert.equal((await api("POST", `/runs/${id}/messages`, { content: words })).status, 202);
  await until(() => existsSync(out), "the woken turn's request", 60_000);
  const { epoch } = await store.runs.get(id);
  await loseClaim(data, id);
  await until(async () => (await store.runs.get(id)).epoch > epoch + 1, "claimed again", 60_000);
  await paused(api, id);
  assert.equal((await read(api, id)).status, "working");
  const again = await attachPi(t, url, token, id, WAKE);
  assert.deepEqual(transcript(again).filter((line) => line === `user: ${words}` || line === "assistant: Done slowly."), [`user: ${words}`, "assistant: Done slowly."], JSON.stringify(transcript(again)));
});

// The same loss with no pause behind it: a run started blank has no input of its own to find the turn by.
test("a pi run started blank whose claim is lost mid-turn finishes that turn on the next claim", { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
  const { api, url, token, store, data } = await sandboxServe(t);
  const id = await blankRun(api, store);
  const tui = await attachPi(t, url, token, id);
  const out = join(data, "asked");
  const words = `Take your time, and mark ${out} as you start.`;
  tui.send({ event: { type: "prompt", message: words }, ack: "a1" });
  await until(() => existsSync(out), "the turn's request", 60_000);
  const { epoch } = await store.runs.get(id);
  await loseClaim(data, id);
  await until(async () => (await store.runs.get(id)).epoch > epoch + 1, "claimed again", 60_000);
  const again = await attachPi(t, url, token, id);
  await until(() => answered(again, "Done slowly."), "the turn finished", 120_000);
  assert.equal(transcript(again).filter((line) => line === `user: ${words}`).length, 1, JSON.stringify(transcript(again)));
});

test("a sandbox pi run started blank pauses before its first message, which wakes it as its first turn", { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
  const { api, url, token, store } = await sandboxServe(t, { envWith: { AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify(PAUSE_BOUNDS) } });
  const id = await blankRun(api, store);
  const tui = await attachPi(t, url, token, id);
  await paused(api, id);
  assert.deepEqual(await tui.closed, [1000, "the run is paused"]);
  assert.equal((await api("POST", `/runs/${id}/messages`, { content: "first of all" })).status, 202);
  await until(async () => (await read(api, id)).result?.final_answer === "On first of all: done.", "its first turn", 120_000);
  assert.equal((await read(api, id)).cost.tokens.requests, 1);
});

test("a pi run does not pause while it waits on its person, and one with no terminal ends with its turn as before", { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
  const { api, url, token, store } = await sandboxServe(t, { envWith: { AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify(PAUSE_BOUNDS) } });
  const made = await api("POST", "/agents", agent("asker", { computer: { kind: "sandbox", provider: "docker" }, tools: ["ask_person"] }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const id = (await api("POST", "/agents/asker/runs", { input: { content: "" } })).body.run_id;
  await until(async () => (await store.agentAttaches.of(id)).some((row) => row.cli === "pi"), "the session's front handed over", 120_000);
  const tui = await attachPi(t, url, token, id);
  tui.send({ event: { type: "prompt", message: "first words" }, ack: "a1" });
  await until(() => answered(tui, "On first words: done."), "the first turn", 120_000);
  tui.send({ event: { type: "prompt", message: "Ask me now." }, ack: "a2" });
  await until(async () => (await read(api, id)).status === "input_required", "waiting on its question", 120_000);
  await new Promise((resolve) => setTimeout(resolve, IDLE * 2));
  const waiting = await read(api, id);
  assert.ok(!waiting.idle_paused && waiting.pending, JSON.stringify(waiting.pending));
  assert.equal((await api("POST", `/runs/${id}/stop`)).status, 200);
  const alone = (await api("POST", "/agents/box/runs", { input: { content: "no terminal" } })).body.run_id;
  await until(async () => (await store.runs.get(alone)).state === "ended", "ended with its turn", 120_000);
});

test("a pi run does not pause while a background command runs; once its end is told it pauses, and a stop of the paused run ends it", { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
  const served = await sandboxServe(t, { envWith: { AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify(PAUSE_BOUNDS) } });
  const { api, url, token, store } = served;
  const made = await api("POST", "/agents", agent("watcher", { computer: { kind: "sandbox", provider: "docker" }, tools: ["bash", "bash_background", "bash_output"] }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const id = (await api("POST", "/agents/watcher/runs", { input: { content: "" } })).body.run_id;
  await handKey(served, id);
  await until(async () => (await store.agentAttaches.of(id)).some((row) => row.cli === "pi"), "the session's front handed over", 120_000);
  const tui = await attachPi(t, url, token, id);
  const lists = (client) => client.got.flatMap((f) => (f.message?.type === "background" ? [f.message.tasks.map((task) => task.description)] : []));
  tui.send({ event: { type: "prompt", message: "Start a watcher of 15 seconds." }, ack: "a1" });
  await until(() => answered(tui, "Started."), "the command started", 120_000);
  await until(() => lists(tui).length === 1, "the command in the list", 30_000);
  assert.deepEqual(lists(tui), [["sleep 15"]], "none at its join, then the one started");
  const late = await attachPi(t, url, token, id);
  await until(() => lists(late).length > 0, "a new terminal's list", 30_000);
  assert.deepEqual(lists(late), [["sleep 15"]], "sent after its history");
  assert.ok(late.got.findIndex((f) => f.history) < late.got.findIndex((f) => f.message?.type === "background"));
  await late.close();
  await new Promise((resolve) => setTimeout(resolve, IDLE * 2));
  assert.ok(!(await read(api, id)).idle_paused, "a command still runs");
  await until(() => answered(tui, "Saw it end."), "its end told", 60_000);
  await until(() => lists(tui).length === 2, "the list without it", 30_000);
  assert.deepEqual(lists(tui)[1], [], "sent once it ended");
  await paused(api, id);
  assert.equal((await api("POST", `/runs/${id}/stop`)).status, 200);
  await until(async () => (await store.runs.get(id)).state === "stopped", "the paused run stopped", 30_000);
});

test("a terminal joins a pi run the API started, mid-turn: it is sent the run's input as history, and its Esc stops that turn: a message sent through the API is the next", { timeout: 180_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
  const { api, url, token, store } = await sandboxServe(t);
  const run = await api("POST", "/agents/box/runs", { input: { content: "Take your time" } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const id = run.body.run_id;
  await until(async () => (await store.agentAttaches.of(id)).some((row) => row.cli === "pi"), "the session's front handed over", 120_000);
  const tui = await attachPi(t, url, token, id);
  await until(() => transcript(tui).includes("user: Take your time"), "the run's input", 30_000);
  assert.ok(!answered(tui, "Done slowly."), "its turn still going");
  tui.send({ event: { type: "abort" }, ack: "a1" });
  await until(() => events(tui, "agent_settled").some((event) => event.aborted), "the stopped turn's end", 30_000);
  await until(() => tui.answer("a1"), "the stop answered", 30_000);
  assert.equal((await api("POST", `/runs/${id}/messages`, { content: "after the stop" })).status, 202);
  await until(() => answered(tui, "On after the stop: done."), "the next turn", 60_000);
  await tui.close();
  const { rows } = await follow(api, id, ["completed"], { deadlineMs: 60_000 });
  assert.deepEqual(rows.filter((row) => row.kind === "user_message").map((row) => row.text), ["Take your time", "after the stop"]);
  assert.ok(!rows.some((row) => row.kind === "final_answer" && row.text?.includes("Done slowly.")), "the stopped turn's answer on the timeline");
});

// A deployment closes the runner mid-turn: a pi run its terminal is attached to is drained, never handed on with its turn
// cut (adapter-run-spec.ts, no onClients), which its next claim would end failed.
test("a runner closing during a pi run's turn with a terminal attached lets the turn finish: the terminal hears its answer, and the run completes", { timeout: 180_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
  const events = [];
  const { api, url, token, store, closeRunner } = await sandboxServe(t, { childRuns: {}, runnerTiming: { drainMs: 60_000 }, onEvent: (event) => void events.push(event) });
  const id = await blankRun(api, store);
  const tui = await attachPi(t, url, token, id);
  tui.send({ event: { type: "prompt", message: "Answer soon" }, ack: "a1" });
  await until(() => transcript(tui).includes("user: Answer soon"), "the turn going", 60_000);
  assert.ok(!answered(tui, "Soon."), "its answer still to come");
  const closed = closeRunner();
  await until(() => answered(tui, "Soon."), "the turn's answer, the runner closing", 60_000);
  await tui.close();
  await closed;
  assert.equal(events.filter((event) => event.type === "drained").length, 1, JSON.stringify(events.map((event) => event.type)));
  const { rows } = await follow(api, id, ["completed"], { deadlineMs: 30_000 });
  assert.equal(rows.findLast((row) => row.kind === "usage")?.usage?.requests, 1, "the turn asked its model once");
});

test("the value a run holds is cut from every frame a terminal is sent, live and in its history", { timeout: 300_000 }, async (t) => {
  const { api, url, token, store } = await sandboxServe(t);
  const id = await blankRun(api, store);
  const tui = await attachPi(t, url, token, id);
  tui.send({ event: { type: "prompt", message: "Answer quoting the held key." }, ack: "a1" });
  await until(() => events(tui, "agent_settled").length >= 1, "the turn's end, live", 120_000);
  assert.match(transcript(tui).join("\n"), /^user: Answer quoting the held key\.\nassistant: Here it is: \[redacted\] and \[redacted\]/);
  const second = await attachPi(t, url, token, id);
  assert.match(transcript(second).join("\n"), /^user: Answer quoting the held key\.\nassistant: Here it is: \[redacted\] and \[redacted\]/, "its history");
  noKey(tui.got, "the first terminal");
  noKey(second.got, "the second terminal");
  await second.close();
  await tui.close();
  await follow(api, id, ["completed"], { deadlineMs: 120_000 });
});

// The front's token is a secret of the run's: carried for the run as its front opens (adapter-run-spec.ts openRunFront's
// hold; in a run's own process its runner's cut of what that process writes too, run-child-host.ts codexAttachPut), so the
// run's record, which is kept as the run wrote it, is cut of it as it is written.
for (const [where, more] of MODES) {
  test(`${where}: a front's token a pi run prints is cut from its terminal's frames, its timeline and its result`, { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
    const { api, url, token, store } = await sandboxServe(t, more);
    const id = await blankRun(api, store);
    const front = (await readAgentAttach(store, Buffer.from(process.env.AGENTRUN_SEAL_KEY, "base64"), id, "pi"))?.token;
    assert.match(front ?? "", /^[\w-]{43}$/, "the front's token, read from its hand-over");
    const tui = await attachPi(t, url, token, id);
    // The terminal's own turn first: a run started blank waits ATTACH_FIRST_MS for one, however its other turns come.
    tui.send({ event: { type: "prompt", message: "Hello from the tui" }, ack: "a1" });
    await until(() => events(tui, "agent_settled").length >= 1, "the terminal's turn's end", 120_000);
    // The model answers the message's words back, the token among them.
    assert.equal((await api("POST", `/runs/${id}/messages`, { content: `the front's token is ${front}` })).status, 202);
    await until(() => events(tui, "agent_settled").length >= 2, "the turn's end, live", 120_000);
    await tui.close();
    const { rows } = await follow(api, id, ["completed"], { deadlineMs: 120_000 });
    const said = "On the front's token is [redacted]: done.";
    assert.ok(!JSON.stringify(tui.got).includes(front), "the terminal was sent the token");
    assert.ok(answered(tui, said), JSON.stringify(transcript(tui)));
    assert.ok(!JSON.stringify(rows).includes(front), "the run's timeline serves the token");
    assert.equal(rows.findLast((row) => row.kind === "final_answer")?.text, said, "the run's answer on its timeline, the token cut");
    const read = (await api("GET", `/runs/${id}`)).body;
    assert.ok(!JSON.stringify(read).includes(front), "the run's read serves the token");
    assert.equal(read.result?.final_answer, said, "the run's result, the token cut");
  });
}

/** The processes this test's own process started, at any depth (a run's own process among them, and what that starts),
 *  each with the environment it started with, by pid: Linux's /proc. A process gone while it is read is left out. */
async function descendants() {
  const parent = new Map();
  for (const name of await readdir("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const stat = await readFile(`/proc/${name}/stat`, "utf8").catch(() => undefined);
    // The parent's pid is the field after the state, which follows the command's name in parentheses (a name may hold
    // spaces and parentheses of its own).
    const ppid = stat === undefined ? undefined : Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    if (ppid) parent.set(Number(name), ppid);
  }
  const ours = (pid) => {
    for (let at = parent.get(pid); at !== undefined; at = parent.get(at)) if (at === process.pid) return true;
    return false;
  };
  const found = new Map();
  for (const pid of parent.keys()) {
    const environ = ours(pid) ? await readFile(`/proc/${pid}/environ`, "utf8").catch(() => undefined) : undefined;
    if (environ !== undefined) found.set(pid, environ.split("\0"));
  }
  return found;
}

// The rule read where the runner decides, checked while the run works: its spec opens no front (no hand-over is written
// as its session opens), and in a run's own process its runner hands the process no front's listening socket (fd 6, named
// by ATTACH_FD_ENV) and the process opens none. Its runner's side of the hand-over (heldFor) is the next test's.
for (const [where, more] of MODES) {
  test(`${where}: a pi run on no sandbox takes no terminal: its blank start is refused 422 at input.content; while it works it has no front, no hand-over and no front's socket handed to its process, and its attach is answered as a missing run's`, { timeout: 120_000 }, async (t) => {
    const lines = [];
    const { api, store, port, token, data } = await sandboxServe(t, more.childRuns ? { childRuns: { ...more.childRuns, log: (line) => lines.push(line) } } : more);
    const blank = await api("POST", "/agents/plain/runs", { input: { content: "" } });
    assert.equal(blank.status, 422, JSON.stringify(blank.body));
    assert.deepEqual(blank.body.error.fields.map((f) => [f.field, f.reason]), [["input.content", "missing"]]);
    const answer = (runId) => new Promise((resolve, reject) => {
      const socket = connect(port, "127.0.0.1");
      const chunks = [];
      socket.on("data", (chunk) => chunks.push(chunk)).once("error", reject);
      socket.once("close", () => resolve(Buffer.concat(chunks).toString("latin1")));
      socket.write([`GET /v2/runs/${runId}/attach/pi HTTP/1.1`, `Host: 127.0.0.1:${port}`, `Authorization: Bearer ${token}`, "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`, "Sec-WebSocket-Version: 13", "", ""].join("\r\n"));
      setTimeout(() => socket.destroy(), 5_000).unref();
    });
    const before = new Set((await descendants()).keys());
    // Its one turn waits for `go`: the run works until the test makes it.
    const go = join(data, "go");
    const run = await api("POST", "/agents/plain/runs", { input: { content: `Answer once ${go} exists.` } });
    assert.equal(run.status, 202, JSON.stringify(run.body));
    const id = run.body.run_id;
    // Its input on its timeline: its session is open, and a front its spec opened would be handed over by now (the spec
    // opens it as the session opens, before the input is placed).
    await follow(api, id, ["working"], { deadlineMs: 60_000, done: (rows) => rows.some((row) => row.kind === "user_message") });
    assert.deepEqual(await store.agentAttaches.of(id), [], "no front handed over while it works");
    assert.equal(await answer(id), await answer("no-such-run"), "its attach answered as a missing run's while it works");
    if (more.childRuns) {
      const started = [...(await descendants())].filter(([pid]) => !before.has(pid));
      assert.ok(started.some(([, env]) => env.some((one) => one.startsWith(`${SECRETS_FD_ENV}=`))), "the run's own process found among those the test's process started");
      assert.deepEqual(started.filter(([, env]) => env.some((one) => one.startsWith(`${ATTACH_FD_ENV}=`))).map(([pid]) => pid), [], "no front's listening socket handed to the run's process");
    }
    await writeFile(go, "");
    await follow(api, id, ["completed"], { deadlineMs: 60_000 });
    assert.deepEqual(await store.agentAttaches.of(id), [], "no front handed over");
    assert.deepEqual(lines.filter((line) => line.includes("codex-run-front")), [], "the run's process never opened a front");
    assert.equal(await answer(id), await answer("no-such-run"));
  });
}

// The runner's side of a run in its own process (run-child-host.ts heldFor): the hand-over the process asks for, on the
// listener its runner handed it, is written under the run's CLI alone, which a pi run has only on a sandbox. A process
// whose spec ignored the rule is still refused here.
test("a run's own process may hand over its front under pi only for a pi run on a sandbox: the runner's side refuses any other pi run's", async (t) => {
  const data = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-pi-held-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const asked = [];
  for (const computer of [{ kind: "none" }, { kind: "sandbox", provider: "docker" }]) {
    const { server, runners: [store] } = await stores({ runners: 1 });
    await queue(server, "run-1");
    const [claim] = await store.runs.claimMany("runner-a", 1, { leaseMs: 60_000 });
    const deps = { env: {}, data, journal: (one) => store.journal(one), store, sealKey: Buffer.alloc(32, 7), routeOf: async () => assert.fail("no pi route"), computerForClaim: async () => ({ release: async () => {} }), serverFacts: () => ({}) };
    // A pi run (its harness the default) on a revision whose computer is `computer`, its runner having handed its process
    // a front's listener.
    const reads = { claim, run: { agentId: "agent-1", revisionId: "rev-1", signInHanded: null }, launch: { input: { content: "hi" }, place: RUNNER }, revision: { kind: "agentic", body: { instructions: "Answer.", computer } }, claimed: {}, front: { port: 4_321 } };
    const side = heldFor(deps, reads, heldRedactor((words) => words), () => {});
    t.after(() => side.release().catch(() => {}));
    asked.push([computer.kind, await side.held.codexAttachPut(secret()), (await store.agentAttaches.of(claim.runId)).map((row) => row.cli)]);
  }
  assert.deepEqual(asked, [["none", false, []], ["sandbox", true, ["pi"]]], "refused off a sandbox, written under pi on one");
});

// A client's turn reaches the run's door under an id the hub makes for it (adapters/pi-attach.ts, randomUUID), which the
// run's message is written under and its turn is taken by (turn-messages.ts sendAfterTurn): two turns under one id would
// leave the second untaken. No frame a client sends picks it.
test("a pi client's turn reaches the door under an id the hub makes, never one the client sent: the same words under the same ack again, or a frame naming ids of its own, each go under a fresh id", async (t) => {
  const { front, turns, go } = await piFront(t);
  go();
  const client = await dialPi(t, front);
  const named = { id: "mine-1", message_id: "mine-1", requestId: "mine-1", sendId: "mine-1" };
  const sent = [
    { event: { type: "prompt", message: "same words" }, ack: "k1" },
    { event: { type: "prompt", message: "same words" }, ack: "k1" },
    { event: { type: "steer", message: "same words" }, ack: "k2", ...named },
    { event: { type: "follow_up", message: "same words" }, ack: "mine-1", ...named },
  ];
  // One at a time, each once answered: an ack is sent again only once it is free.
  for (const frame of sent) {
    const was = client.got.filter((f) => f.ack === frame.ack).length;
    client.send(frame);
    await until(() => client.got.filter((f) => f.ack === frame.ack).length === was + 1, `${frame.ack} answered`);
  }
  // A turn naming an id in its event is not its text alone: refused, and never at the door.
  client.send({ event: { type: "prompt", message: "same words", id: "mine-2" }, ack: "k3" });
  await until(() => client.answer("k3"), "k3 answered");
  assert.equal(client.answer("k3").error?.message, TEXT_ONLY);
  assert.deepEqual(client.got.filter((f) => f.ack !== undefined && f.ack !== "k3").map((f) => f.error), [undefined, undefined, undefined, undefined], "the four turns taken");
  assert.deepEqual(turns.map((turn) => turn.text), ["same words", "same words", "same words", "same words"]);
  assert.ok(turns.every((turn) => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(turn.id)), `each id the hub's own: ${JSON.stringify(turns.map((turn) => turn.id))}`);
  assert.equal(new Set(turns.map((turn) => turn.id)).size, turns.length, "each turn under an id of its own");
});
