// pi's terminal UI on a regular pi run whose computer is a sandbox (docs/pi-attach.md): one run, one session, as Codex's
// TUI on a Codex run and Claude Code's on a claude-agent run. The rule that only such a pi run takes a terminal (attach-
// clis.ts runAttachCliOf), read at each place that decides it; pi's screen (runner/pi-run-screen.ts) alone and on the
// run's front over pi's real hub; and the whole path on a server, its runner's pi adapter made with its attach point, the
// model the faux one.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { connect } from "node:net";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { MODEL, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { queue, STEADY_LEASE, stores } from "./runner-support.mjs";
import { streamingSandbox } from "./fixtures/streaming-sandbox.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";
import { RUN_ATTACH_CLIS, runAttachCliOf, runAttachHarnessOf } from "../dist/attach-clis.js";
import { putAgentAttach } from "../dist/agent-attach.js";
import { launchBody } from "../dist/run-launch.js";
import { callerProof } from "../dist/run-caller.js";
import { MAX_MESSAGE } from "../dist/routes/run-commands.js";
import { runFolder } from "../dist/workspace/index.js";
import { ATTACH_ASKED_MAX, startRunFront, WITHHELD_ANSWER } from "../dist/runner/codex-run-front.js";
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
  // The model answers once the test says so: a client attached first sees the turn live.
  let go;
  const going = new Promise((resolve) => (go = resolve));
  const scripted = scriptedOrigin(script);
  const createLoop = createAdapterLoop((_claim, run) => {
    const adapter = piAdapter({ run, redact: run.redact, model: MODEL, provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => "not-a-secret" }, fetch: async (url, init) => (await going, scripted(url, init)), price: () => 0, attach: true });
    return {
      adapter: { ...adapter, open: async (spec, io) => (await adapter.open(spec, io).then((one) => (opened(one), one))) },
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
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENT_MODEL: "openai/gpt-6.1-sol", OPENAI_API_KEY: CUT_KEY }, NAMES);
  let data;
  // The hold for clients past the last one's leave, shortened as the CLI spec's tests shorten it (adapters.ts codexStandIn).
  const server = await serve(t, { fauxDocker: true, computerForClaim: async (launch) => streamingSandbox(runFolder(data, launch.agentId, launch.runId)), envWith: { AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ attachGraceMs: 1_500 }) }, ...more });
  data = server.data;
  for (const [id, extra] of [["box", { computer: { kind: "sandbox", provider: "docker" } }], ["plain", { computer: { kind: "none" } }]]) {
    const made = await server.api("POST", "/agents", agent(id, extra));
    assert.equal(made.status, 201, JSON.stringify(made.body));
  }
  return server;
}

/** A client on the attach route of run `runId`, once the run's front is handed over. */
async function attachPi(t, url, token, runId) {
  for (const end = Date.now() + 60_000; ; await new Promise((r) => setTimeout(r, 250))) {
    const ws = new WebSocket(`${url.replace(/^http/, "ws")}/v2/runs/${runId}/attach/pi`, { headers: { authorization: `Bearer ${token}` }, handshakeTimeout: 60_000 });
    t.after(() => ws.terminate());
    const got = [];
    ws.on("message", (data) => got.push(JSON.parse(String(data))));
    const opened = await new Promise((resolve) => (ws.once("open", () => resolve(true)), ws.once("error", () => resolve(false)), ws.once("unexpected-response", () => resolve(false))));
    if (opened) {
      await until(() => got.some((f) => Array.isArray(f.history)), "its history first");
      return { ws, got, send: (frame) => ws.send(JSON.stringify(frame)), answer: (ack) => got.find((f) => f.ack === ack), close: async () => (ws.close(), await once(ws, "close")) };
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
    const run = await api("POST", "/agents/box/runs", { input: { content: "Hello there" } });
    assert.equal(run.status, 202, JSON.stringify(run.body));
    const id = run.body.run_id;
    await until(async () => (await store.agentAttaches.of(id)).some((row) => row.cli === "pi"), "the session's front handed over", 120_000);
    const tui = await attachPi(t, url, token, id);
    await until(() => answered(tui, "On Hello there: done."), "the run's first turn", 120_000);
    tui.send({ event: { type: "prompt", message: "Slowly, please." }, ack: "a1" });
    await until(() => transcript(tui).includes("user: Slowly, please."), "the slow turn going", 60_000);
    tui.send({ event: { type: "abort" }, ack: "a2" });
    await until(() => events(tui, "agent_settled").some((event) => event.aborted), "the stopped turn's end", 60_000);
    assert.deepEqual(tui.answer("a2"), { ack: "a2" });
    assert.ok(!transcript(tui).includes("assistant: Done slowly."));
    assert.ok(!["completed", "failed", "cancelled", "stopped"].includes((await api("GET", `/runs/${id}`)).body.status), "the run holds");
    tui.send({ event: { type: "prompt", message: "after the stop" }, ack: "a3" });
    await until(() => answered(tui, "On after the stop: done."), "the next turn", 120_000);
    await tui.close();
    const { rows } = await follow(api, id, ["completed"], { deadlineMs: 120_000 });
    assert.deepEqual(rows.filter((row) => row.kind === "user_message").map((row) => row.text), ["Hello there", "Slowly, please.", "after the stop"]);
  });
}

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

test("a pi run on no sandbox takes no terminal: its blank start is refused 422 at input.content, it opens no front, and its attach is answered as a missing run's", { timeout: 120_000 }, async (t) => {
  const { api, store, port, token } = await sandboxServe(t);
  const blank = await api("POST", "/agents/plain/runs", { input: { content: "" } });
  assert.equal(blank.status, 422, JSON.stringify(blank.body));
  assert.deepEqual(blank.body.error.fields.map((f) => [f.field, f.reason]), [["input.content", "missing"]]);
  const run = await api("POST", "/agents/plain/runs", { input: { content: "Say hi." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const id = run.body.run_id;
  await follow(api, id, ["completed"], { deadlineMs: 60_000 });
  assert.deepEqual(await store.agentAttaches.of(id), [], "no front handed over");
  const answer = (runId) => new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    const chunks = [];
    socket.on("data", (chunk) => chunks.push(chunk)).once("error", reject);
    socket.once("close", () => resolve(Buffer.concat(chunks).toString("latin1")));
    socket.write([`GET /v2/runs/${runId}/attach/pi HTTP/1.1`, `Host: 127.0.0.1:${port}`, `Authorization: Bearer ${token}`, "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`, "Sec-WebSocket-Version: 13", "", ""].join("\r\n"));
    setTimeout(() => socket.destroy(), 5_000).unref();
  });
  assert.equal(await answer(id), await answer("no-such-run"));
});
