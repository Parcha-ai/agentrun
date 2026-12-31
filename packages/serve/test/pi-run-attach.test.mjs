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
import { queue, release, runsOfLoops, STEADY_LEASE, stores } from "./runner-support.mjs";
import { meteredShell } from "./fixtures/metered-shell.mjs";
import { streamingSandbox } from "./fixtures/streaming-sandbox.mjs";
import { loseClaim, raw, releasedRunners } from "./store-target.mjs";
import { wakeAtPause } from "./goes-on-support.mjs";
import { notedRequests, REQUESTS_ENV } from "./fixtures/faux-requests.mjs";
import { agent, FAST_BEATS, follow, serve, withEnv } from "./support.mjs";
import { RUN_ATTACH_CLIS, runAttachCliOf, runAttachHarnessOf } from "../dist/attach-clis.js";
import { putAgentAttach, readAgentAttach } from "../dist/agent-attach.js";
import { launchBody } from "../dist/run-launch.js";
import { callerProof } from "../dist/run-caller.js";
import { MAX_MESSAGE } from "../dist/routes/run-commands.js";
import { localWorkspace, runFolder } from "../dist/workspace/index.js";
import { runHands } from "../dist/workspace/run-tools.js";
import { computerShell } from "../dist/runner/cli-run-spec.js";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { SECRETS_FD_ENV } from "../dist/secrets.js";
import { heldRedactor, secretRedactor } from "../dist/runner/redact.js";
import { heldFor } from "../dist/runner/run-child-host.js";
import { ATTACH_ASKED_MAX, ATTACH_FD_ENV, startRunFront, WITHHELD_ANSWER } from "../dist/runner/codex-run-front.js";
import { CLAUDE_FRAME_MAX, HISTORY_WITHHELD, screenClient } from "../dist/runner/claude-run-screen.js";
import { PI_SCREEN, PI_TURN_MAX, piFrameIn, piFrameOut, TOO_LONG } from "../dist/runner/pi-run-screen.js";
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

async function piFront(t, { shellBudget, shell, shellStop, check, wrote, input = "List the files.", inputOrigin, script = [{ say: "the key is hold-me" }], submit = async () => {}, interrupt = async () => {}, redactor = redact } = {}) {
  const { server, runners: [store] } = await stores({ runners: 1 });
  const runs = runsOfLoops();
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
      input, inputOrigin,
      runCap: { capUsd: () => undefined, modelOf: () => undefined },
      hooks: { beforeIntent: async () => {}, beforeResult: async () => {} },
      gate: () => "allow",
      attached: { held: () => holding, used: () => {} },
    };
  });
  const runner = startRunner({ store, createLoop: runs.of(createLoop), name: "runner-a", ...TIMING });
  t.after(async () => {
    holding = false;
    go();
    await runner.close();
    try {
      await runs.ended();
    } finally {
      await release({ server });
    }
  });
  const turns = [];
  const order = [];
  let stops = 0;
  const front = await startRunFront({
    session: await session,
    shellBudget, shell, shellStop,
    door: { check, wrote, submit: async (text, id, caller) => (turns.push({ text, id, caller }), submit(text, id, caller)), interrupt: async () => (stops += 1, order.push("stopped"), await interrupt()) },
    pressed: async () => void order.push("pressed"),
    listen: { bind: "127.0.0.1" },
    redact: redactor,
    screen: "pi",
  });
  t.after(() => front.close());
  return { front, turns, order, stops: () => stops, go };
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

for (const inputOrigin of [
  { kind: "trigger", source: "run", trigger_id: "wake-private", owner: false },
  { kind: "server", reason: "background_ended" },
  undefined,
]) test(`pi input from a ${inputOrigin?.kind ?? "person"} carries only its own origin kind live and on joining later`, async (t) => {
  const input = "this came from a trigger";
  const { front, go, turns } = await piFront(t, { input, inputOrigin });
  const first = await dialPi(t, front);
  go();
  await until(() => events(first, "agent_settled").length === 1, "the first turn");
  const later = await dialPi(t, front);
  const expected = { role: "user", content: input, ...(inputOrigin && { origin: inputOrigin.kind }) };
  for (const message of [events(first, "message_end")[0].message, later.got[0].history[0]]) {
    const { timestamp, ...rest } = message;
    assert.deepEqual(rest, expected);
  }
  first.send({ event: { type: "prompt", message: input, origin: "trigger" }, ack: "fake" });
  await until(() => first.answer("fake"), "the extra field refused");
  assert.equal(first.answer("fake").error.message, TEXT_ONLY);
  assert.deepEqual(turns, []);
});

test("a pi client's turn goes through the run's door as the person its attach named, answered under its ack; the run's events reach it redacted; Esc is the run's stop; every other command is refused in words", async (t) => {
  const { front, turns, order, stops, go } = await piFront(t);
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
  // Its turn runs: an Esc before that is the message's own (stop-right-after-a-message.test.mjs).
  front.begun(turns[0].id);
  client.send({ event: { type: "abort" }, ack: "a2" });
  await until(() => client.answer("a2"), "the stop answered");
  assert.equal(stops(), 1);
  assert.deepEqual(order, ["pressed", "stopped"], "the run's record hears of the Esc first");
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
  const server = await serve(t, { fauxDocker: true, computerForClaim: async (launch) => streamingSandbox(runFolder(data, launch.agentId, launch.runId)), envWith: { AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ attachGraceMs: 1_500 }) }, ...more, runnerTiming: { ...FAST_BEATS, commandPollMs: 50, ...more.runnerTiming } });
  data = server.data;
  for (const [id, extra] of [["box", { computer: { kind: "sandbox", provider: "docker" } }], ["plain", { computer: { kind: "none" } }], ["goer", { computer: { kind: "sandbox", provider: "docker" }, tools: ["wake"] }]]) {
    const made = await server.api("POST", "/agents", agent(id, extra));
    assert.equal(made.status, 201, JSON.stringify(made.body));
  }
  return server;
}

/** A client on the attach route of run `runId`, once the run's front is handed over. */
async function attachPi(t, url, token, runId, more = {}) {
  for (const end = Date.now() + 60_000; ; await new Promise((r) => setTimeout(r, 50))) {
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
async function blankRun(api, store, agentId = "box") {
  const run = await api("POST", `/agents/${agentId}/runs`, { input: { content: "" } });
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
    tui.send({ event: { type: "prompt", message: "Hello from the tui" }, ack: "a1", origin: "server" });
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
    for (const message of [events(tui, "message_end")[0].message, second.got[0].history[0], events(tui, "message_end").at(-2).message]) {
      assert.equal(message.role, "user");
      assert.ok(!Object.hasOwn(message, "origin"), "terminal and API messages have no origin field");
    }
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
    const { api, id } = await watcherLeft(t, { more, bounds: { attachGraceMs: 1_500 }, seconds: 4 });
    const { rows } = await follow(api, id, ["completed"], { deadlineMs: 120_000 });
    assert.equal(answers(rows).at(-1), "Saw it end.", JSON.stringify(rows.map((row) => [row.kind, row.text])));
    assert.deepEqual(rows.filter((row) => row.kind === "user_message").map((row) => row.text), ["Start a watcher of 4 seconds."], "the word of its end is never the person's");
  });
}

test("a background command holds a pi run no longer than its bound once the terminal left", { timeout: 180_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
  const { api, id } = await watcherLeft(t, { more: {}, bounds: { attachGraceMs: 500, attachBackgroundMs: 3_000 }, seconds: 600 });
  const { rows } = await follow(api, id, ["completed"], { deadlineMs: 60_000 });
  assert.equal(answers(rows).at(-1), "Started.");
});

// A held run with nothing to do pauses (idle-pause.ts): its claim is released, and a message wakes it, or a terminal that
// asks to. IDLE: the bound these rows shorten it to.
const IDLE = 1_500;
// A grace shorter than that: a terminal that leaves ends the run, never pauses it.
const PAUSE_BOUNDS = { attachIdleMs: IDLE, attachGraceMs: 1_000 };
const WAKE = { "agentrun-wake": "1" };
const read = async (api, id) => (await api("GET", `/runs/${id}`)).body;
const paused = (api, id) => until(async () => { const run = await read(api, id); return run.idle_paused === true && run.claim === null; }, "paused idle, its claim released", 120_000);

/** A sandbox pi run with its terminal attached, the run's first turn `words`, answered. */
async function idleRun(t, { more = {}, words = "first words" } = {}) {
  const served = await sandboxServe(t, { ...more, envWith: { AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify(PAUSE_BOUNDS) } });
  const id = await blankRun(served.api, served.store);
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

// An agent whose output schema no answer here meets: a turn read again after a pause is never asked for more either.
const SCHEMA = { type: "object", required: ["done"], properties: { done: { type: "boolean" } } };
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
      await until(() => events(tui, "agent_settled").length >= 1, "the first turn settled", 60_000);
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
  const go = join(data, "go");
  const words = `Take your time, and mark ${out} as you start, until ${go}.`;
  assert.equal((await api("POST", `/runs/${id}/messages`, { content: words })).status, 202);
  await until(() => existsSync(out), "the woken turn's request", 60_000);
  const { epoch } = await store.runs.get(id);
  await loseClaim(data, id);
  await until(async () => (await store.runs.get(id)).epoch > epoch + 1, "claimed again", 60_000);
  await writeFile(go, "");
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
  const go = join(data, "go");
  const words = `Take your time, and mark ${out} as you start, until ${go}.`;
  tui.send({ event: { type: "prompt", message: words }, ack: "a1" });
  await until(() => existsSync(out), "the turn's request", 60_000);
  const { epoch } = await store.runs.get(id);
  await loseClaim(data, id);
  await until(async () => (await store.runs.get(id)).epoch > epoch + 1, "claimed again", 60_000);
  const again = await attachPi(t, url, token, id);
  await writeFile(go, "");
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
  await until(async () => (await store.agentAttaches.of(id)).some((row) => row.cli === "pi"), "the session's front handed over", 120_000);
  const tui = await attachPi(t, url, token, id);
  const lists = (client) => client.got.flatMap((f) => (f.message?.type === "background" ? [f.message.tasks.map((task) => task.description)] : []));
  tui.send({ event: { type: "prompt", message: "Start a watcher of 6 seconds." }, ack: "a1" });
  await until(() => answered(tui, "Started."), "the command started", 120_000);
  await until(() => lists(tui).length === 1, "the command in the list", 30_000);
  assert.deepEqual(lists(tui), [["sleep 6"]], "none at its join, then the one started");
  const late = await attachPi(t, url, token, id);
  await until(() => lists(late).length > 0, "a new terminal's list", 30_000);
  assert.deepEqual(lists(late), [["sleep 6"]], "sent after its history");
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


test("pi screen: live clear drops held-back tail and is forwarded only after a piece of that id was sent; malformed clears dropped; without held no pieces go", () => {
  const sent = [];
  let hub;
  const session = { attach: (client) => ((hub = client), { receive() {}, close() {} }) };
  const words = "some words of an answer ".repeat(20);
  const redactor = secretRedactor(["hold-me-secret"]);
  screenClient({
    rules: PI_SCREEN,
    session,
    door: { submit: async () => {}, interrupt: async () => {} },
    redact: redactor,
    held: () => ["hold-me-secret"],
    sendMax: 1 << 20,
    over: () => {},
    askedMax: 8,
    withheld: WITHHELD_ANSWER,
    send: (text) => (sent.push(JSON.parse(text)), true),
    used: () => {},
  });

  // Short piece held back completely: clear drops held tail and emits nothing since nothing was sent for m-0.
  hub.send({ live: { id: "m-0", at: 0, text: "short tail" } });
  hub.send({ live: { id: "m-0", clear: true } });
  assert.deepEqual(sent, [], "no clear emitted when no piece was sent");

  // Long piece emits text, then clear emits { live: { id, clear: true } } and drops the tail.
  hub.send({ live: { id: "m-1", at: 0, text: `${words}trailing-tail` } });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].live.id, "m-1");
  assert.equal(sent[0].live.text.includes("trailing-tail"), false);
  hub.send({ live: { id: "m-1", clear: true } });
  assert.deepEqual(sent[1], { live: { id: "m-1", clear: true } });
  // Duplicate clear or malformed clear is dropped.
  for (const bad of [{ id: "m-1", clear: true }, { id: "m 1", clear: true }, { id: "m-2", clear: "yes" }]) hub.send({ live: bad });
  assert.equal(sent.length, 2);

  // Without held, screen sends no live pieces.
  const plainSent = [];
  let plainHub;
  screenClient({
    rules: PI_SCREEN,
    session: { attach: (client) => ((plainHub = client), { receive() {}, close() {} }) },
    door: { submit: async () => {}, interrupt: async () => {} },
    redact: redactor,
    sendMax: 1 << 20,
    over: () => {},
    askedMax: 8,
    withheld: WITHHELD_ANSWER,
    send: (text) => (plainSent.push(JSON.parse(text)), true),
    used: () => {},
  });
  plainHub.send({ live: { id: "m-3", at: 0, text: words } });
  plainHub.send({ live: { id: "m-3", clear: true } });
  assert.deepEqual(plainSent, []);
});

/** Builds an Anthropic SSE Response whose events are pushed on demand so tests control exact streaming timing. */
function streamedSse(drive) {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      const push = (event) => controller.enqueue(enc.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
      const close = () => controller.close();
      Promise.resolve(drive({ push, close })).catch((err) => controller.error(err));
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

test("pi front streams live assistant text ahead of message_end for present clients, redacts whole/split held secrets and incomplete PEM blocks, excludes thinking/tool input, and handles late joiner and tool call", { timeout: 60_000 }, async (t) => {
  const heldWhole = secret();
  const heldSplit = secret();
  const redactor = secretRedactor([heldWhole, heldSplit]);
  const pad = "streamed words before the end ".repeat(14);
  let releaseMid;
  const midGate = new Promise((resolve) => (releaseMid = resolve));
  let releasePem;
  const pemGate = new Promise((resolve) => (releasePem = resolve));
  let pemSent;
  const pemReady = new Promise((resolve) => (pemSent = resolve));

  let step = 0;
  const fetch = async (_url, init = {}) => {
    const body = JSON.parse(String(init.body ?? "{}"));
    const turn = step++;
    const start = { type: "message_start", message: { id: `msg_${turn}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 1 } } };
    if (turn === 0) {
      return streamedSse(async ({ push, close }) => {
        push(start);
        // Thinking block: never streamed.
        push({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } });
        push({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hidden-thinking-chain" } });
        push({ type: "content_block_stop", index: 0 });
        // Text block with whole secret, split secret across updates, and an incomplete PEM block.
        push({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } });
        push({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: `${pad}whole=${heldWhole} ${pad}split=${heldSplit.slice(0, 14)}` } });
        await midGate;
        // Spelled from parts: the source export refuses a line that writes a private key's header out.
        const pemLabel = ["PRIVATE", "KEY"].join(" ");
        push({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: `${heldSplit.slice(14)} ${pad}-----BEGIN ${pemLabel}-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw` } });
        await new Promise((r) => setTimeout(r, 250));
        pemSent();
        await pemGate;
        push({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: `\n-----END ${pemLabel}-----\n${pad}after pem` } });
        push({ type: "content_block_stop", index: 1 });
        // Tool call block: input never streamed.
        push({ type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_0_2", name: "echo", input: {} } });
        push({ type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: JSON.stringify({ note: "tool-input-secret" }) } });
        push({ type: "content_block_stop", index: 2 });
        push({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 40 } });
        push({ type: "message_stop" });
        close();
      });
    }
    return streamedSse(async ({ push, close }) => {
      push(start);
      push({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      push({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `${pad}second turn reply.` } });
      await new Promise((r) => setTimeout(r, 250));
      push({ type: "content_block_stop", index: 0 });
      push({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 20 } });
      push({ type: "message_stop" });
      close();
    });
  };

  const { server, runners: [store] } = await stores({ runners: 1 });
  const runs = runsOfLoops();
  await queue(server, "run-1");
  let holding = true;
  let opened;
  const session = new Promise((resolve) => (opened = resolve));
  let go;
  const going = new Promise((resolve) => (go = resolve));
  const echoTool = { name: "echo", description: "Echo.", inputSchema: { type: "object", properties: { note: { type: "string" } } }, replay: "never", call: async (args) => ({ text: `echoed:${args.note}` }) };
  const createLoop = createAdapterLoop((_claim, run) => {
    const adapter = piAdapter({ run, redact: run.redact, model: MODEL, provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => "not-a-secret" }, fetch, price: () => 0, attach: true });
    return {
      adapter: { ...adapter, open: async (spec, io) => { const one = await adapter.open(spec, io); opened(one); await going; return one; } },
      session: { key: "root", label: "root", system: ["Follow."], tools: [echoTool], context: "fresh" },
      input: "Stream please.",
      runCap: { capUsd: () => undefined, modelOf: () => undefined },
      hooks: { beforeIntent: async () => {}, beforeResult: async () => {} },
      gate: () => "allow",
      attached: { held: () => holding, used: () => {} },
    };
  });
  const runner = startRunner({ store, createLoop: runs.of(createLoop), name: "runner-a", ...TIMING });
  t.after(async () => {
    holding = false;
    go();
    await runner.close();
    try {
      await runs.ended();
    } finally {
      await release({ server });
    }
  });
  const front = await startRunFront({
    session: await session,
    door: { submit: async () => {}, interrupt: async () => {} },
    listen: { bind: "127.0.0.1" },
    redact: redactor,
    held: () => [heldWhole, heldSplit],
    screen: "pi",
  });
  t.after(() => front.close());

  const first = await dialPi(t, front);
  const second = await dialPi(t, front);
  go();

  // Wait until both present clients receive live pieces from turn 0 BEFORE message_end.
  await until(() => first.got.some((f) => f.live?.text) && second.got.some((f) => f.live?.text), "live pieces for both present clients");
  assert.equal(first.got.some((f) => f.message?.type === "message_end" && f.message.message?.role === "assistant"), false, "pieces arrive ahead of message_end");

  // Join a late client mid-stream, halfway through the split secret: it is sent turn 0's text so far, screened.
  const late = await dialPi(t, front);
  releaseMid();
  await pemReady;

  // While PEM block is still being written, nothing from the PEM block may appear in any live frame.
  const liveBeforePemClose = first.got.filter((f) => f.live?.text).map((f) => f.live.text).join("");
  assert.equal(liveBeforePemClose.includes("BEGIN PRIVATE KEY"), false, "incomplete PEM block held back");
  assert.equal(liveBeforePemClose.includes("MIIEvQIB"), false, "incomplete PEM body held back");

  releasePem();
  await until(() => first.got.some((f) => f.message?.type === "agent_settled") && late.got.some((f) => f.message?.type === "agent_settled"), "both turns settled");

  // Check secret redaction and exclusions across EVERY frame sent to EVERY client.
  for (const [label, client] of [["first", first], ["second", second], ["late", late]]) {
    const wire = JSON.stringify(client.got);
    assert.equal(wire.includes(heldWhole.slice(0, 8)), false, `${label}: whole secret never leaked`);
    assert.equal(wire.includes(heldSplit.slice(0, 8)), false, `${label}: split secret never leaked`);
    assert.equal(wire.includes(heldSplit.slice(14, 22)), false, `${label}: split secret second half never leaked`);
    const liveWire = JSON.stringify(client.got.filter((f) => f.live));
    assert.equal(liveWire.includes("hidden-thinking-chain"), false, `${label}: thinking never in live`);
    assert.equal(liveWire.includes("tool-input-secret"), false, `${label}: tool input never in live`);
  }

  // All three got live pieces for BOTH answers; late's of turn 0 from the block's beginning.
  const firstIds = [...new Set(first.got.filter((f) => f.live?.text).map((f) => f.live.id))];
  const secondIds = [...new Set(second.got.filter((f) => f.live?.text).map((f) => f.live.id))];
  const lateIds = [...new Set(late.got.filter((f) => f.live?.text).map((f) => f.live.id))];
  assert.equal(firstIds.length, 2, `first saw both streamed turns: ${JSON.stringify(firstIds)}`);
  assert.deepEqual(secondIds, firstIds, "second saw the same two streamed turns");
  assert.deepEqual(lateIds, firstIds, "the late joiner saw both streamed turns");
  const lateTurn0 = late.got.filter((f) => f.live?.id === firstIds[0] && f.live.text).map((f) => f.live.text).join("");
  assert.ok(lateTurn0.startsWith(`${pad}whole=[redacted] `), "from the block's beginning, its held value covered");
  assert.ok(lateTurn0.includes("split=[redacted] "), "the value the join fell in is covered");
  const turn0Live = first.got.filter((f) => f.live?.id === firstIds[0] && f.live.text).map((f) => f.live.text).join("");
  assert.ok(turn0Live.includes("[redacted]"), "redacted marker appeared in live text");
});

test("pi front: abort mid-stream drops held-back tail and sends no live pieces after abort", { timeout: 60_000 }, async (t) => {
  const pad = "streaming before abort ".repeat(18);
  const fetch = async (_url, init = {}) => {
    const body = JSON.parse(String(init.body ?? "{}"));
    return streamedSse(async ({ push, close }) => {
      push({ type: "message_start", message: { id: "msg_abort", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 1 } } });
      push({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      push({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `${pad}HELD_TAIL_NEVER_SENT` } });
      await new Promise((resolve) => init.signal?.addEventListener("abort", resolve, { once: true }));
      close();
    });
  };
  const { server, runners: [store] } = await stores({ runners: 1 });
  const runs = runsOfLoops();
  await queue(server, "run-1");
  let holding = true;
  let opened;
  const session = new Promise((resolve) => (opened = resolve));
  let go;
  const going = new Promise((resolve) => (go = resolve));
  let interruptRun;
  const createLoop = createAdapterLoop((_claim, run) => {
    const adapter = piAdapter({ run, redact: run.redact, model: MODEL, provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => "not-a-secret" }, fetch, price: () => 0, attach: true });
    return {
      adapter: { ...adapter, open: async (spec, io) => { const one = await adapter.open(spec, io); interruptRun = () => one.interrupt(); opened(one); await going; return one; } },
      session: { key: "root", label: "root", system: ["Follow."], tools: [], context: "fresh" },
      input: "Keep talking.",
      runCap: { capUsd: () => undefined, modelOf: () => undefined },
      hooks: { beforeIntent: async () => {}, beforeResult: async () => {} },
      gate: () => "allow",
      attached: { held: () => holding, used: () => {} },
    };
  });
  const runner = startRunner({ store, createLoop: runs.of(createLoop), name: "runner-a", ...TIMING });
  t.after(async () => {
    holding = false;
    go();
    await runner.close();
    try {
      await runs.ended();
    } finally {
      await release({ server });
    }
  });
  const front = await startRunFront({
    session: await session,
    door: { submit: async () => {}, interrupt: async () => { await interruptRun?.(); return true; } },
    listen: { bind: "127.0.0.1" },
    redact: (s) => s,
    held: () => ["hold-me"],
    screen: "pi",
  });
  t.after(() => front.close());

  const client = await dialPi(t, front);
  go();
  await until(() => client.got.some((f) => f.live?.text), "initial live piece");
  const liveBefore = client.got.filter((f) => f.live?.text).map((f) => f.live.text).join("");
  assert.equal(liveBefore.includes("HELD_TAIL_NEVER_SENT"), false, "tail held back before abort");

  client.send({ event: { type: "abort" }, ack: "stop-1" });
  await until(() => client.got.some((f) => f.message?.type === "agent_settled"), "settled after abort");
  await new Promise((r) => setTimeout(r, 200));

  const settledIdx = client.got.findIndex((f) => f.message?.type === "agent_settled");
  assert.equal(client.got.slice(settledIdx + 1).some((f) => f.live), false, "no live piece after agent_settled");
  const allLive = client.got.filter((f) => f.live?.text).map((f) => f.live.text).join("");
  assert.equal(allLive.includes("HELD_TAIL_NEVER_SENT"), false, "held tail never flushed as live piece on abort");
});

for (const [stopped, lost] of [[false, false], [true, false], [true, true]]) test(`a pi run paused idle after ${stopped ? `an Esc${lost ? " whose runner was lost" : ""}: its own wake waits for the person's next turn, and comes once after it` : "a turn that completed: its own wake opens it, one turn"}`, { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
  const file = join(mkdtempSync(join(tmpdir(), "pi-wakes-")), "requests");
  t.after(() => rmSync(join(file, ".."), { recursive: true, force: true }));
  withEnv(t, { AGENTRUN_RUN_WAKES: "1", [REQUESTS_ENV]: file });
  const served = await sandboxServe(t, { childRuns: {}, faux: new URL("./fixtures/faux-wake.mjs", import.meta.url).pathname, envWith: { AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify(lost ? { attachIdleMs: IDLE } : PAUSE_BOUNDS) } });
  await releasedRunners(served);
  const id = await blankRun(served.api, served.store, "goer");
  const tui = await attachPi(t, served.url, served.token, id);
  tui.send({ event: { type: "prompt", message: `Calls ${JSON.stringify([["wake", { action: "set", reason: "Look again.", in_s: 36_000 }]])}` }, ack: "a1" });
  await until(() => answered(tui, "Asleep."), "the turn that sets it", 120_000);
  if (stopped) {
    tui.send({ event: { type: "prompt", message: "Slowly, please." }, ack: "a2" });
    await until(() => transcript(tui).includes("user: Slowly, please."), "the slow turn", 60_000);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    tui.send({ event: { type: "abort" }, ack: "a3" });
    await until(() => tui.got.some((frame) => frame.ack === "a3"), "the Esc taken", 30_000);
    if (lost) {
      await until(async () => (await read(served.api, id)).state === "idle", "the turn over", 30_000);
      await loseClaim(served.data, id);
    }
  }
  await paused(served.api, id);
  const comes = async () => void (await attachPi(t, served.url, served.token, id, WAKE));
  const comesAndStopsATurn = async () => {
    const again = await attachPi(t, served.url, served.token, id, WAKE);
    const before = notedRequests(file).length;
    again.send({ event: { type: "prompt", message: "Slowly, please." }, ack: "b1" });
    await until(() => notedRequests(file).length > before, "the turn's request", 60_000);
    again.send({ event: { type: "abort" }, ack: "b2" });
    await until(() => again.got.some((frame) => frame.ack === "b2"), "the Esc taken", 30_000);
    return 1;
  };
  const comesAndIsLost = async () => {
    await comes();
    await loseClaim(served.data, id);
  };
  await wakeAtPause(served, { run: id, agentId: "goer", asked: () => notedRequests(file).length, paused: () => paused(served.api, id), opens: !stopped, back: stopped ? [comes, comesAndStopsATurn, comesAndIsLost] : [comes] });
});

const shellModel = new URL("./fixtures/faux-shell.mjs", import.meta.url).pathname;
const bang = (id, command = "pwd") => ({ event: { type: "user_shell", id, command }, ack: id });
const piShell = (run) => ({ cwd: "/workspace", maxMs: 600_000, admit: async () => ({ release() {} }), run });
const bashMessages = (client) => events(client, "message_end").map((e) => e.message).filter((m) => m.role === "bashExecution");

test("Pi checks the caller each time, cuts output, and refuses changed text and revoked access", async (t) => {
  const seen = [], wrote = [], ran = [];
  const caller = "token:t1/user:reader";
  const proof = callerProof(Buffer.alloc(32, 9), "run-1", caller);
  let writable = true;
  const { front, go, turns } = await piFront(t, {
    check: async (text, who) => {
      seen.push(who);
      if (!writable) throw new Error("write access withdrawn");
      return redact(text);
    },
    wrote: async (who) => void wrote.push(who),
    shell: piShell(async (text, { timeoutMs }) => (ran.push([text, timeoutMs]), { output: "ok hold-me", exitCode: 2, timedOut: false })),
  });
  go();
  const first = await dialPi(t, front, { "agentrun-caller": caller, "agentrun-caller-proof": proof });
  const second = await dialPi(t, front);
  first.send(bang("one"));
  await until(() => first.answer("one"), "command");
  assert.deepEqual(first.answer("one"), { ack: "one" });
  await until(() => bashMessages(second).length, "second terminal");
  first.send(bang("two", "echo hold-me"));
  await until(() => first.answer("two"), "changed command");
  assert.match(first.answer("two").error.message, /not run/);
  writable = false;
  first.send(bang("three"));
  await until(() => first.answer("three"), "revoked");
  assert.match(first.answer("three").error.message, /withdrawn/);
  assert.deepEqual(seen, Array(3).fill({ caller, proof }));
  assert.deepEqual(wrote, [{ caller, proof }]);
  assert.deepEqual(ran, [["pwd", 600_000]]);
  assert.deepEqual(turns, []);
  const late = await dialPi(t, front);
  assert.doesNotMatch(JSON.stringify([first.got, second.got, late.got]), /hold-me/);
  assert.equal(bashMessages(second).length, 1);
  assert.equal(bashMessages(second)[0].output, "ok [redacted]");
  assert.deepEqual(late.got[0].history.filter((m) => m.role === "bashExecution"), bashMessages(second));
});

test("Pi runs four commands and stops only the named one, even on a repeated stop", async (t) => {
  const pending = new Map(), stopped = [];
  const { front, go, stops } = await piFront(t, { check: async (text) => text, shell: piShell((command, { signal }) => new Promise((resolve, reject) => {
    pending.set(command, () => resolve({ exitCode: 0, output: command, timedOut: false }));
    signal.addEventListener("abort", () => (stopped.push(command), reject(signal.reason)));
  })) });
  go();
  const one = await dialPi(t, front);
  for (const id of ["a", "b", "c", "d", "e"]) one.send(bang(id, id));
  await until(() => one.answer("e"), "fifth refused");
  assert.match(one.answer("e").error.message, /at most 4/);
  await until(() => pending.size === 4, "four executions");
  assert.equal(front.busy(), true);
  const other = await dialPi(t, front);
  other.send({ event: { type: "abort_shell", id: "a" }, ack: "foreign" });
  await until(() => other.answer("foreign"), "foreign stop");
  assert.deepEqual(stopped, []);
  one.send({ event: { type: "abort_shell", id: "b" }, ack: "stop" });
  await until(() => one.answer("b"), "interruption");
  one.send({ event: { type: "abort_shell", id: "b" }, ack: "late" });
  await until(() => one.answer("late"), "stale stop");
  assert.deepEqual(stopped, ["b"]);
  assert.equal(stops(), 0);
  await until(() => bashMessages(one).length === 1, "stopped command");
  assert.equal(bashMessages(one).find((m) => m.command === "b").output, "[interrupted: the command was stopped in the box]\n");
  one.ws.close();
  await until(() => one.ws.readyState === WebSocket.CLOSED, "terminal left");
  for (const finish of pending.values()) finish();
  await until(() => bashMessages(other).length === 4, "all records");
  assert.deepEqual(stopped, ["b"], "leaving does not stop running commands");
});

test("Pi refuses a command without a computer and starts no turn", async (t) => {
  const { front, go, turns } = await piFront(t);
  go();
  const one = await dialPi(t, front);
  one.send(bang("one"));
  await until(() => one.answer("one"), "refusal");
  assert.match(one.answer("one").error.message, /no computer/);
  assert.deepEqual(turns, []);
  assert.deepEqual(bashMessages(one), []);
});

for (const permission of ["missing", "deny", "ask", "allow"]) test("Pi sandbox shell through the attach route with bash " + permission, async (t) => {
  const { api, store, url, token, data } = await sandboxServe(t, { faux: shellModel });
  const definition = agent("shell", { computer: { kind: "sandbox", provider: "docker" }, tools: permission === "missing" ? [] : ["bash"],
    ...(permission === "deny" || permission === "ask" ? { tool_settings: { bash: { permission } } } : {}) });
  const created = await api("POST", "/agents", definition);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = await blankRun(api, store, "shell");
  const one = await attachPi(t, url, token, id);
  const folder = runFolder(data, "shell", id);
  await writeFile(join(folder, "input.txt"), "visible\n" + CUT_KEY);
  one.send(bang("cmd", "touch ran && cat input.txt"));
  await until(() => one.answer("cmd"), "command answer");
  if (permission === "allow") {
    assert.deepEqual(one.answer("cmd"), { ack: "cmd" });
    await until(() => bashMessages(one).length, "result");
    assert.match(bashMessages(one)[0].output, /visible/);
    assert.ok(!JSON.stringify(one.got).includes(CUT_KEY));
    assert.equal(existsSync(join(folder, "ran")), true);
    const rows = (await api("GET", "/runs/" + id + "/timeline")).body.rows;
    assert.deepEqual(rows.filter((r) => r.source === "user_shell").map((r) => r.kind), ["tool_use", "tool_result"]);
    assert.ok(!JSON.stringify(rows).includes(CUT_KEY));
    assert.deepEqual(events(one, "agent_start"), []);
    await modelSees(one, "visible");
  } else {
    assert.match(one.answer("cmd").error.message, permission === "missing" ? /no computer/ : /not run/);
    assert.equal(existsSync(join(folder, "ran")), false);
    assert.deepEqual(bashMessages(one), []);
  }
  await one.close();
});

test("Pi shell on a metered sandbox at rest until disconnect", async (t) => {
  const metered = meteredShell();
  let claim;
  const { api, store, url, token, data } = await sandboxServe(t, { computerForClaim: (...args) => claim(...args) });
  claim = metered.at(data);
  const made = await api("POST", "/agents", agent("paid", { computer: { kind: "sandbox", provider: "docker" }, tools: ["bash"] }));
  assert.equal(made.status, 201);
  const run = await api("POST", "/agents/paid/runs", { input: { content: "" }, max_cost_usd: 20 });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const id = run.body.run_id;
  const one = await attachPi(t, url, token, id);
  one.send(bang("measured", "echo measured"));
  await until(() => one.answer("measured"), "command");
  assert.deepEqual(one.answer("measured"), { ack: "measured" });
  await until(() => bashMessages(one).length, "entry");
  assert.equal(bashMessages(one)[0].output, "measured\n");
  await one.close();
  await metered.settled(store, id);
});

async function modelSees(client, expected) {
  client.send({ event: { type: "prompt", message: "report now" }, ack: "next" });
  await until(() => events(client, "message_end").some((e) => e.message.role === "assistant"), "model reply");
  const message = events(client, "message_end").find((e) => e.message.role === "assistant").message;
  assert.equal(message.content.map((part) => part.text).join(""), "1 records, " + expected + ", before");
}

test("Pi shell checks text once and the claim signal kills the sandbox process", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "shell-"));
  const box = streamingSandbox(folder);
  t.after(async () => { await box.release(); rmSync(folder, { recursive: true, force: true }); });
  const { hands, cwd } = await runHands(localWorkspace(folder), box.computer, { mode: 1, context: ctx });
  const shell = computerShell(hands, cwd, async () => ({ release() {} }), redact, () => []);
  const stopped = new AbortController();
  const checks = [];
  const { front, go } = await piFront(t, {
    shell, shellStop: stopped.signal, check: async (text) => (checks.push(text), text),
  });
  go();
  const one = await dialPi(t, front);
  const command = "echo $$ > pid && exec sleep 60";
  one.send(bang("running", command));
  await until(() => existsSync(join(folder, "pid")), "sandbox process");
  const pid = Number(await readFile(join(folder, "pid"), "utf8"));
  assert.ok(pid > 1);
  await new Promise((resolve) => setTimeout(resolve, 2300));
  process.kill(pid, 0);
  stopped.abort();
  await until(() => one.answer("running") && bashMessages(one).length, "command ended");
  assert.match(bashMessages(one)[0].output, /interrupted/);
  await until(() => {
    try { process.kill(pid, 0); return false; }
    catch (error) { return error.code === "ESRCH"; }
  }, "process gone before the sandbox is released", 5_000);
  one.send(bang("blocked", "touch blocked"));
  await until(() => one.answer("blocked"), "next command refused");
  assert.match(one.answer("blocked").error.message, /stopped/);
  assert.equal(existsSync(join(folder, "blocked")), false);
  assert.deepEqual(checks, [command]);
});

for (const kind of ["paired", "outlives"]) test("Pi shell refuses a personal or kept computer: " + kind, async (t) => {
  const { api, url, token, data, store } = await sandboxServe(t, {
    computerForClaim: async (launch) => ({ ...streamingSandbox(runFolder(data, launch.agentId, launch.runId)), [kind]: true }),
  });
  const id = await shellRun(api, store);
  const one = await attachPi(t, url, token, id);
  one.send(bang("test", "touch ran"));
  await until(() => one.answer("test"), "refused");
  assert.match(one.answer("test").error.message, /personal computers.*kept/);
  assert.equal(existsSync(join(runFolder(data, "shell", id), "ran")), false);
  await one.close();
});

async function shellRun(api, store) {
  const made = await api("POST", "/agents", agent("shell", { computer: { kind: "sandbox", provider: "docker" }, tools: ["bash"] }));
  assert.equal(made.status, 201);
  return blankRun(api, store, "shell");
}

for (const queued of [false, true]) test("Pi shell on another claim " + (queued ? "keeps a write queued before Esc" : "reports interruption without repeating the command"), async (t) => {
  const { api, store, url, token, data } = await sandboxServe(t, { faux: shellModel, ...(queued ? { childRuns: {} } : {}) });
  const id = await shellRun(api, store);
  const one = await attachPi(t, url, token, id);
  const marker = join(runFolder(data, "shell", id), "count");
  if (queued) {
    one.send({ event: { type: "prompt", message: "wait here" }, ack: "wait" });
    await until(() => events(one, "agent_start").length, "turn started");
    one.send(bang("test", "echo visible"));
    await until(() => one.answer("test"), "shell result");
    assert.deepEqual(one.answer("test"), { ack: "test" });
    assert.deepEqual(bashMessages(one), [], "held behind the open turn");
    one.send({ event: { type: "abort" }, ack: "stop" });
    await until(() => events(one, "agent_settled").length, "turn ended");
  } else {
    one.send(bang("test", "echo once >> count && sleep 30"));
    await until(() => existsSync(marker) || one.answer("test"), "command began");
    assert.equal(existsSync(marker), true);
  }
  const { epoch } = await store.runs.get(id);
  await loseClaim(data, id);
  await until(async () => (await store.runs.get(id)).epoch > epoch + 1, "claimed again", 60_000);
  const again = await attachPi(t, url, token, id);
  await modelSees(again, queued ? "visible" : "interrupted");
  const messages = [...again.got[0].history, ...bashMessages(again)].filter((m) => m.role === "bashExecution");
  assert.equal(messages.length, 1);
  assert.match(messages[0].output, queued ? /visible/ : /interrupted/);
  const rows = (await api("GET", "/runs/" + id + "/timeline")).body.rows.filter((r) => r.source === "user_shell");
  assert.deepEqual(rows.map((r) => r.kind), ["tool_use", "tool_result"]);
  if (!queued) {
    assert.match(JSON.stringify(rows[1]), /interrupted/);
    assert.equal(await readFile(marker, "utf8"), "once\n");
  }
  await again.close();
});

// Open a new adapter and registry against the same durable storage for each claim.
async function openShellSession(journal, prepare) {
  let models = createModels();
  const registry = createRegistry();
  const harness = await Harness.open(journal, { registry, models: () => models }, ctx);
  const run = { harness, registry, setModels(next) { models = next; } };
  const adapter = piAdapter({ run, redact: heldRedactor(redact), model: MODEL, attach: true,
    provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => "not-a-secret" } });
  await prepare?.(harness);
  const session = await adapter.open({ key: "root", label: "root", system: [], tools: [], context: "fresh" },
    { signal: new AbortController().signal, models: {}, onEvent() {} });
  return { session, close: async () => { await session.close(); await harness.close(ctx); } };
}

test("Pi shell recovery opens a long conversation without paging through its entries", async (t) => {
  let pages = 0;
  const opened = await openShellSession(new MemoryStorage(), async (harness) => {
    const root = await harness.root(ctx);
    await root.commit(async (tx) => {
      const input = await tx.appendEntry(root.id, { kind: "pi.user", data: {} });
      const answer = await tx.appendEntry(root.id, { kind: "pi.assistant", data: {} });
      await tx.createSubmission({ conversationId: root.id, requestId: "agentrun:input", type: "input", status: "done", entry: input.id, answer: answer.id });
      for (let i = 0; i < 512; i++) await tx.appendEntry(root.id, { kind: "note", data: { i } });
    }, ctx);
    const entries = root.entries.bind(root);
    t.mock.method(root, "entries", (...args) => { pages++; return entries(...args); });
    t.mock.method(harness, "root", async () => root);
  });
  t.after(opened.close);
  assert.deepEqual(opened.session.interruptedShells, []);
  assert.equal(pages, 0);
});

test("Pi shell recovery retries a failed record on the next open and leaves the front usable", async (t) => {
  const journal = new MemoryStorage();
  // This test owns the storage across claims. Each Harness closes its own handle.
  const closeStorage = journal.close.bind(journal);
  t.mock.method(journal, "close", async () => {});
  t.after(() => closeStorage(ctx));
  const first = await openShellSession(journal);
  await first.session.shellStarted("lost", "pwd");
  await first.session.shellStarted("other", "ls");
  await first.close();
  const log = [], messages = [];
  for (let attempt = 1; attempt <= 3; attempt++) {
    const { session, close } = await openShellSession(journal);
    try {
      assert.deepEqual(session.interruptedShells.map((one) => one.id), attempt === 1 ? ["lost", "other"] : attempt === 2 ? ["lost"] : []);
      const record = session.record;
      if (attempt === 1) session.record = async (...args) => {
        if (args[2] === "lost") throw new Error("write failed");
        return record(...args);
      };
      const front = await startRunFront({ session, screen: "pi", listen: { bind: "127.0.0.1" }, redact,
        log: (line) => log.push(line), door: { submit: async (text) => void messages.push(text), interrupt: async () => {} } });
      try {
        const one = await dialPi(t, front);
        const ids = one.got[0].history.filter((m) => m.role === "bashExecution").map((m) => m.id);
        assert.deepEqual(ids, attempt === 1 ? ["other"] : ["other", "lost"]);
        if (attempt === 1) {
          one.send({ event: { type: "prompt", message: "still here" }, ack: "usable" });
          await until(() => one.answer("usable"), "message accepted");
          assert.deepEqual(messages, ["still here"]);
        }
      } finally { await front.close(); }
    } finally { await close(); }
  }
  assert.equal(log.filter((line) => line.includes("record did not reach")).length, 1);
});

import { shellBudgetTests } from "./fixtures/shell-budget.mjs";

shellBudgetTests("Pi shell budget", async (t, { shellBudget, check, admit, run }) => {
  const { front, go } = await piFront(t, { shellBudget, check, shell: { ...piShell(run), admit } });
  go();
  const client = await dialPi(t, front);
  let next = 0;
  return () => {
    const id = String(++next);
    client.send(bang(id));
    const done = (async () => {
      await until(() => client.answer(id), "command answer");
      const error = client.answer(id).error;
      if (error) {
        assert.deepEqual(bashMessages(client), []);
        assert.deepEqual(events(client, "shell_result"), []);
        return error.message;
      }
      return events(client, "shell_result").find(event => event.request === id).message.output;
    })();
    return { done, stop: async () => {
      await until(() => events(client, "shell_started").some(event => event.request === id), "command started");
      client.send({ event: { type: "abort_shell", id }, ack: "stop" });
    } };
  };
});

test("Pi shell budget on the attach route refuses without a row and accepts a retry after a raise", { timeout: 120_000 }, async t => {
  const { sendCommand } = await import("../dist/runner/commands.js");
  let paid;
  const { api, store, url, token, data } = await sandboxServe(t, {
    faux: shellModel,
    computerForClaim: async (launch, _store, deps) => {
      paid = deps.compute.ledger.paid;
      return streamingSandbox(runFolder(data, launch.agentId, launch.runId));
    },
  });
  const made = await api("POST", "/agents", agent("shell", { computer: { kind: "sandbox", provider: "docker" }, tools: ["bash"] }));
  assert.equal(made.status, 201);
  const run = await api("POST", "/agents/shell/runs", { input: { content: "" }, max_cost_usd: 1 });
  assert.equal(run.status, 202);
  const id = run.body.run_id;
  const one = await attachPi(t, url, token, id);
  await paid.admit({ id: "time", name: "computer", tool: "compute", holdUsd: 1, basis: "time", hold: true });
  await paid.settle("time", 1);
  one.send(bang("first", "touch before"));
  await until(() => one.answer("first"), "refusal");
  assert.match(one.answer("first").error?.message ?? "", /spending limit is used up/);
  assert.equal(existsSync(join(runFolder(data, "shell", id), "before")), false);
  assert.deepEqual((await api("GET", "/runs/" + id + "/timeline")).body.rows.filter(row => row.source === "user_shell"), []);
  const raise = await sendCommand(store, id, { kind: "raise", body: { capUsd: 2 } });
  await until(async () => (await store.commands(id, 0)).some(row => row.id === raise.id && row.takenAt !== null), "raise committed");
  one.send(bang("next", "echo visible"));
  await until(() => bashMessages(one).length, "command recorded");
  assert.equal(bashMessages(one).length, 1);
  assert.equal(bashMessages(one)[0].output, "visible\n");
  await modelSees(one, "visible");
  await one.close();
});
