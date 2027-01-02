// The Claude Code TUI on a regular claude-agent run (docs/claude-attach.md): one run, one session, as Codex's TUI on a
// Codex run (codex-run-attach.test.mjs). The attach route (GET /v2/runs/{id}/attach/claude) takes such a run with no
// experiment flag; the run's front takes the session's token alone and screens each client's frames with Claude's screen
// (runner/claude-run-screen.ts); a client's turns are the run's own messages, through the run's door, as its person; and a
// run's `pane` still takes Codex's alone.
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { loseClaim, raw, releasedRunners } from "./store-target.mjs";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { CAP_FINAL } from "@parcha/agentrun-kernel/kernel/cap";
import { WebSocket, WebSocketServer } from "ws";
import { ClaudeAttachHub, CLAUDE_ATTACH_NOT_OFFERED } from "@parcha/agentrun-harness-claude";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { wakeAtPause } from "./goes-on-support.mjs";
import { agent, follow, scratch, serve, startInProcessRunner, withEnv } from "./support.mjs";
import { streamingSandbox } from "./fixtures/streaming-sandbox.mjs";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { putAgentAttach, readAgentAttach } from "../dist/agent-attach.js";
import { launchBody } from "../dist/run-launch.js";
import { callerProof } from "../dist/run-caller.js";
import { mintSecret } from "../dist/standard-webhooks.js";
import { ATTACH_ASKED_MAX, attachCheck, attachMessage, attachStopped, CHECK_FAILED, DOOR_FAILED, heldDoor, RUN_OVER, startRunFront, STOP_FAILED, STOPPED_READ_ENTRIES, WITHHELD_ANSWER } from "../dist/runner/codex-run-front.js";
import { RUN_ENDED } from "../dist/runner/codex-front.js";
import { ChannelBroken, ChannelClosed, ChannelRefused } from "../dist/runner/run-channel.js";
import { CLAUDE_FRAME_MAX, claudeClient, claudeFrameIn, claudeFrameOut, HISTORY_WITHHELD, withheldMessage } from "../dist/runner/claude-run-screen.js";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { cliStoppedTurns, openedBy } from "../dist/runner/loop/computer-notes.js";
import { journalEntries, journalRecords } from "../dist/runner/journal-reader.js";
import { LEARNING_JUDGE_KEY } from "../dist/learning-judge.js";
import { heldRedactor, runProcessRedactor, secretRedactor } from "../dist/runner/redact.js";
import { cutAhead, runCuts } from "../dist/runner/run-cut-pool.js";
import { MIN_SECRET, redactSecrets } from "../dist/redact/secrets.js";
import { runFolder } from "../dist/workspace/index.js";

const until = async (check, what, ms = 30_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (await check()) return;
  assert.fail(`timed out: ${what}`);
};
const secret = () => randomBytes(32).toString("base64url");
const team = "org:team.one";
const redact = (text) => text.replaceAll("hold-me", "[redacted]");

// The screen, alone.

test("out: each message is redacted whole, apart from the others; a history a held value runs across is withheld whole, never sent joined", () => {
  const said = (text) => ({ type: "assistant", uuid: randomUUID(), message: { role: "assistant", content: [{ type: "text", text }] } });
  const history = JSON.parse(claudeFrameOut({ history: [said("the key is hold-me"), said("fine"), { type: "system", cwd: "/data/runs/x" }], open: false }, redact, WITHHELD_ANSWER));
  // Its shape first: two assistant messages, each with its text where the TUI reads it.
  assert.ok(Array.isArray(history.history) && history.history.length === 2, JSON.stringify(history));
  for (const one of history.history) assert.ok(one?.type === "assistant" && typeof one.message?.content?.[0]?.text === "string", JSON.stringify(one));
  assert.deepEqual(history.history.map((m) => m.message.content[0].text), ["the key is [redacted]", "fine"], "redacted, and the system line dropped");
  assert.equal(history.open, false);
  // A redactor that finds a value only once two messages are side by side: the history goes as no history.
  const across = (text) => (text.includes("left-half") && text.includes("right-half") ? text.replace(/left-half[\s\S]*right-half/, "[redacted]") : text);
  assert.deepEqual(JSON.parse(claudeFrameOut({ history: [said("left-half"), said("right-half")], open: true }, across, WITHHELD_ANSWER)), { history: [], open: true, error: HISTORY_WITHHELD });
  // Live: only what a TUI draws; never a system message, a stream event, or the hub's object as it is.
  const live = JSON.parse(claudeFrameOut({ message: said("hold-me twice: hold-me") }, redact, WITHHELD_ANSWER));
  assert.ok(live?.message?.type === "assistant" && typeof live.message.message?.content?.[0]?.text === "string", JSON.stringify(live));
  assert.equal(live.message.message.content[0].text, "[redacted] twice: [redacted]");
  for (const type of ["system", "stream_event", "tool_progress"]) assert.equal(claudeFrameOut({ message: { type, cwd: "/data" } }, redact, WITHHELD_ANSWER), undefined, type);
  assert.equal(claudeFrameOut({ other: 1 }, redact, WITHHELD_ANSWER), undefined);
});

test("out: a message the redactor leaves no longer JSON, or too large, goes in its shape with its words withheld; an answer the client waits on goes as an error under its id", () => {
  const broken = (text) => text.replaceAll("hold-me", '"');
  const message = { type: "assistant", uuid: "u-1", session_id: "s-1", message: { role: "assistant", content: [{ type: "text", text: "a hold-me b" }] } };
  assert.deepEqual(JSON.parse(claudeFrameOut({ message }, broken, WITHHELD_ANSWER)), { message: { type: "assistant", uuid: "u-1", session_id: "s-1", message: { role: "assistant", content: [{ type: "text", text: "[redacted]" }] } } });
  const big = { ...message, message: { role: "assistant", content: [{ type: "text", text: "x".repeat(CLAUDE_FRAME_MAX) }] } };
  assert.equal(JSON.parse(claudeFrameOut({ message: big }, redact, WITHHELD_ANSWER)).message.message.content[0].text, "[too large to show]");
  const answer = { type: "control_response", response: { subtype: "success", request_id: "r-1", response: { said: "hold-me" } } };
  assert.deepEqual(JSON.parse(claudeFrameOut({ message: answer }, broken, WITHHELD_ANSWER)), { message: { type: "control_response", response: { subtype: "error", request_id: "r-1", error: WITHHELD_ANSWER } } });
  // A shape whose kept fields would carry a held value is dropped whole.
  assert.equal(withheldMessage({ type: "assistant", uuid: "hold-me" }, redact), undefined);
  assert.equal(withheldMessage({ type: "assistant", ["hold-me"]: 1 }, redact), undefined, "a key is kept as it is, so it is read too");
  // An ack: its words redacted whole, the POST's envelope kept as its data; an ack id that is no client's is dropped.
  assert.deepEqual(JSON.parse(claudeFrameOut({ ack: "a1", error: { message: "agentrun: no hold-me", data: { error: { code: "conflict" } } } }, redact, WITHHELD_ANSWER)), { ack: "a1", error: { message: "agentrun: no [redacted]", data: { error: { code: "conflict" } } } });
  assert.deepEqual(JSON.parse(claudeFrameOut({ ack: "a2", error: { message: "a hold-me" } }, broken, WITHHELD_ANSWER)), { ack: "a2", error: { message: WITHHELD_ANSWER } });
  assert.equal(claudeFrameOut({ ack: "a b" }, redact, WITHHELD_ANSWER), undefined);
});

test("out: an edit's changed lines go with a held value in one of them cut; they stay behind where one runs over more than one line, live and in a history", () => {
  // Two lines held as one value: line by line it is not found.
  const held = (text) => redact(text).replaceAll("left-half\nright-half", "[redacted]");
  const edit = (...lines) => ({ type: "user", uuid: "u-1", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t-1", content: "ok" }] }, tool_use_result: { content: [{ type: "text", text: "ok" }], _meta: { "agentrun/editHunks": [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines }] } } });
  const both = (message) => [JSON.parse(claudeFrameOut({ message }, held, WITHHELD_ANSWER)).message, ...JSON.parse(claudeFrameOut({ history: [message], open: false }, held, WITHHELD_ANSWER)).history];
  for (const { tool_use_result: result } of both(edit(" a hold-me", "-left-half", "+right-half"))) assert.deepEqual(result._meta["agentrun/editHunks"][0].lines, [" a [redacted]", "-left-half", "+right-half"]);
  for (const [lines, row] of [[["-a", "+b", " left-half", " right-half"], "beside the edit"], [[" left-half", "-right-half", "+b"], "in the file as it was"], [[" left-half", "-a", "+right-half"], "in the file as it is"], [[" left-half", "+b", " right-half"], "parted by the edit"]]) {
    const out = both(edit(...lines));
    assert.equal(out.length, 2, row);
    for (const { message, tool_use_result: result } of out) assert.deepEqual([message.content[0].content, result], ["ok", { content: [{ type: "text", text: "ok" }] }], row);
  }
});

test("out: a private key whose BEGIN line stands before the edit and whose body is in its changed lines sends none of them, in the old text and the new, live and in a history", () => {
  // Known by its shape alone, and made up at each run.
  const cut = (text) => redactSecrets(text, [], 1 << 20);
  const body = () => Array.from({ length: 3 }, () => randomBytes(48).toString("base64"));
  const line = (word) => `${"-".repeat(5)}${word} ${"PRIVATE"} KEY${"-".repeat(5)}`;
  for (const [row, lines] of [["old", (at) => at.map((one) => `-${one}`)], ["new", (at) => ["-none", ...at.map((one) => `+${one}`)]], ["both", (at, more) => [...at.map((one) => `-${one}`), ...more.map((one) => `+${one}`)]]]) {
    const [first, second] = [body(), body()];
    const message = { type: "user", uuid: "u-1", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t-1", content: "ok" }] }, tool_use_result: { content: [], _meta: { "agentrun/editHunks": [{ oldStart: 1, oldLines: 4, newStart: 1, newLines: 4, lines: [" name: a", ` ${line("BEGIN")}`, ...lines(first, second)] }] } } };
    const live = claudeFrameOut({ message }, cut, WITHHELD_ANSWER);
    const past = claudeFrameOut({ history: [message], open: false }, cut, WITHHELD_ANSWER);
    assert.deepEqual([JSON.parse(live).message.message.content[0].content, JSON.parse(past).history[0].message.content[0].content], ["ok", "ok"], row);
    for (const one of [...first, ...second]) assert.ok(!live.includes(one) && !past.includes(one), row);
  }
});

/** A Claude client whose frames are cut by `ahead`: what it was sent, and the hub's side of it. `held`: the values `redact` cuts. */
function screened(redact, ahead, held) {
  const sent = [];
  const dropped = { count: 0 };
  let hub;
  const client = claudeClient({ session: { attach: (one) => ((hub = one), { receive() {}, close() {} }) }, door: {}, redact, ahead, ...(held ? { held: () => held } : {}), sendMax: 200_000, over: () => (dropped.count += 1), askedMax: 4, withheld: WITHHELD_ANSWER, send: (text) => (sent.push(text), true), used() {} });
  return { sent, hub, client, dropped };
}
const line = (text) => ({ type: "assistant", uuid: randomUUID(), message: { role: "assistant", content: [{ type: "text", text }] } });

test("out: a long history is redacted off the event loop, so the run's process still answers while it is; what comes after waits its turn, and each is as the redactor leaves it", { timeout: 120_000 }, async () => {
  const [first, second] = [secret(), secret()];
  const layers = [heldRedactor(secretRedactor([first])), heldRedactor(secretRedactor([]))];
  layers[1].hold([second]);
  assert.ok(runProcessRedactor("run", {}).redact.layers?.().base, "a run's own redactor can be made again in the worker");
  const redact = (text) => layers[1](layers[0](text));
  const { sent, hub } = screened(redact, (make) => cutAhead(layers, make));
  const words = "some words of a file ".repeat(1_500);
  const history = { history: [line(`${words}${first}`), line(words), line(`${second} ${words}`)], open: true };
  const pooled = runCuts.pooled;
  hub.send(history);
  hub.send({ message: line(`after ${first}`) });
  assert.equal(sent.length, 0, "nothing was cut before the hub's send came back");
  await until(() => sent.length === 2, "both frames");
  assert.ok(runCuts.pooled > pooled, "cut in the worker");
  assert.deepEqual(JSON.parse(sent[0]), JSON.parse(claudeFrameOut(history, redact, WITHHELD_ANSWER)), "as the cut made here");
  assert.equal(JSON.parse(sent[1]).message.message.content[0].text, "after [redacted]");
  assert.ok(![first, second].some((value) => sent.join().includes(value)));
  hub.send({ message: line("short") });
  assert.equal(sent.length, 3, "a short one with none before it goes at once");
});

test("out: a frame whose cut fails is withheld, never sent uncut, and its ack is still answered; a client that left is cut for no more", async () => {
  let asked = 0;
  const { sent, hub, client, dropped } = screened((text) => text, async () => { asked += 1; throw new Error("the worker stopped"); });
  const long = "do not show this ".repeat(2_000);
  const [one, short] = [line(long), line("short")];
  hub.send({ history: [one, short], open: false });
  const end = { type: "result", subtype: "success", uuid: "u-1", result: long };
  hub.send({ message: end });
  hub.send({ ack: "a1" });
  await until(() => sent.length === 3, "the history, the turn's end and the ack");
  assert.deepEqual(sent.map((text) => JSON.parse(text)), [{ history: [{ ...one, message: line("[redacted]").message }, short], open: false }, { message: { ...end, result: "[redacted]" } }, { ack: "a1" }]);
  hub.send({ message: line(long) });
  client.close();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([asked, sent.length, dropped.count], [3, 3, 0]);
});

test("out: an answer's text goes ahead of it as it is written, without a held value or any part of one; its end is held back, and never sent once the turn is over", () => {
  const value = secret();
  const redact = secretRedactor([value]);
  const { sent, hub } = screened(redact, undefined, [value]);
  const words = "some words of an answer ".repeat(60);
  const text = `${words}${value} ${words}the last words`;
  for (let at = 0; at < text.length; at += 7) hub.send({ live: { id: "m-1", at: 0, text: text.slice(at, at + 7), more: value } });
  const pieces = sent.map((one) => JSON.parse(one));
  for (const one of pieces) assert.deepEqual([Object.keys(one), Object.keys(one.live), one.live.id, one.live.at], [["live"], ["id", "at", "text"], "m-1", 0]);
  const shown = pieces.map((one) => one.live.text).join("");
  assert.ok(redact(text).startsWith(shown) && shown.length > words.length * 1.8, `${shown.length} of ${text.length}`);
  assert.ok(shown.includes("[redacted]") && !shown.includes(value.slice(0, 8)));
  assert.ok(!shown.includes("last"), "its end waits for the whole message");
  // The turn is stopped or refused: nothing of the rest comes, then or with the next answer.
  hub.send({ message: { type: "result", subtype: "error_during_execution", uuid: "u-1" } });
  hub.send({ live: { id: "m-2", at: 0, text: "a new answer " } });
  assert.deepEqual(sent.slice(pieces.length).map((one) => JSON.parse(one).message?.type), ["result"]);
});

test("out: each block of an answer is a text of its own, one's end sent once the next begins; a piece in another form is dropped, and with no word of the held values there are no pieces", () => {
  const words = "some words of an answer ".repeat(20);
  const { sent, hub } = screened(redact, undefined, ["hold-me"]);
  hub.send({ live: { id: "m-1", at: 0, text: `${words}hold-` } });
  hub.send({ live: { id: "m-1", at: 2, text: `me ${words}` } });
  const said = sent.map((one) => JSON.parse(one).live);
  assert.deepEqual(said.map(({ at }) => at), [0, 0, 2]);
  assert.equal(`${said[0].text}${said[1].text}`, `${words}hold-`);
  assert.ok(`me ${words}`.startsWith(said[2].text));
  sent.length = 0;
  for (const live of [null, words, { id: "m 1", at: 0, text: words }, { id: 1, at: 0, text: words }, { id: "m-3", at: "0", text: words }, { id: "m-3", at: 0.5, text: words }, { id: "m-3", at: 0, text: [words] }]) hub.send({ live });
  assert.deepEqual(sent, []);
  const plain = screened(redact);
  plain.hub.send({ live: { id: "m-1", at: 0, text: words } });
  assert.deepEqual(plain.sent, []);
});

test("out: a turn's start goes to the client as that alone, in its place, also with no word of the held values", async () => {
  let cut;
  const { sent, hub } = screened(redact, (make) => new Promise((resolve) => (cut = () => resolve(make(redact)))));
  const frames = () => sent.map((one) => JSON.parse(one));
  hub.send({ live: { starts: true, id: "m-1", at: 0, text: "hold-me" } });
  for (const starts of [false, 1, "true"]) hub.send({ live: { starts } });
  assert.deepEqual(frames(), [{ live: { starts: true } }]);
  hub.send({ message: line("x ".repeat(20_000)) });
  hub.send({ live: { starts: true } });
  await until(() => cut, "the long one's cut");
  assert.equal(sent.length, 1);
  cut();
  await until(() => sent.length === 3, "both");
  assert.deepEqual(frames().slice(1).map((one) => Object.keys(one)[0]), ["message", "live"]);
});

test("out: a piece that comes while a long frame before it is cut waits its turn", async () => {
  let cut;
  const { sent, hub } = screened(redact, (make) => new Promise((resolve) => (cut = () => resolve(make(redact)))), ["hold-me"]);
  hub.send({ message: line("x ".repeat(20_000)) });
  hub.send({ live: { id: "m-1", at: 0, text: "some words of an answer ".repeat(20) } });
  await until(() => cut, "the long one's cut");
  assert.equal(sent.length, 0);
  cut();
  await until(() => sent.length === 2, "both");
  assert.deepEqual(sent.map((one) => Object.keys(JSON.parse(one))), [["message"], ["live"]]);
});

test("out: a client with more waiting than one may leave unread is dropped", async () => {
  const { hub, dropped } = screened((text) => text, () => new Promise(() => {}));
  for (let at = 0; at < 4; at += 1) hub.send({ message: line("x".repeat(60_000)) });
  assert.equal(dropped.count, 1, "the fourth, with three waiting");
  hub.send({ message: line("after") });
  assert.equal(dropped.count, 1, "once");
});

test("in: a client's {event, ack} alone, its event a turn with an ack or a control request; any other event is answered under its ack, anything else dropped", () => {
  const user = { type: "user", message: { role: "user", content: "hi" } };
  assert.deepEqual(claudeFrameIn(JSON.stringify({ event: user, ack: "a1" }), false), { event: user, ack: "a1" });
  assert.equal(claudeFrameIn(JSON.stringify({ event: user }), false), undefined, "a turn with no ack is never counted, so never taken");
  const stop = { type: "control_request", request_id: "r1", request: { subtype: "interrupt" } };
  assert.deepEqual(claudeFrameIn(JSON.stringify({ event: stop }), false), { event: stop });
  assert.deepEqual(claudeFrameIn(JSON.stringify({ event: { type: "control_response" }, ack: "a2" }), false), { refused: "a2" });
  // A control request that names no request the hub answers it under: refused under its ack (it would hold the ack's place
  // for good), dropped with none.
  for (const request_id of [undefined, 7, "", "a b", "x".repeat(65)]) {
    const bad = { type: "control_request", ...(request_id !== undefined ? { request_id } : {}), request: { subtype: "interrupt" } };
    assert.deepEqual(claudeFrameIn(JSON.stringify({ event: bad, ack: "a3" }), false), { refused: "a3" }, String(request_id));
    assert.equal(claudeFrameIn(JSON.stringify({ event: bad }), false), undefined, String(request_id));
  }
  assert.deepEqual(claudeFrameIn(JSON.stringify({ event: stop, ack: "a4" }), false), { event: stop, ack: "a4" });
  for (const [frame, binary] of [[JSON.stringify({ event: user, ack: "a1" }), true], ["not json", false], [JSON.stringify([user]), false], [JSON.stringify({ event: user, ack: "a b" }), false], [JSON.stringify({ event: "user", ack: "a1" }), false]]) {
    assert.equal(claudeFrameIn(frame, binary), undefined, String(frame));
  }
});

// The front, with Claude's screen, on the hub as the harness makes it.

async function claudeFront(t, { submit = async () => {}, interrupt = async () => {}, history = [], liveness, graceMs, held } = {}) {
  const hub = new ClaudeAttachHub({ history: async () => ({ lines: history, submissionOf: () => undefined }), open: () => false, used: () => false });
  const turns = [];
  const order = [];
  let stops = 0;
  const front = await startRunFront({
    session: { attach: (client, door) => hub.join(client, door) },
    door: { submit: async (text, id, caller) => (turns.push({ text, id, caller }), submit(text, id, caller)), interrupt: async () => (stops += 1, order.push("stopped"), await interrupt()) },
    pressed: async () => void order.push("pressed"),
    listen: { bind: "127.0.0.1" },
    redact,
    ...(held ? { held: () => held } : {}),
    screen: "claude",
    ...(liveness ? { liveness } : {}),
    ...(graceMs !== undefined ? { graceMs } : {}),
  });
  t.after(() => front.close());
  return { hub, front, turns, order, stops: () => stops };
}

async function dialClaude(t, front, headers = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${front.port}`, { headers: { authorization: `Bearer ${front.token}`, ...headers } });
  t.after(() => ws.terminate());
  const got = [];
  ws.on("message", (raw) => got.push(JSON.parse(String(raw))));
  await once(ws, "open");
  await until(() => got.some((frame) => Array.isArray(frame.history)), "its history first");
  return { ws, got, send: (frame) => ws.send(JSON.stringify(frame)) };
}

test("a message the door has as the run ends is answered before its client's line closes, for a moment at most", async (t) => {
  for (const [answers, waits] of [[true, 100], [false, 1_000]]) {
    let answer;
    const { front, turns } = await claudeFront(t, { submit: () => new Promise((_, reject) => (answer = () => reject(Object.assign(new Error(RUN_OVER), { envelope: { error: { code: "precondition_failed" } } })))) });
    const client = await dialClaude(t, front);
    const closed = once(client.ws, "close");
    client.send({ event: { type: "user", uuid: randomUUID(), message: { role: "user", content: "go on" } }, ack: "a1" });
    await until(() => turns.length === 1, "at the door, held there");
    const from = Date.now();
    const over = front.close(RUN_ENDED);
    if (answers) setTimeout(answer, 100);
    assert.deepEqual([(await closed)[0], String((await closed)[1])], [RUN_ENDED.code, RUN_ENDED.reason]);
    await over;
    assert.ok(Date.now() - from >= waits - 20, `closed after ${Date.now() - from} ms`);
    assert.deepEqual(client.got.filter((frame) => frame.ack === "a1").map((frame) => [frame.error?.message, frame.error?.data]), answers ? [[RUN_OVER, { error: { code: "precondition_failed" } }]] : []);
    answer();
  }
});

test("an Esc while the door holds a Claude client's turn goes again once the door fails that turn in words that say it may have reached the run; never after a refusal", async (t) => {
  for (const [failure, again] of [[new Error(DOOR_FAILED), true], [new Error("agentrun: the run was cancelled"), false]]) {
    let fail;
    const failed = new Promise((resolve) => (fail = resolve));
    const { front, turns, stops } = await claudeFront(t, { submit: async () => (await failed, Promise.reject(failure)) });
    const client = await dialClaude(t, front);
    client.send({ event: { type: "user", uuid: randomUUID(), message: { role: "user", content: [{ type: "text", text: "go" }] } }, ack: "a1" });
    await until(() => turns.length === 1, "at the door, held there");
    client.send({ event: { type: "control_request", request_id: "r1", request: { subtype: "interrupt" } } });
    await until(() => stops() === 1, "the stop at once");
    fail();
    await until(() => client.got.some((f) => f.ack === "a1"), "the turn answered");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(stops(), again ? 2 : 1, failure.message);
  }
});

test("a Claude client's turn goes through the run's door as the person its attach named, answered under its ack; the run's messages reach it redacted; Esc is the run's stop; any other request is refused in words", async (t) => {
  const { hub, front, turns, order, stops } = await claudeFront(t);
  const caller = "token:t1/user:alice";
  const proof = callerProof(Buffer.alloc(32, 9), "run-1", caller);
  const client = await dialClaude(t, front, { "agentrun-caller": caller, "agentrun-caller-proof": proof });
  const uuid = randomUUID();
  client.send({ event: { type: "user", uuid, message: { role: "user", content: [{ type: "text", text: "from the tui" }] } }, ack: "a1" });
  await until(() => client.got.some((f) => f.ack === "a1"), "its ack");
  assert.deepEqual(turns, [{ text: "from the tui", id: uuid, caller: { caller, proof } }], "under the client's id, as the person it named, with the proof the runner checks");
  assert.equal(front.held(), true);
  hub.message({ type: "assistant", uuid: randomUUID(), message: { role: "assistant", content: [{ type: "text", text: "the key is hold-me" }] } });
  await until(() => client.got.some((f) => f.message?.type === "assistant"), "the run's message");
  assert.equal(client.got.find((f) => f.message?.type === "assistant").message.message.content[0].text, "the key is [redacted]");
  client.send({ event: { type: "control_request", request_id: "r1", request: { subtype: "interrupt" } } });
  client.send({ event: { type: "control_request", request_id: "r2", request: { subtype: "set_model", model: "other" } } });
  await until(() => client.got.filter((f) => f.message?.type === "control_response").length === 2, "both answered");
  assert.equal(stops(), 1);
  assert.deepEqual(order, ["pressed", "stopped"], "the run's record hears of the Esc first");
  const answers = Object.fromEntries(client.got.filter((f) => f.message?.type === "control_response").map((f) => [f.message.response.request_id, f.message.response]));
  assert.equal(answers.r1.subtype, "success");
  assert.deepEqual([answers.r2.subtype, answers.r2.error], ["error", "agentrun: this run keeps the model it was started with. For another one, start another run"]);
  client.send({ event: { type: "control_response", response: {} }, ack: "a2" });
  await until(() => client.got.some((f) => f.ack === "a2"), "refused under its ack");
  assert.match(client.got.find((f) => f.ack === "a2").error.message, /^agentrun: a terminal can send this run its messages and a stop/);
});

test("an answer reaches a Claude client of the run's front as it is written, redacted, and then whole", async (t) => {
  const { hub, front } = await claudeFront(t, { held: ["hold-me"] });
  const { got } = await dialClaude(t, front);
  const text = `the key is hold-me ${"some words of an answer ".repeat(20)}`;
  const event = (event) => hub.message({ type: "stream_event", uuid: randomUUID(), session_id: "s", parent_tool_use_id: null, event });
  event({ type: "message_start", message: { id: "m-1" } });
  for (const word of text.split(/(?<= )/)) event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: word } });
  hub.message({ type: "assistant", uuid: "u-1", session_id: "s", parent_tool_use_id: null, message: { id: "m-1", role: "assistant", content: [{ type: "text", text }] } });
  await until(() => got.some((frame) => frame.message?.uuid === "u-1"), "the whole answer");
  const at = got.findIndex((frame) => frame.live);
  assert.ok(at > 0 && at < got.findIndex((frame) => frame.message?.uuid === "u-1"), "pieces first");
  const shown = got.flatMap((frame) => frame.live?.text ?? []).join("");
  assert.ok(shown.startsWith("the key is [redacted] some words") && redact(text).startsWith(shown), shown);
  assert.equal(got.find((frame) => frame.message?.uuid === "u-1").message.message.content[0].text, redact(text));
});

test("a Claude client has at most ATTACH_ASKED_MAX turns unanswered: the next is refused; an id still waiting, sent again, is dropped, never a second turn nor a second answer; one answered frees its place", async (t) => {
  const answers = [];
  let at = false;
  const { front, turns } = await claudeFront(t, { submit: () => (at ? Promise.resolve() : new Promise((resolve) => answers.push(resolve))) });
  const client = await dialClaude(t, front);
  const turn = (ack, content = ack) => client.send({ event: { type: "user", uuid: randomUUID(), message: { role: "user", content } }, ack });
  for (let n = 1; n <= ATTACH_ASKED_MAX; n += 1) turn(`a${n}`);
  turn("a1", "a1 sent again");
  turn("over");
  await until(() => client.got.some((f) => f.ack === "over"), "the one past the bound refused");
  assert.match(client.got.find((f) => f.ack === "over").error.message, new RegExp(`^agentrun: ${ATTACH_ASKED_MAX} messages from this terminal are still waiting`));
  assert.equal(client.got.some((f) => f.ack === "a1"), false, "the one sent again is dropped: nothing under a1 before the first's answer");
  // The hub sends one client's turns one after another: the first is at the door, the rest wait behind it.
  await until(() => answers.length === 1, "the first turn at the door");
  answers.shift()();
  await until(() => client.got.some((f) => f.ack === "a1"), "the first answered");
  turn("again");
  await until(() => turns.length === 2, "the next at the door");
  assert.equal(client.got.some((f) => f.ack === "again"), false, "taken, not refused");
  // Every turn answered: the one sent again never reached the door, and a1 had one answer, the first's.
  at = true;
  answers.splice(0).forEach((answer) => answer());
  await until(() => turns.length === ATTACH_ASKED_MAX + 1 && client.got.some((f) => f.ack === "again"), "every turn at the door, and answered");
  assert.deepEqual(turns.filter((one) => one.text === "a1 sent again"), [], "never a turn");
  assert.deepEqual(client.got.filter((f) => f.ack === "a1"), [{ ack: "a1" }], "answered once, as the first");
});

test("a Claude client that sends but never reads is dropped once what it was sent backs up past its bound; the send never waits on it", async (t) => {
  const { hub, front } = await claudeFront(t, { graceMs: 100, liveness: { heartbeatMs: 50, silentMs: 60_000, sendMax: 1 << 20 } });
  const client = await dialClaude(t, front);
  client.ws._socket.pause();
  const big = "x".repeat(256 << 10);
  const started = Date.now();
  for (let n = 0; n < 64; n += 1) hub.message({ type: "assistant", uuid: randomUUID(), message: { role: "assistant", content: [{ type: "text", text: big }] } });
  assert.ok(Date.now() - started < 2_000, "64 sends, none waiting on the client");
  await until(() => front.held() === false, "dropped, and the grace past it over", 10_000);
});

// The door: a failure on the server's side reaches no client but in plain words.

test("a turn the server fails on (its store, its network) is refused in plain words, the failure kept as its cause, never sent", async () => {
  const broken = new Proxy({}, { get: () => { throw new Error("connect ECONNREFUSED 10.1.2.3:5432 (db-primary.internal)"); } });
  await assert.rejects(attachMessage(broken, Buffer.alloc(32, 9), "run-1", "hello", "tui-1", async () => {}), (error) => {
    assert.equal(error.message, DOOR_FAILED);
    assert.match(String(error.cause?.message), /db-primary/);
    return true;
  });
  // Its own refusals go as they are: written for a client.
  await assert.rejects(attachMessage(broken, Buffer.alloc(32, 9), "run-1", "hello", "not a client id"), /^Error: agentrun: a turn's id is not a client's$/);
  // A person's `!command`'s check (Codex's), the same way, in its own words.
  await assert.rejects(attachCheck(broken, Buffer.alloc(32, 9), "run-1", "ls", async () => {}), (error) => {
    assert.equal(error.message, CHECK_FAILED);
    assert.match(String(error.cause?.message), /db-primary/);
    return true;
  });
  await assert.rejects(attachCheck(broken, Buffer.alloc(32, 9), "run-1", "  ", async () => {}), /^Error: agentrun: a command needs some text$/);
});

test("a door call a run's own process makes through its runner, over a real channel: a refusal written for a client as it is; anything else, the channel's own failure, or no runner to ask, in plain words", async (t) => {
  const { duplexPair } = await import("node:stream");
  const { Channel } = await import("../dist/runner/run-channel.js");
  const { registerRunErrors } = await import("../dist/runner/run-errors.js");
  const { ApiError } = await import("../dist/errors.js");
  const { ClaimRefused } = await import("../dist/runner/loop-contract.js");
  const { StoreConstraint } = await import("../dist/store/store.js");
  registerRunErrors();
  const [a, b] = duplexPair();
  const runner = new Channel(a);
  const child = new Channel(b);
  t.after(() => (runner.close(), child.close()));
  let throws;
  runner.expose("held", () => { throw throws; });
  const through = (error) => ((throws = error), heldDoor(() => child.call("held", "codexAttachMessage", []), DOOR_FAILED));
  const internal = "connect ECONNREFUSED 10.9.9.9:5432 (db-primary.internal): SELECT * FROM runs WHERE key = 'sk-live-1234'";
  // Written for a client: the server's own refusal (an ApiError: its code and status cross), a claim's, an `agentrun:` one.
  for (const refusal of [new ApiError("budget_reached", "The run is paused at its $1.00 cap: raise the cap first."), new ClaimRefused("the run was cancelled"), new Error("agentrun: a turn's id is not a client's")]) {
    await assert.rejects(through(refusal), (error) => (assert.equal(error.message, refusal.message, refusal.name), true));
  }
  // Anything else, thrown outside the door on the runner's side: the line, its words never sent.
  const system = Object.assign(new Error(internal), { code: "ECONNREFUSED", errno: -111 });
  const shaped = Object.assign(new Error(internal), { code: "budget_reached", status: 500 });
  for (const failure of [new Error(internal), new StoreConstraint(internal), system, shaped]) {
    await assert.rejects(through(failure), (error) => {
      assert.equal(error.message, DOOR_FAILED, failure.name);
      assert.match(String(error.cause?.message), /10\.9\.9\.9/);
      return true;
    });
  }
  // The channel's own failures, and no runner to ask (heldOrThrow throws at once).
  for (const failure of [new ChannelClosed(internal), new ChannelBroken(internal), new ChannelRefused(internal)]) {
    await assert.rejects(heldDoor(async () => { throw failure; }, DOOR_FAILED), (error) => error.message === DOOR_FAILED && error.cause === failure);
  }
  await assert.rejects(heldDoor(() => { throw new Error("a Codex client's turn needs the server's seal key, and this process has neither it nor a runner to ask"); }, CHECK_FAILED), (error) => error.message === CHECK_FAILED);
  // The run's own end of the channel gone: the call fails as the channel's ChannelClosed, told as the line.
  b.destroy();
  await assert.rejects(heldDoor(() => child.call("held", "codexAttachMessage", []), DOOR_FAILED), (error) => error.message === DOOR_FAILED && error.cause?.name === "ChannelClosed");
  assert.equal(await heldDoor(async () => "ls", CHECK_FAILED), "ls");
});

test("two Claude clients of one front, attached as two people, and a third as none: each turn goes through the door as its own client's person", async (t) => {
  const { front, turns } = await claudeFront(t);
  const key = Buffer.alloc(32, 9);
  const as = (caller) => ({ "agentrun-caller": caller, "agentrun-caller-proof": callerProof(key, "run-1", caller) });
  const alice = await dialClaude(t, front, as("token:t1/user:alice"));
  const bob = await dialClaude(t, front, as("token:t2/user:bob"));
  const none = await dialClaude(t, front);
  const turn = async (client, ack, text) => {
    client.send({ event: { type: "user", uuid: randomUUID(), message: { role: "user", content: [{ type: "text", text }] } }, ack });
    await until(() => client.got.some((f) => f.ack === ack), `${text}'s ack`);
  };
  // Interleaved: bob first, then alice, then the one named none, then bob again.
  await turn(bob, "b1", "from bob");
  await turn(alice, "a1", "from alice");
  await turn(none, "n1", "from no one named");
  await turn(bob, "b2", "from bob again");
  const by = Object.fromEntries(turns.map((one) => [one.text, one.caller?.caller ?? null]));
  assert.deepEqual(by, { "from bob": "token:t2/user:bob", "from alice": "token:t1/user:alice", "from no one named": null, "from bob again": "token:t2/user:bob" });
  for (const one of turns.filter((each) => each.caller)) assert.equal(one.caller.proof, callerProof(key, "run-1", one.caller.caller), one.text);
});

test("a stop of the run's turn that fails is told the client in plain words, the failure never sent", async (t) => {
  const { front, stops } = await claudeFront(t, { interrupt: async () => { throw new Error("agentrun: connect ECONNREFUSED 10.9.9.9:443"); } });
  const client = await dialClaude(t, front);
  client.send({ event: { type: "control_request", request_id: "r1", request: { subtype: "interrupt" } } });
  await until(() => client.got.some((f) => f.message?.type === "control_response"), "its answer");
  assert.equal(stops(), 1);
  const response = client.got.find((f) => f.message?.type === "control_response").message.response;
  assert.deepEqual([response.subtype, response.error], ["error", STOP_FAILED]);
  assert.doesNotMatch(JSON.stringify(client.got), /10\.9\.9\.9|ECONNREFUSED/);
});

// The route, on a server with no runner: a loopback session handed over in the run's runner's place.

async function routeServer(t, { panes = false } = {}) {
  const key = randomBytes(32);
  // No AGENTRUN_EXPERIMENTAL_CODEX_TUI unless panes are asked for: a claude-agent run's attach needs none.
  withEnv(t, { AGENTRUN_SEAL_KEY: key.toString("base64"), ...(panes ? { AGENTRUN_EXPERIMENTAL_CODEX_TUI: "1" } : {}) }, ["AGENTRUN_EXPERIMENTAL_CODEX_TUI", "AGENTRUN_SERVE_HARNESSES"]);
  const scoped = secret();
  const server = await serve(t, { runner: false, apiOnly: true, workspaceTokens: ["scoped"], tokens: [{ id: "admin", token: secret() }, { id: "scoped", token: scoped }] });
  const { store, url } = server;
  const revisions = { claude: "claude-agent", coder: "codex", plain: undefined };
  for (const [id, harness] of Object.entries(revisions)) {
    await store.agents.create({ id, name: id, workspace: team }, { id: `${id}-rev`, kind: "agentic", body: { instructions: "Answer.", ...(harness ? { harness } : {}) } });
  }
  async function made(id, agentId, extra = {}) {
    const body = launchBody({ input: { content: "" }, title: "t", place: { mode: "runner" }, ...extra });
    await store.runs.create({ id, agentId, revisionId: `${agentId}-rev`, workspace: team }, { body });
    return store.claim(id, "runner", { leaseMs: 60_000 });
  }
  /** A run of `agentId`, claimed, its session handed over under `cli`: an echo on loopback. */
  async function running(id, agentId, cli, extra = {}) {
    const claim = await made(id, agentId, extra);
    const session = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(session, "listening");
    t.after(() => session.close());
    session.on("connection", (peer) => peer.on("message", (bytes) => peer.send(bytes)));
    assert.equal(await putAgentAttach(store, key, claim, { cli, port: session.address().port, token: secret() }), true);
    return claim;
  }
  /** The route's answer to an upgrade on `run` at `cli`, byte for byte. */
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
  function dial(run, cli) {
    const ws = new WebSocket(`${url.replace(/^http/, "ws")}/v2/runs/${run}/attach/${cli}`, { headers: { authorization: `Bearer ${scoped}`, "AgentRun-Workspace": team }, handshakeTimeout: 10_000 });
    t.after(() => ws.terminate());
    return new Promise((resolve, reject) => {
      ws.once("error", reject);
      ws.once("open", () => (ws.send("hello"), ws.once("message", (reply) => (ws.close(), resolve({ status: 101, reply: String(reply) })))));
      ws.once("unexpected-response", (_req, res) => text(res).then((body) => resolve({ status: res.statusCode, body }), reject));
    });
  }
  return { server, store, key, made, running, raw, dial };
}

test("a regular claude-agent run attaches through /attach/claude with no experiment flag; its hand-over is read under claude alone", async (t) => {
  const { running, dial, store, key } = await routeServer(t);
  await running("run-c", "claude", "claude");
  assert.deepEqual(await dial("run-c", "claude"), { status: 101, reply: "hello" });
  assert.equal(await readAgentAttach(store, key, "run-c", "codex"), undefined, "no Codex session under its row");
  // A harness the server stopped offering (harness-allow.ts): refused as a message to the run is, never a failure.
  process.env.AGENTRUN_SERVE_HARNESSES = "pi";
  assert.equal((await dial("run-c", "claude")).status, 409);
});

test("a run that takes no Claude client is answered at /attach/claude as a missing run, byte for byte: a Codex run, a pi run, a Codex pane; and a claude-agent run is missing at /attach/codex", async (t) => {
  const { running, made, raw } = await routeServer(t, { panes: true });
  const missing = await raw("no-such-run", "claude");
  assert.match(missing, /^HTTP\/1\.1 403 Forbidden\r\n/);
  await running("run-codex", "coder", "codex");
  await made("run-plain", "plain");
  await running("run-pane", "coder", "codex", { pane: "codex" });
  for (const run of ["run-codex", "run-plain", "run-pane"]) assert.equal(await raw(run, "claude"), missing, run);
  await running("run-c", "claude", "claude");
  assert.equal(await raw("run-c", "codex"), missing, "a claude-agent run at Codex's route");
  // No other CLI's route: a retired pane's CLI is no run's client. pi's route answers a claude-agent run as a missing run.
  for (const cli of ["agy"]) assert.match(await raw("run-c", cli), /^HTTP\/1\.1 404 Not Found\r\n/, cli);
  assert.equal(await raw("run-c", "pi"), missing, "a claude-agent run at pi's route");
});

test("a run's `pane` still takes Codex's alone: a Claude pane is refused at create, with panes on, and no run is made", async (t) => {
  const { server, store } = await routeServer(t, { panes: true });
  const before = (await store.runs.list({ limit: 100 })).length;
  const refused = await server.api("POST", "/agents/claude/runs", { input: { content: "" }, pane: "claude" }, { "AgentRun-Workspace": team });
  assert.equal(refused.status, 422, JSON.stringify(refused.body));
  assert.deepEqual(refused.body.error.fields.map((one) => [one.field, one.reason, one.example]), [["pane", "not_an_option", "codex"]]);
  assert.equal((await store.runs.list({ limit: 100 })).length, before);
});

// `again`, through Claude's screen, the hub and the door to the store.

/** A run claimed and working on a server with no runner, and terminals on it: `dial(caller)` attaches one, whose
 *  `say(id, words, again)` answers with that turn's ack. `store` is the door's: a test may step in between its calls.
 *  `ownKey`: the run spends on a model key its caller handed it. */
async function terminals(t, { wrap = (store) => store, ownKey } = {}) {
  const { made, store, key } = await routeServer(t);
  const claim = await made("run-again", "claude");
  const door = wrap(store);
  const hub = new ClaudeAttachHub({ history: async () => ({ lines: [], submissionOf: () => undefined }), open: () => false, used: () => false });
  const front = await startRunFront({
    session: { attach: (client, one) => hub.join(client, one) },
    door: { submit: (words, id, caller, again) => attachMessage(door, key, "run-again", words, id, async () => {}, caller, undefined, undefined, again, ownKey), interrupt: async () => {} },
    listen: { bind: "127.0.0.1" },
    redact,
    screen: "claude",
  });
  t.after(() => front.close());
  let acks = 0;
  const dial = async (caller) => {
    const client = await dialClaude(t, front, caller ? { "agentrun-caller": caller, "agentrun-caller-proof": callerProof(key, "run-again", caller) } : {});
    const say = async (id, content, again) => {
      const ack = `a${(acks += 1)}`;
      client.send({ event: { type: "user", uuid: id, message: { role: "user", content } }, ack, ...(again === undefined ? {} : { again }) });
      await until(() => client.got.some((f) => f.ack === ack), `${content}'s ack`);
      return client.got.find((f) => f.ack === ack);
    };
    return { ...client, say };
  };
  const written = async () => (await store.commands("run-again", 0)).filter((row) => row.kind === "steer").map((row) => [row.body.message_id, row.body.text]);
  const state = async () => (await store.runs.get("run-again")).state;
  const submit = (words, id) => attachMessage(door, key, "run-again", words, id, async () => {});
  return { store, claim, dial, submit, written, state };
}

/** `store` with `name` done by `instead(its own)`. */
const stepped = (store, name, instead) => new Proxy(store, { get: (target, key) => (key === name ? instead(target[key].bind(target)) : typeof target[key] === "function" ? target[key].bind(target) : target[key]) });

test("a message sent as the connection closes is sent once more after it is back (1)", async (t) => {
  const { dial, written } = await terminals(t);
  const tui = await dial("token:t1/user:alice");
  assert.equal(tui.got[0].again, true, "the history says a second sending is taken");
  const id = randomUUID();
  for (let n = 0; n < 2; n += 1) assert.equal((await tui.say(id, "once", true)).error, undefined);
  assert.equal((await (await dial("token:t1/user:alice")).say(id, "once", true)).error, undefined);
  assert.deepEqual(await written(), [[id, "once"]]);
});

test("a message sent as the connection closes is sent once more after it is back (2)", async (t) => {
  let end = false;
  const at = await terminals(t, { wrap: (store) => stepped(store, "command", (command) => async (...args) => {
    if (end) await at.store.runs.update(at.claim, { state: "ended" });
    return command(...args);
  }) });
  const tui = await at.dial();
  // The run ends as its row is about to be written.
  end = true;
  const id = randomUUID();
  assert.match((await tui.say(id, "too late", true)).error.message, /^agentrun: Not sent:/);
  assert.deepEqual([await at.written(), await at.state()], [[], "ended"]);
  end = false;
  assert.match((await tui.say(id, "too late", true)).error.message, /^agentrun: Not sent:/, "and once it reads as ended");
  assert.deepEqual([await at.written(), await at.state()], [[], "ended"]);
  assert.equal((await tui.say(randomUUID(), "go on")).error, undefined);
  assert.notEqual(await at.state(), "ended", "a first sending opens it");
});

/** A turn's answer on a run that is over: its words, and the refusal a POST of it as a steer would get. */
const overAs = ({ error }) => [error?.message, error?.data?.error?.code, error?.data?.error?.details];
const OVER = [RUN_OVER, "precondition_failed", { reason: "mode_not_expected", mode: "follow_up" }];

test("a run on a model key of its caller's: a terminal's message never opens it once it has ended", async (t) => {
  let end = false;
  const at = await terminals(t, { ownKey: true, wrap: (store) => stepped(store, "command", (command) => async (...args) => {
    if (end) await at.store.runs.update(at.claim, { state: "ended" });
    return command(...args);
  }) });
  const tui = await at.dial();
  const taken = randomUUID();
  assert.equal((await tui.say(taken, "while it works")).error, undefined);
  await at.store.take(at.claim, (await at.store.commands("run-again", 0)).at(-1).id);
  end = true; // The run ends as the message's row is about to be written.
  assert.deepEqual(overAs(await tui.say(randomUUID(), "as it ends")), OVER);
  end = false;
  assert.deepEqual(overAs(await tui.say(randomUUID(), "after its end")), OVER);
  assert.deepEqual([await at.written(), await at.state()], [[[taken, "while it works"]], "ended"]);
});

test("a run on a model key of its caller's: a terminal's message never opens it once a stop is asked", async (t) => {
  let stop = false;
  const at = await terminals(t, { ownKey: true, wrap: (store) => stepped(store, "command", (command) => async (...args) => {
    if (stop) await at.store.command("run-again", { kind: "stop" });
    stop = false;
    return command(...args);
  }) });
  const tui = await at.dial();
  const waiting = randomUUID();
  assert.equal((await tui.say(waiting, "before the stop")).error, undefined);
  stop = true; // The stop is asked as the message's row is about to be written, and stands untaken.
  assert.deepEqual(overAs(await tui.say(randomUUID(), "as it is stopped")), OVER);
  assert.deepEqual(overAs(await tui.say(randomUUID(), "while it stops")), OVER);
  assert.deepEqual([await at.written(), await at.state()], [[[waiting, "before the stop"]], "running"]);
  // The one no turn took before the stop does not open the run again either: it is refused, and its sender told.
  await at.store.runs.update(at.claim, { state: "stopped", outcome: "stopped" });
  assert.equal(await at.state(), "stopped");
  assert.deepEqual((await at.store.refusedMessages("run-again")).map((row) => [row.body.message_id, row.refused]), [[waiting, "the run was stopped before this message was taken, so it did not run: send it again"]]);
});

test("a message sent as a steer again under its key after a stop is asked: the first one's answer if that was written, else a refusal, nothing written", async (t) => {
  const { made, store, server } = await routeServer(t);
  await made("run-keyed", "claude");
  const send = (key) => server.api("POST", "/runs/run-keyed/messages", { content: "And this.", expect_mode: "steer" }, { "AgentRun-Workspace": team, "Idempotency-Key": key });
  const first = await send("k-1");
  assert.equal(first.status, 202, JSON.stringify(first.body));
  await store.command("run-keyed", { kind: "stop" });
  const again = await send("k-1");
  assert.deepEqual([again.status, again.body], [202, first.body]);
  const other = await send("k-2");
  assert.deepEqual([other.status, other.body.error?.details], [412, { reason: "mode_not_expected", mode: "follow_up" }], JSON.stringify(other.body));
  assert.deepEqual((await store.commands("run-keyed", 0)).map((row) => [row.kind, row.body?.text]), [["steer", "And this."], ["stop", undefined]]);
});

test("a message sent as the connection closes is sent once more after it is back (3)", async (t) => {
  const { dial, written } = await terminals(t);
  const alice = await dial("token:t1/user:alice");
  const bob = await dial("token:t2/user:bob");
  const id = randomUUID();
  assert.equal((await alice.say(id, "hers")).error, undefined);
  const refused = /^agentrun: another message was sent under this id/;
  assert.match((await alice.say(id, "other words", true)).error.message, refused);
  assert.match((await bob.say(id, "hers", true)).error.message, refused);
  assert.match((await (await dial()).say(id, "hers", true)).error.message, refused, "a terminal the server names no one for");
  assert.deepEqual(await written(), [[id, "hers"]]);
  // Only `true` is the mark.
  for (const again of [undefined, "true", 1]) assert.equal((await bob.say(id, "hers", again)).error, undefined);
  const rows = await written();
  assert.equal(rows.length, 4);
  assert.equal(new Set(rows.map(([one]) => one)).size, 4, "each under an id of its own");
});

test("a message sent as the connection closes is sent once more after it is back (4)", async (t) => {
  // Both read that nothing was written before either writes.
  let asked;
  let both;
  let read;
  const hold = () => ((asked = 0), (read = new Promise((resolve) => (both = resolve))));
  hold();
  const { dial, submit, written } = await terminals(t, { wrap: (store) => stepped(store, "mutationReceipt", (receipt) => async (slot) => {
    const found = await receipt(slot);
    if (asked < 2 && (asked += 1) === 2) both();
    await read;
    return found;
  }) });
  const [one, two] = [await dial(), await dial()];
  const id = randomUUID();
  const answers = await Promise.all([one.say(id, "at once", true), two.say(id, "at once", true)]);
  assert.deepEqual(answers.map((answer) => answer.error), [undefined, undefined]);
  assert.deepEqual(await written(), [[id, "at once"]]);
  // Without the mark, two at once under one id are two messages.
  hold();
  const other = randomUUID();
  await Promise.all([submit("one", other), submit("two", other)]);
  assert.deepEqual((await written()).slice(1).sort((a, b) => a[1].localeCompare(b[1])), [[other, "one"], [other, "two"]]);
});

test("a message sent as the connection closes is sent once more after it is back (5)", async (t) => {
  // The first, with no mark, is held in its message check while the second is written.
  let checking = false;
  let read = 0;
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const { dial, written } = await terminals(t, { wrap: (store) => {
    const counted = stepped(store, "mutationReceipt", (receipt) => (slot) => ((read += 1), receipt(slot)));
    const settings = stepped(store.settings, "get", (get) => async (key) => {
      if (key === LEARNING_JUDGE_KEY && !checking) ((checking = true), await held);
      return get(key);
    });
    return new Proxy(counted, { get: (target, key) => (key === "settings" ? settings : target[key]) });
  } });
  const [one, two] = [await dial("token:t1/user:alice"), await dial("token:t1/user:alice")];
  const id = randomUUID();
  const first = one.say(id, "slow");
  await until(() => checking, "the first in its check");
  assert.equal(read, 1, "it has read that nothing was written");
  assert.equal((await two.say(id, "slow", true)).error, undefined);
  assert.deepEqual(await written(), [[id, "slow"]]);
  release();
  assert.equal((await first).error, undefined);
  assert.deepEqual(await written(), [[id, "slow"]]);
});

test("a message sent as the connection closes is sent once more after it is back (6)", async (t) => {
  // The first, with no mark, reads the receipt only once the second has written it.
  let reading = false;
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const { dial, written } = await terminals(t, { wrap: (store) => stepped(store, "mutationReceipt", (receipt) => async (slot) => {
    if (!reading) ((reading = true), await held);
    return receipt(slot);
  }) });
  const [one, two] = [await dial(), await dial()];
  const id = randomUUID();
  const first = one.say(id, "late");
  await until(() => reading, "the first about to read");
  assert.equal((await two.say(id, "late", true)).error, undefined);
  release();
  assert.equal((await first).error, undefined);
  assert.deepEqual(await written(), [[id, "late"]]);
});

// The whole path on the pinned Claude Code CLI (the Agent SDK's, a dev dependency here), against a fake Anthropic
// endpoint on loopback: in the runner and in a run's own process.

const KEY = `not-a-secret-${"anthropic"}`;
const MODEL = "claude-sonnet-5-5";

/** What a person who opens the terminal sends, so a run paused idle wakes (idle-pause.ts WAKE_HEADER). */
const WAKE = { "agentrun-wake": "1" };

/** A client on the attach route of run `runId`: what it was sent, and a frame sent. */
async function attachClaude(t, url, token, runId, more = {}) {
  for (const end = Date.now() + 60_000; ; await new Promise((r) => setTimeout(r, 250))) {
    const ws = new WebSocket(`${url.replace(/^http/, "ws")}/v2/runs/${runId}/attach/claude`, { headers: { authorization: `Bearer ${token}`, ...more }, handshakeTimeout: 60_000 });
    t.after(() => ws.terminate());
    const got = [];
    ws.on("message", (data) => got.push(JSON.parse(String(data))));
    const opened = await new Promise((resolve) => (ws.once("open", () => resolve(true)), ws.once("error", () => resolve(false)), ws.once("unexpected-response", () => resolve(false))));
    if (opened) return { ws, got, send: (frame) => ws.send(JSON.stringify(frame)), close: async () => (ws.close(), await once(ws, "close")) };
    if (Date.now() > end) assert.fail("the route never took the client");
  }
}
const results = (client) => client.got.filter((f) => f.message?.type === "result").length;
const said = (client, type, words) => client.got.some((f) => f.message?.type === type && JSON.stringify(f.message).includes(words));
/** Whether the CLI's own record, as the session keeps it, holds the message of these words (what it only queued aside). */
const writtenDown = async (store, id, words) => (await journalEntries(store.readJournal(id), BACKGROUND_CONTEXT)).some(({ kind, data }) => kind === "kernel.start" && data.name === "journal" && (data.input.streams.claude?.entries ?? []).some(({ data: line }) => line?.type !== "queue-operation" && JSON.stringify(line ?? null).includes(words)));

// Short enough that rows not checking the 30 s default do not sit on it, long enough for a close and reconnect under load.
const SHORT_ATTACH_GRACE_MS = 3_000;
const shortGraceStandIn = JSON.stringify({ command: process.execPath, attachGraceMs: SHORT_ATTACH_GRACE_MS });

for (const [where, more] of [["in the runner", {}], ["in a run's own process", { childRuns: {} }]]) {
  test(`${where}: a message sent as the connection closes is sent once more after it is back`, { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
    const fake = await fakeAnthropic({ reply: () => ({ text: "Claude answered." }) });
    t.after(() => fake.close());
    withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: fake.url, AGENT_MODEL: `anthropic/${MODEL}`, AGENTRUN_SERVE_CODEX_STANDIN: shortGraceStandIn }, ["AGENT_MODEL_BASE_URL", "AGENTRUN_EXPERIMENTAL_CODEX_TUI"]);
    const { api, url, token, store } = await serve(t, { faux: undefined, ...more });
    assert.equal((await api("POST", "/agents", agent("claude", { harness: "claude-agent", model: `anthropic/${MODEL}` }))).status, 201);
    const run = await api("POST", "/agents/claude/runs", { input: { content: "" } });
    assert.equal(run.status, 202, JSON.stringify(run.body));
    const id = run.body.run_id;
    await until(async () => (await store.agentAttaches.of(id)).some((row) => row.cli === "claude"), "the session's front handed over", 120_000);
    const uuid = randomUUID();
    const turn = (words) => ({ type: "user", uuid, message: { role: "user", content: [{ type: "text", text: words }] } });
    const written = async () => (await store.commands(id, 0)).filter((row) => row.kind === "steer").length;
    const tui = await attachClaude(t, url, token, id);
    await until(() => tui.got.some((f) => Array.isArray(f.history)), "its history first");
    tui.send({ event: turn("said once"), ack: "a1" });
    await tui.close();
    await until(async () => (await written()) === 1, "the message written", 60_000);
    const back = await attachClaude(t, url, token, id);
    await until(() => back.got.some((f) => Array.isArray(f.history)), "its history again");
    back.send({ event: turn("said once"), ack: "a2", again: true });
    await until(() => back.got.some((f) => f.ack === "a2"), "the ack", 60_000);
    assert.equal(back.got.find((f) => f.ack === "a2").error, undefined, JSON.stringify(back.got.find((f) => f.ack === "a2")));
    assert.equal(await written(), 1, "one message in the run");
    assert.equal(back.got.find((f) => Array.isArray(f.history)).again, true);
    back.send({ event: turn("other words"), ack: "a3", again: true });
    await until(() => back.got.some((f) => f.ack === "a3"), "refused", 60_000);
    assert.match(back.got.find((f) => f.ack === "a3").error.message, /^agentrun: another message was sent under this id/);
    assert.equal(await written(), 1);
    await back.close();
    const { rows } = await follow(api, id, ["completed"], { deadlineMs: 120_000 });
    assert.equal(rows.findLast((row) => row.kind === "usage")?.usage?.requests, 1, "one turn");
    assert.equal(fake.messages().length, 1);
  });

  test(`${where}: a claude-agent run started with no input waits for its TUI, whose turn is the run's own; a console message streams to it; a second terminal reads both; it ends past the grace once they leave`, { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
    // Long enough that its redaction, live and in the history, is made in the worker (INLINE_CUT_CHARS).
    const fake = await fakeAnthropic({ reply: () => ({ text: `Claude answered. ${"At length. ".repeat(2_000)}` }) });
    t.after(() => fake.close());
    // Keep the real 30 s default grace in the runner; shorten it in a run's own process.
    withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: fake.url, AGENT_MODEL: `anthropic/${MODEL}`, ...(more.childRuns ? { AGENTRUN_SERVE_CODEX_STANDIN: shortGraceStandIn } : {}) }, ["AGENT_MODEL_BASE_URL", "AGENTRUN_EXPERIMENTAL_CODEX_TUI"]);
    const { api, url, token, store } = await serve(t, { faux: undefined, ...more });
    assert.equal((await api("POST", "/agents", agent("claude", { harness: "claude-agent", model: `anthropic/${MODEL}` }))).status, 201);
    const run = await api("POST", "/agents/claude/runs", { input: { content: "" } });
    assert.equal(run.status, 202, JSON.stringify(run.body));
    const id = run.body.run_id;
    await until(async () => (await store.agentAttaches.of(id)).some((row) => row.cli === "claude"), "the session's front handed over", 120_000);
    const tui = await attachClaude(t, url, token, id);
    await until(() => tui.got.some((f) => Array.isArray(f.history)), "its history first");
    assert.equal(fake.messages().length, 0, "no turn before the TUI's");
    const uuid = randomUUID();
    tui.send({ event: { type: "user", uuid, message: { role: "user", content: [{ type: "text", text: "from the tui" }] } }, ack: "a1" });
    await until(() => tui.got.some((f) => f.ack === "a1"), "its ack", 60_000);
    assert.equal(tui.got.find((f) => f.ack === "a1").error, undefined, JSON.stringify(tui.got.find((f) => f.ack === "a1")));
    await until(() => results(tui) >= 1, "the TUI hears its turn end", 120_000);
    assert.ok(tui.got.some((f) => f.message?.type === "user" && f.message.uuid === uuid), "its own prompt, under its own id");
    assert.ok(said(tui, "assistant", "Claude answered."));
    assert.equal((await api("POST", `/runs/${id}/messages`, { content: "from the api" })).status, 202);
    await until(() => results(tui) >= 2, "the TUI hears the console's turn", 120_000);
    assert.ok(said(tui, "user", "from the api"), "the console's message, live");
    // A second terminal on the same run: one run, one history.
    const second = await attachClaude(t, url, token, id);
    // Its history, then the latest messages sent live that the journal does not hold yet (the hub's): the whole conversation.
    await until(() => second.got.some((f) => Array.isArray(f.history)), "the second's history");
    await until(() => ["from the tui", "from the api", "Claude answered."].every((one) => JSON.stringify(second.got).includes(one)), "the whole conversation", 10_000);
    await second.close();
    await tui.close();
    // Past the grace the run ends as any run does, its turns on the timeline and each request booked once.
    const { rows } = await follow(api, id, ["completed"], { deadlineMs: 120_000 });
    const timeline = JSON.stringify(rows);
    for (const one of ["from the tui", "from the api"]) assert.ok(timeline.includes(one), `${one} on the timeline`);
    assert.equal(rows.findLast((row) => row.kind === "usage")?.usage?.requests, fake.messages().length);
  });

  test(`${where}: a prompt the TUI sends while a turn runs steers that turn and comes back to it live and in the history under the TUI's own id, once`, { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
    // The turn's first answer is held until the second prompt is in, then makes a call, so the CLI takes the steer at
    // the turn's next step.
    let release;
    const held = new Promise((resolve) => (release = resolve));
    const fake = await fakeAnthropic({
      reply: (request) => request.text.includes("mid-turn") ? { text: "Claude read the steer." } : Object.keys(request.results).length === 0 ? { hold: held, then: { tool: { name: "no_such_tool", input: {} } } } : { text: "Claude answered." },
    });
    t.after(() => (release(), fake.close()));
    withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: fake.url, AGENT_MODEL: `anthropic/${MODEL}`, AGENTRUN_SERVE_CODEX_STANDIN: shortGraceStandIn }, ["AGENT_MODEL_BASE_URL", "AGENTRUN_EXPERIMENTAL_CODEX_TUI"]);
    const { api, url, token, store } = await serve(t, { faux: undefined, ...more });
    assert.equal((await api("POST", "/agents", agent("claude", { harness: "claude-agent", model: `anthropic/${MODEL}` }))).status, 201);
    const run = await api("POST", "/agents/claude/runs", { input: { content: "" } });
    assert.equal(run.status, 202, JSON.stringify(run.body));
    const id = run.body.run_id;
    await until(async () => (await store.agentAttaches.of(id)).some((row) => row.cli === "claude"), "the session's front handed over", 120_000);
    const tui = await attachClaude(t, url, token, id);
    await until(() => tui.got.some((f) => Array.isArray(f.history)), "its history first");
    tui.send({ event: { type: "user", uuid: randomUUID(), message: { role: "user", content: "start working" } }, ack: "a1" });
    await until(() => fake.messages().length > 0, "the turn's first request, held", 120_000);
    const uuid = randomUUID();
    tui.send({ event: { type: "user", uuid, message: { role: "user", content: "mid-turn: check the dates too" } }, ack: "a2" });
    await until(() => tui.got.some((f) => f.ack === "a2"), "its ack", 60_000);
    assert.equal(tui.got.find((f) => f.ack === "a2").error, undefined, JSON.stringify(tui.got.find((f) => f.ack === "a2")));
    // The session hands the steer to the CLI while the turn runs, and its clients are sent it then.
    await until(() => said(tui, "user", "mid-turn"), "the steer, live", 60_000);
    release();
    await until(() => said(tui, "assistant", "Claude read the steer.") && results(tui) >= 1, "the turn that took the steer ends", 120_000);
    const called = (one) => one.messages.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === "tool_result"));
    assert.ok(fake.messages().some((one) => one.text.includes("mid-turn") && called(one)), "the model read the steer after the call's result, in the same turn");
    const steers = (messages) => messages.filter((one) => one?.type === "user" && JSON.stringify(one.message).includes("mid-turn"));
    assert.deepEqual(steers(tui.got.map((f) => f.message)).map((one) => one.uuid), [uuid], "live, under the TUI's id, once");
    // A terminal that joins once the session's records hold the steer reads it in its history, under the TUI's id, once.
    let history = [];
    await until(async () => {
      const later = await attachClaude(t, url, token, id);
      await until(() => later.got.some((f) => Array.isArray(f.history)), "its history");
      history = later.got.find((f) => Array.isArray(f.history)).history;
      await later.close();
      return steers(history).length > 0;
    }, "the history holds the steer", 60_000);
    assert.deepEqual(steers(history).map((one) => one.uuid), [uuid], "in the history, under the TUI's id, once");
    await tui.close();
    const { rows } = await follow(api, id, ["completed"], { deadlineMs: 120_000 });
    assert.ok(JSON.stringify(rows).includes("check the dates too"), "the steer on the timeline");
  });

  // Esc in an attached TUI (its interrupt request) ends the turn alone. The run reads between turns (working, idle), never
  // input_required, which a host reads as a run waiting for input it cannot give and cancels. The TUI stays attached, and
  // its next message continues the same conversation.
  test(`${where}: the TUI's Esc mid-turn ends the turn alone: the run reads between turns, never input_required, and the next message continues it; an Esc while idle changes nothing`, { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
    let release;
    const held = new Promise((resolve) => (release = resolve));
    const fake = await fakeAnthropic({ reply: (request) => (request.text.includes("go on after the Esc") ? { text: "Claude went on." } : { hold: held, then: { text: "too late" } }) });
    t.after(() => (release(), fake.close()));
    withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: fake.url, AGENT_MODEL: `anthropic/${MODEL}` }, ["AGENT_MODEL_BASE_URL", "AGENTRUN_EXPERIMENTAL_CODEX_TUI"]);
    const { api, url, token, store } = await serve(t, { faux: undefined, ...more });
    assert.equal((await api("POST", "/agents", agent("claude", { harness: "claude-agent", model: `anthropic/${MODEL}` }))).status, 201);
    const run = await api("POST", "/agents/claude/runs", { input: { content: "" } });
    assert.equal(run.status, 202, JSON.stringify(run.body));
    const id = run.body.run_id;
    await until(async () => (await store.agentAttaches.of(id)).some((row) => row.cli === "claude"), "the session's front handed over", 120_000);
    const tui = await attachClaude(t, url, token, id);
    await until(() => tui.got.some((f) => Array.isArray(f.history)), "its history first");
    const state = async () => { const { status, state, pending } = (await api("GET", `/runs/${id}`)).body; return JSON.stringify([status, state, pending ?? null]); };
    const reads = async (ms) => {
      const seen = new Set();
      for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) seen.add(await state());
      return [...seen];
    };
    const idle = JSON.stringify(["working", "idle", null]);
    const esc = async (request_id) => {
      tui.send({ event: { type: "control_request", request_id, request: { subtype: "interrupt" } } });
      await until(() => tui.got.some((f) => f.message?.response?.request_id === request_id), `${request_id} answered`, 60_000);
      return tui.got.find((f) => f.message?.response?.request_id === request_id).message.response;
    };
    tui.send({ event: { type: "user", uuid: randomUUID(), message: { role: "user", content: "start working" } }, ack: "a1" });
    await until(() => fake.messages().length > 0, "the turn's first request, held", 120_000);
    await until(async () => (await api("GET", `/runs/${id}`)).body.state === "working", "the run reads working", 60_000);
    assert.equal((await esc("esc-1")).subtype, "success");
    await until(() => results(tui) >= 1, "the TUI hears its turn end", 60_000);
    // Until the loop has the turn's end it reads working; then between turns, never waiting on a person.
    const early = await reads(1_000);
    assert.ok(early.every((read) => !read.includes("input_required")), early.join(" "));
    await until(async () => (await state()) === idle, "the run between turns", 60_000);
    assert.deepEqual(await reads(3_000), [idle], "held between turns, never waiting on a person");
    const requests = fake.messages().length;
    assert.equal((await esc("esc-2")).subtype, "success");
    assert.deepEqual(await reads(1_500), [idle], "an Esc while idle changes nothing");
    assert.deepEqual([fake.messages().length, results(tui)], [requests, 1], "no request and no turn for it");
    tui.send({ event: { type: "user", uuid: randomUUID(), message: { role: "user", content: "go on after the Esc" } }, ack: "a2" });
    await until(() => said(tui, "assistant", "Claude went on.") && results(tui) >= 2, "the next message's turn ends", 120_000);
    await until(() => tui.got.some((f) => f.ack === "a2"), "the next message acknowledged");
    assert.equal(tui.got.find((f) => f.ack === "a2").error, undefined);
    assert.equal(fake.messages().length, requests + 1, "one request for the next turn, none sent twice");
    assert.ok(JSON.stringify(fake.messages().at(-1).messages).includes("start working"), "the same conversation");
    assert.ok(!said(tui, "assistant", "too late"), "nothing of the stopped turn after its Esc");
    await until(async () => (await state()) === idle, "the run between turns after its next turn", 60_000);
    assert.ok(JSON.stringify((await api("GET", `/runs/${id}/timeline`)).body.rows).includes("go on after the Esc"), "on the run's own timeline");
    await tui.close();
  });

  // A message typed while a turn runs waits in the CLI until its next step. An Esc before that stops the turn, not the
  // message: it is the next turn, on the same open run, so what the run holds (its background commands) lives on.
  for (const twice of [false, true]) test(`${where}: a message typed mid-turn and not read yet when the TUI's Esc comes${twice ? ", and a second Esc before it is read: it stands stopped, never sent, and the next message carries it" : " is the run's next turn, once"}, and the run never ends`, { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
    let release;
    const held = new Promise((resolve) => (release = resolve));
    const fake = await fakeAnthropic({ reply: (request) => (request.text.includes("typed before the Esc") ? { text: "Claude read it." } : { hold: held, then: { text: "too late" } }) });
    t.after(() => (release(), fake.close()));
    withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: fake.url, AGENT_MODEL: `anthropic/${MODEL}` }, ["AGENT_MODEL_BASE_URL", "AGENTRUN_EXPERIMENTAL_CODEX_TUI"]);
    const { api, url, token, store } = await serve(t, { faux: undefined, ...more });
    assert.equal((await api("POST", "/agents", agent("claude", { harness: "claude-agent", model: `anthropic/${MODEL}` }))).status, 201);
    const id = (await api("POST", "/agents/claude/runs", { input: { content: "" } })).body.run_id;
    await until(async () => (await store.agentAttaches.of(id)).some((row) => row.cli === "claude"), "the session's front handed over", 120_000);
    const tui = await attachClaude(t, url, token, id);
    await until(() => tui.got.some((f) => Array.isArray(f.history)), "its history first");
    tui.send({ event: { type: "user", uuid: randomUUID(), message: { role: "user", content: "start working" } }, ack: "a1" });
    await until(() => fake.messages().length > 0, "the turn's first request, held", 120_000);
    await until(() => writtenDown(store, id, "start working"), "its message in the CLI's own record", 60_000);
    const [typed, next] = [randomUUID(), randomUUID()];
    tui.send({ event: { type: "user", uuid: typed, message: { role: "user", content: "typed before the Esc" } }, ack: "a2" });
    await until(() => tui.got.some((f) => f.ack === "a2"), "the message taken by the run", 60_000);
    // Taken is stored; the runner places it in the turn in flight a moment later. Only then is it what this test is about.
    const written = async (one) => (await journalEntries(store.readJournal(id), BACKGROUND_CONTEXT)).some(one);
    await until(() => written(({ kind, data }) => kind === "kernel.submission" && data.kind === "steer" && data.id === typed), "the message in the turn in flight", 60_000);
    const attaches = JSON.stringify(await store.agentAttaches.of(id));
    tui.send({ event: { type: "control_request", request_id: "esc-1", request: { subtype: "interrupt" } } });
    if (twice) {
      // As the message's turn starts: the stop gave it back, and its record has it as a prompt of its own before its CLI is
      // started to read it.
      await until(() => results(tui) >= 1, "the stopped turn's end", 60_000);
      await until(() => written(({ kind, data }) => kind === "kernel.submission" && data.kind === "prompt" && data.id.startsWith(`${typed}:`)), "the message's turn starting", 60_000);
      tui.send({ event: { type: "control_request", request_id: "esc-2", request: { subtype: "interrupt" } } });
      await until(async () => (await api("GET", `/runs/${id}`)).body.state === "idle" && (await api("GET", `/runs/${id}/timeline`)).body.rows.some((row) => row.kind === "user_message" && JSON.stringify(row).includes("typed before the Esc")), "the message on the run's record, the run between turns", 60_000);
      assert.ok(!fake.messages().some((asked) => JSON.stringify(asked.messages).includes("typed before the Esc")), "its model is never asked for it");
      tui.send({ event: { type: "user", uuid: next, message: { role: "user", content: "and now this" } }, ack: "a3" });
    }
    await until(() => said(tui, "assistant", "Claude read it.") && results(tui) >= 2, "the message's own turn", 120_000);
    await until(async () => (await api("GET", `/runs/${id}`)).body.state === "idle", "the run between turns", 60_000);
    assert.equal(JSON.stringify(await store.agentAttaches.of(id)), attaches, "the same session all along: the run never ended");
    const last = JSON.stringify(fake.messages().at(-1).messages);
    assert.deepEqual([last.split("typed before the Esc").length - 1, last.includes("start working")], [1, true], "sent once, in the same conversation");
    // Stopped before its CLI had it, the next message carries it; stopped once its CLI had written it down, it stands there.
    const shown = tui.got.filter((f) => JSON.stringify(f.message ?? {}).includes("typed before the Esc"));
    assert.deepEqual(shown.map((f) => [f.message.type, f.message.uuid, JSON.stringify(f.message).includes("stopped before any work on it began")]), [["user", typed, false], ...(twice && shown.length > 1 ? [["user", next, true]] : [])], "drawn once, as the prompt the person typed, and before the next message's words where that carries it, told as stopped");
    const { rows } = (await api("GET", `/runs/${id}/timeline`)).body;
    assert.equal(rows.filter((row) => row.kind === "user_message" && JSON.stringify(row).includes("typed before the Esc")).length, 1, "once on the timeline");
    assert.ok(!said(tui, "assistant", "too late"), "nothing of the stopped turn after its Esc");
    await tui.close();
  });

  test(`${where}: a message typed mid-turn, the TUI's Esc, and a second one once the model reads it: it stands as read, and the next message neither carries it nor calls it stopped`, { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
    let release;
    const held = new Promise((resolve) => (release = resolve));
    const fake = await fakeAnthropic({ reply: (request) => (request.text.includes("and now this") ? { text: "Claude goes on." } : { hold: held, then: { text: "too late" } }) });
    t.after(() => (release(), fake.close()));
    withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: fake.url, AGENT_MODEL: `anthropic/${MODEL}` }, ["AGENT_MODEL_BASE_URL", "AGENTRUN_EXPERIMENTAL_CODEX_TUI"]);
    const { api, url, token, store } = await serve(t, { faux: undefined, ...more });
    assert.equal((await api("POST", "/agents", agent("claude", { harness: "claude-agent", model: `anthropic/${MODEL}` }))).status, 201);
    const id = (await api("POST", "/agents/claude/runs", { input: { content: "" } })).body.run_id;
    await until(async () => (await store.agentAttaches.of(id)).some((row) => row.cli === "claude"), "the session's front handed over", 120_000);
    const tui = await attachClaude(t, url, token, id);
    await until(() => tui.got.some((f) => Array.isArray(f.history)), "its history first");
    const say = (words, ack) => tui.send({ event: { type: "user", uuid: randomUUID(), message: { role: "user", content: words } }, ack });
    const esc = (request_id) => tui.send({ event: { type: "control_request", request_id, request: { subtype: "interrupt" } } });
    const asks = (words) => fake.messages().filter((asked) => JSON.stringify(asked.messages).includes(words));
    say("start working", "a1");
    await until(() => fake.messages().length > 0, "the turn's first request, held", 120_000);
    await until(() => writtenDown(store, id, "start working"), "its message in the CLI's own record", 60_000);
    say("typed before the Esc", "a2");
    await until(async () => (await journalEntries(store.readJournal(id), BACKGROUND_CONTEXT)).some(({ kind, data }) => kind === "kernel.submission" && data.kind === "steer"), "the message in the turn in flight", 60_000);
    esc("esc-1");
    await until(() => asks("typed before the Esc").length > 0, "the model reads the message", 120_000);
    // The CLI writes a message down beside its request. Stopped before that, the message is the next one's to carry.
    await until(() => writtenDown(store, id, "typed before the Esc"), "the message in the CLI's own record", 60_000);
    esc("esc-2");
    await until(async () => results(tui) >= 2 && (await api("GET", `/runs/${id}`)).body.state === "idle", "the run between turns", 60_000);
    say("and now this", "a3");
    await until(() => said(tui, "assistant", "Claude goes on."), "the next message answered", 120_000);
    const last = JSON.stringify(asks("and now this").at(-1).messages);
    assert.deepEqual([last.split("typed before the Esc").length - 1, last.includes("stopped before any work on it began")], [1, false], "in the conversation once, as read");
    const { rows } = (await api("GET", `/runs/${id}/timeline`)).body;
    assert.equal(rows.filter((row) => row.kind === "user_message" && JSON.stringify(row).includes("typed before the Esc")).length, 1, "once on the timeline");
    await tui.close();
  });
}

test("out: a history's stopped answers are built again from their fields and each redacted whole; none go with a history withheld", () => {
  const of = (frame, cut = redact) => JSON.parse(claudeFrameOut({ history: [], open: false, ...frame }, cut, WITHHELD_ANSWER, () => []));
  assert.deepEqual(of({ stopped: [{ id: "u-1", text: "the key is hold-me", steered: ["u-2", 3], cwd: "/data" }, { id: "u-3", text: 5 }, "words"] }).stopped, [{ id: "u-1", text: "the key is [redacted]", steered: ["u-2"] }]);
  assert.equal(Object.hasOwn(of({ stopped: [] }), "stopped"), false);
  // One the redactor leaves no longer JSON has its words withheld.
  assert.deepEqual(of({ stopped: [{ id: "u-1", text: "a hold-me b" }] }, (text) => (text.startsWith("{") ? text.replaceAll("hold-me", '"') : text)).stopped, [{ id: "u-1", text: "[redacted]" }]);
  // With no word of the held values nothing can tell where one had begun: none is sent.
  assert.equal(JSON.parse(claudeFrameOut({ history: [], open: false, stopped: [{ id: "u-1", text: "the key" }] }, redact, WITHHELD_ANSWER)).stopped, undefined);
  // A value found only once two are side by side: the frame goes with no conversation at all.
  const across = (text) => (text.includes("left-half") && text.includes("right-half") ? text.replace(/left-half[\s\S]*right-half/, "[redacted]") : text);
  assert.deepEqual(of({ stopped: [{ id: "u-1", text: "left-half" }, { id: "u-2", text: "right-half" }] }, across), { history: [], open: false, error: HISTORY_WITHHELD });
});

/** What a client is sent of the history `frame`, by a redactor that holds `values`. */
const historySent = (frame, ...values) => {
  const { sent, hub } = screened(secretRedactor(values), undefined, values);
  hub.send({ history: [], open: false, ...frame });
  return JSON.parse(sent[0]);
};
const asks = (uuid, text) => ({ type: "user", uuid, message: { role: "user", content: text } });
const textsOf = (history) => history.filter((one) => one.type === "assistant").map((one) => one.message.content[0].text);

test("out: a value that goes on from a message into the stopped answer under it is covered in both, and so is one that goes on from a stopped answer into the next message", () => {
  const value = secret();
  const [head, tail] = [value.slice(0, 9), value.slice(9)];
  const history = [asks("u-1", "one"), line(`It is ${head}`), asks("u-2", "two"), line("Done.")];
  const into = historySent({ history, stopped: [{ id: "u-1", text: `${tail} and then some`, place: 2 }] }, value);
  assert.deepEqual([textsOf(into.history), into.stopped], [["It is [redacted]", "Done."], [{ id: "u-1", text: "[redacted] and then some" }]]);
  const outOf = historySent({ history: [asks("u-1", "one"), asks("u-2", "go on"), line(`${tail} it is.`)], stopped: [{ id: "u-1", text: `It is ${head}`, place: 1 }] }, value);
  assert.deepEqual([textsOf(outOf.history), outOf.stopped], [["[redacted] it is."], [{ id: "u-1", text: "It is [redacted]" }]]);
  // With no message above it, it is read as said by whoever said the one below.
  const said = (text) => { const one = line(text); return { ...one, message: { ...one.message, id: "said:m-1" } }; };
  const first = historySent({ history: [asks("u-1", "one"), asks("u-2", "go on"), said(`${tail} it is.`)], stopped: [{ id: "u-1", text: `It is ${head}`, place: 1 }] }, value);
  assert.deepEqual([textsOf(first.history), first.stopped], [["[redacted] it is."], [{ id: "u-1", text: "It is [redacted]" }]]);
  // Its place alone decides what it is read with.
  const apart = historySent({ history, stopped: [{ id: "u-2", text: "nothing of it", place: 4 }] }, value);
  assert.deepEqual([textsOf(apart.history), apart.stopped], [textsOf(history), [{ id: "u-2", text: "nothing of it" }]]);
});

test("out: a value begun above a stopped answer and cut in it by the stop is covered in every part, whatever was said after it", () => {
  const value = secret();
  const [first, second, third] = [value.slice(0, 5), value.slice(5, 9), value.slice(9, 20)];
  const shown = (history, stopped) => { const got = historySent({ history, stopped }, value, `https://hooks.example/${secret()}`); return [textsOf(got.history), (got.stopped ?? []).map((one) => one.text)]; };
  const after = [asks("u-2", "two"), line("Done.")];
  assert.deepEqual(shown([asks("u-1", "one"), line(`It is ${first}${second}`), ...after], [{ id: "u-1", text: third, place: 2 }]), [["It is [redacted]", "Done."], ["[redacted]"]]);
  assert.deepEqual(shown([asks("u-1", "one"), line(`It is ${first}`), line(second), ...after], [{ id: "u-1", text: third, place: 3 }]), [["It is [redacted]", "[redacted]", "Done."], ["[redacted]"]], "over two messages above");
  assert.deepEqual(shown([asks("u-1", "one"), ...after], [{ id: "u-1", text: `It is ${first}`, place: 1 }, { id: "u-1", text: `${second}${third}`, place: 1 }]), [["Done."], ["It is [redacted]", "[redacted]"]], "two at one place");
  // One the message after it does go on with is covered there too, however little of it was above.
  assert.deepEqual(shown([asks("u-1", "one"), line(`It is ${first}`), asks("u-2", "go on"), line(`${third}${value.slice(20)} it is.`)], [{ id: "u-1", text: second, place: 2 }]), [["It is [redacted]", "[redacted] it is."], ["[redacted]"]]);
  // A held address begins as any other does.
  assert.deepEqual(shown([asks("u-1", "one"), line("See https://"), ...after], [{ id: "u-1", text: "example.com/a-pa", place: 2 }]), [["See https://", "Done."], ["example.com/a-pa"]]);
});

test("out: a value the next answer goes on with after a stop is covered there too, in its pieces and whole; an answer that says it anew is shown", () => {
  const words = "some words of an answer ".repeat(20);
  for (const cut of [3, 9, 20]) {
    const value = secret();
    const { sent, hub } = screened(secretRedactor([value]), undefined, [value]);
    const live = (id, text) => { for (let at = 0; at < text.length; at += 9) hub.send({ live: { id, at: 0, text: text.slice(at, at + 9) } }); };
    const whole = (id, text) => hub.send({ message: { type: "assistant", uuid: `a-${id}`, message: { id, role: "assistant", content: [{ type: "text", text }] } } });
    hub.send({ history: [], open: true });
    live("m-1", `${words}The key is ${value.slice(0, cut)}`);
    hub.send({ message: { type: "result", subtype: "error_during_execution", uuid: "r-1" } });
    live("m-2", `${value.slice(cut)} is the rest. ${words}`);
    whole("m-2", `${value.slice(cut)} is the rest. ${words}`);
    assert.ok(!sent.join().includes(value.slice(cut, cut + 12)), `stopped after ${cut}`);
    assert.equal(JSON.parse(sent.at(-1)).message.message.content[0].text, `[redacted] is the rest. ${words}`);
    // Stopped again, before anything of a value; the next one is as it is.
    live("m-3", `${words}Now`);
    whole("m-4", "Now to the other part.");
    assert.equal(JSON.parse(sent.at(-1)).message.message.content[0].text, "Now to the other part.");
  }
});

test("out: a stopped answer's end is left out from where a value had begun in it, in any spelling; a key block with no end is covered", () => {
  const value = secret();
  const words = "some words of an answer ".repeat(20);
  // Followed by a message, so that its end is not the history's.
  const of = (text) => historySent({ history: [asks("u-1", "one"), asks("u-2", "two"), line("Done.")], stopped: [{ id: "u-1", text, place: 1 }] }, value).stopped;
  const spelled = { "as it is": (text) => text, percent: (text) => [...text].map((one) => `%${one.charCodeAt(0).toString(16)}`).join(""), base64: (text) => Buffer.from(text).toString("base64").replace(/=+$/, ""), hex: (text) => Buffer.from(text).toString("hex"), "a letter to a line": (text) => [...text].join("\n"), "broken in two": (text) => `${text.slice(0, 9)}\n${text.slice(9)}` };
  for (const [name, spell] of Object.entries(spelled)) for (const most of [MIN_SECRET + 1, 12, value.length - 1]) {
    assert.deepEqual(of(`${words}The key is ${spell(value.slice(0, most))}`), [{ id: "u-1", text: `${words}The key is ` }], `${name}, ${most} letters`);
  }
  // Said whole before, then begun again; and begun twice, the first one no longer than the second.
  assert.deepEqual(of(`${words}It is ${value}, so ${value.slice(0, 15)}`), [{ id: "u-1", text: `${words}It is [redacted], so ` }]);
  assert.equal(of(`${words}It is ${value.slice(0, 15)} no, ${value.slice(0, 11)}`)[0].text, `${words}It is `);
  const block = `${"-".repeat(5)}BEGIN ${"PRIVATE"} KEY${"-".repeat(5)}\n${randomBytes(48).toString("base64")}`;
  assert.equal(of(`${words}\n${block}`)[0].text, `${words}\n[redacted]`, "a key block with no end");
  assert.equal(of(`${words}KEY=${value.slice(0, 12)}`)[0].text, words, "with the word it stands in");
  // Nothing left of it: it isn't named at all.
  assert.equal(of(value.slice(0, 20)), undefined);
});

test("out: a stopped answer in which nothing had begun at its end is sent to its last letter, one that holds a whole value too", () => {
  const value = secret();
  const words = "some words of an answer ".repeat(20);
  // A held address begins as any other does.
  const of = (text) => historySent({ history: [asks("u-1", "one"), asks("u-2", "two"), line("Done.")], stopped: [{ id: "u-1", text, place: 1 }] }, value, `https://hooks.example/${secret()}`).stopped;
  for (const text of ["The kee", "It ends in a link: https://example.com/a-pa", `${words}See https://example.com/one and https://example.com/two, then the re`, `${words}and the last wor`]) assert.deepEqual(of(text), [{ id: "u-1", text }]);
  assert.deepEqual(of(`${words}The key is ${value}. That is all I c`), [{ id: "u-1", text: `${words}The key is [redacted]. That is all I c` }]);
  assert.deepEqual(of(`${words}Post it to https://hooks.exam`), [{ id: "u-1", text: `${words}Post it to ` }], "the held one");
});

test("the run's record: a person's stop alone leaves a stopped answer, under the first message its turn placed or carried again", () => {
  const rows = (...all) => all.map(([kind, data], at) => ({ id: at * 10 + 10, kind, data }));
  const turn = (words, end) => [[KINDS.message, { role: "person", text: "go" }], [KINDS.turnStart, {}], ...(words === undefined ? [] : [[KINDS.message, { role: "model", text: words }]]), [KINDS.turnEnd, end]];
  const byPerson = { status: "interrupted", byPerson: true };
  // Its cap (a stop no person made), an error, an answer that ended whole, and a stop before a word: none.
  const record = rows(...turn("one", byPerson), ...turn("capped", { status: "interrupted", stop: { code: "cap" } }), ...turn("failed", { status: "failed" }), ...turn("whole", { status: "completed" }), ...turn(undefined, byPerson), ...turn("two", byPerson));
  const turns = cliStoppedTurns(record);
  assert.deepEqual(turns.map((one) => one.text), ["one", "two"]);
  const effect = (id, name, ids) => ({ id, kind: "kernel.start", data: { name, input: { ids } } });
  const [one, two] = turns;
  // Between the end of the turn before and its own: the first placed; a recovery's carried ids where it placed none.
  assert.deepEqual(openedBy(turns, [effect(two.at - 1, "place", ["late"]), effect(one.after + 1, "place", ["first"]), effect(one.after + 2, "place", ["steer"]), effect(two.after + 1, "covers", ["carried"])]).map((each) => each.submission), ["first", "carried"]);
  assert.deepEqual(openedBy(turns, [effect(one.after + 1, "date", ["no"]), effect(two.at + 1, "place", ["after"])]), []);
});

/** A store whose journal is `conversations` (by id, each its entries oldest first), paged newest first as the store pages
 *  one. `page(id)` is told of each page asked of a conversation. */
const journalOf = (conversations, page = () => {}) => ({
  readJournal: () => ({
    scanConversations: async () => ({ items: Object.keys(conversations).map((id) => ({ id: Number(id) })) }),
    scanEntries: async ({ conversationId, order, minEntryId = 0, maxEntryId = Infinity }, limit, after) => {
      assert.equal(order, "descending");
      page(conversationId);
      const rows = conversations[conversationId].filter(({ id }) => id >= minEntryId && id <= maxEntryId && id < (after ?? Infinity)).reverse();
      const items = rows.slice(0, limit);
      return { items, ...(rows.length > limit ? { next: items.at(-1).id } : {}) };
    },
  }),
});

test("a run longer than a terminal's join reads: a stop at its end is shown, one at its beginning or cut by the bound is not, and no page past the bound is asked for", async () => {
  const root = [];
  const session = [];
  let id = 0;
  const put = (list, kind, data) => list.push({ id: (id += 1), kind, data });
  const turn = (submission, words, end) => {
    put(root, KINDS.message, { role: "person", text: "go" });
    put(root, KINDS.turnStart, {});
    put(session, "kernel.start", { name: "place", input: { ids: [submission] } });
    put(root, KINDS.message, { role: "model", text: words });
    put(root, KINDS.turnEnd, end);
  };
  const byPerson = { status: "interrupted", byPerson: true };
  const whole = (turns) => { for (let n = 0; n < turns; n += 1) turn(`w-${id}`, "whole", { status: "completed" }); };
  turn("early", "early words", byPerson);
  whole(300);
  // The bound falls between this one's start and its words.
  turn("halved", "halved words", byPerson);
  const late = STOPPED_READ_ENTRIES - 2 - 4;
  whole(Math.floor(late / 4));
  for (let n = 0; n < late % 4; n += 1) put(root, "agentrun.phase", {});
  turn("late", "late words", byPerson);
  assert.equal(root.filter((entry) => entry.id >= root.at(-STOPPED_READ_ENTRIES).id).at(0).data.role, "model", "cut inside the halved turn");
  const asked = [];
  assert.deepEqual(await attachStopped(journalOf({ 1: root, 2: session }, (of) => asked.push(of)), "run"), [{ submission: "late", text: "late words" }]);
  assert.deepEqual(asked, [...Array(10).fill(1), 2], "the root to its bound, the session back to the one stop shown");
  // Given up: no page after it.
  const gave = new AbortController();
  const pages = [];
  await assert.rejects(attachStopped(journalOf({ 1: root, 2: session }, (of) => pages.push(of) === 3 && gave.abort()), "run", gave.signal), { name: "AbortError" });
  assert.deepEqual(pages, [1, 1, 1]);
});

// An answer a person stops while it is written is not in Claude Code's transcript, so a history names it in a field of its
// own, off the run's record.
const STORY = "The keeper climbed the stairs at dusk.";

for (const [where, more] of [["in the runner", {}], ["in a run's own process", { childRuns: {} }]]) {
  test(`${where}: a terminal that joins after a stopped answer is told it, under the message its turn began with; a turn stopped before a word, and one that ended whole, add none`, { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
    // Enough past the story for the front to stream it while it holds back the tail for redaction.
    const written = (which) => `${STORY} ${which}: the key is ${KEY}. ${"more ".repeat(200)}`;
    const newest = (body) => JSON.stringify(body.messages.at(-1));
    const gateway = await startFauxGateway({
      hang: ({ body }) => newest(body).includes("think first"),
      begin: ({ body }) => newest(body).includes("tell the story"),
      text: ({ body }) => (newest(body).includes("tell the story") ? written(newest(body).includes("again") ? "two" : "one") : "Answered."),
    });
    t.after(() => gateway.close());
    withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: gateway.url, AGENT_MODEL: `anthropic/${MODEL}` }, ["AGENT_MODEL_BASE_URL", "AGENTRUN_EXPERIMENTAL_CODEX_TUI"]);
    // The runner's reads of a journal newest first, by the page a join's read of the stopped answers takes: while `holding`,
    // each is counted and waits.
    let holding;
    const watchRunnerStore = (opened) => {
      const read = opened.readJournal.bind(opened);
      opened.readJournal = (...args) => {
        const journal = read(...args);
        return new Proxy(journal, { get: (of, key) => (key !== "scanEntries" ? (typeof of[key] === "function" ? of[key].bind(of) : of[key]) : async (query, limit, ...rest) => {
          if (holding && query.order === "descending" && limit === 500) (holding.pages += 1), await holding.released;
          return of.scanEntries(query, limit, ...rest);
        }) });
      };
    };
    const { api, url, token, store } = await serve(t, { faux: undefined, watchRunnerStore, ...more });
    assert.equal((await api("POST", "/agents", agent("claude", { harness: "claude-agent", model: `anthropic/${MODEL}` }))).status, 201);
    const id = (await api("POST", "/agents/claude/runs", { input: { content: "" } })).body.run_id;
    await until(async () => (await store.agentAttaches.of(id)).some((row) => row.cli === "claude"), "the session's front handed over", 120_000);
    const tui = await attachClaude(t, url, token, id);
    await until(() => tui.got.some((f) => Array.isArray(f.history)), "its history first");
    const idle = () => until(async () => (await api("GET", `/runs/${id}`)).body.state === "idle", "the run between turns", 90_000);
    const asked = (words) => until(() => gateway.requests.some(({ method, body }) => method === "POST" && newest(body).includes(words)), `the model asked ${words}`, 120_000);
    const say = (words) => {
      const uuid = randomUUID();
      tui.send({ event: { type: "user", uuid, message: { role: "user", content: words } }, ack: uuid });
      return uuid;
    };
    const answered = async (words) => {
      const before = results(tui);
      say(words);
      await until(() => results(tui) > before, `${words} answered`, 120_000);
      await idle();
    };
    const stopped = async (words, inTheMiddle) => {
      const [before, live] = [results(tui), tui.got.filter((f) => f.live?.text).length];
      const uuid = say(words);
      await asked(words);
      if (inTheMiddle) await until(() => tui.got.filter((f) => f.live?.text).length > live, "the answer as it is written", 60_000);
      // Claude Code saves what it was sent a moment after it asks its model: a person's Esc comes later than that.
      await until(() => writtenDown(store, id, words), "its message in the CLI's own record", 60_000);
      const request_id = randomUUID();
      tui.send({ event: { type: "control_request", request_id, request: { subtype: "interrupt" } } });
      await until(() => results(tui) > before, "the stopped turn's end", 60_000);
      await idle();
      return uuid;
    };
    const joins = async () => {
      const later = await attachClaude(t, url, token, id);
      await until(() => later.got.some((f) => Array.isArray(f.history)), "its history");
      await later.close();
      return later.got.find((f) => Array.isArray(f.history));
    };
    const entry = (uuid, which) => ({ id: uuid, text: written(which).replace(KEY, "[redacted]") });

    await answered("say hello");
    assert.equal((await joins()).stopped, undefined, "nothing stopped yet");
    const one = await stopped("tell the story", true);
    const first = await joins();
    assert.deepEqual(first.stopped, [entry(one, "one")]);
    assert.ok(first.history.some((message) => message.type === "user" && message.uuid === one), "named as the history names it");
    await stopped("think first", false);
    assert.deepEqual((await joins()).stopped, [entry(one, "one")], "stopped before a word: none of its own");
    const two = await stopped("tell the story again", true);
    await answered("thank you");
    const last = await joins();
    assert.deepEqual(last.stopped, [entry(one, "one"), entry(two, "two")], "both, in order");
    assert.ok(!JSON.stringify(last).includes(KEY), "a value the run holds is covered");
    // A read that takes past the wait: the history goes without it, and the runner asks for no page after the one it was on.
    let release;
    holding = { pages: 0, released: new Promise((resolve) => (release = resolve)) };
    const without = await joins();
    assert.equal(without.stopped, undefined);
    release();
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    assert.equal(holding.pages, 1);
    holding = undefined;
    await tui.close();
  });
}

// A question asked while the run's session is held open (a browser is up): no line closes, so the terminals are told it
// by a frame of its own.
const FAUX_BROWSER = new URL("./fixtures/faux-browser.mjs", import.meta.url).pathname;
const WHICH = { questions: [{ question: "Which colour?", options: [{ label: "Blue" }, { label: "Green" }] }] };
const ASKS = "Which colour? [Blue, Green]";
const questions = (client) => client.got.filter((f) => f.question);
const turnEnds = (client) => client.got.filter((f) => f.message?.type === "result").map((f) => [f.message.subtype, f.message.is_error]);

for (const [where, more, names] of [["in the runner", {}, true], ["in a run's own process", { childRuns: {} }, true], ["in the runner, by a terminal that names no question", {}, false]]) {
  test(`${where}: a question asked while the run's session is held is told each terminal once, with its choices; the turn's end is no error, and the next message is the answer, once`, { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
    const fake = await fakeAnthropic({
      reply: (request) => request.text.includes("the colour is blue") ? { text: "Painted." } : { tool: Object.keys(request.results).length === 0 ? { name: "mcp__hands__snapshot", input: {} } : { name: "mcp__hands__ask_person", input: WHICH } },
    });
    t.after(() => fake.close());
    const log = join(await scratch(t), "browser.jsonl");
    withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: fake.url, AGENT_MODEL: `anthropic/${MODEL}`, BROWSERBASE_API_KEY: "fake-test-key", BROWSERBASE_PROJECT_ID: "fake-project", FAUX_BROWSER_LOG: log }, ["AGENT_MODEL_BASE_URL", "AGENTRUN_EXPERIMENTAL_CODEX_TUI"]);
    // The fake browser is read only beside the fake model's switch: the runner has both, or, for a run's own process,
    // that process alone (faux-browser-in-run.mjs). The model is the stand-in API either way.
    const envWith = more.childRuns
      ? { NODE_OPTIONS: `--import=${new URL("./fixtures/faux-browser-in-run.mjs", import.meta.url).href}` }
      : { AGENTRUN_SERVE_FAUX: new URL("./fixtures/faux-browse-ask-browse.mjs", import.meta.url).pathname, AGENTRUN_SERVE_FAUX_BROWSER: FAUX_BROWSER };
    const { api, url, token, store } = await serve(t, { faux: undefined, ...more, envWith });
    assert.equal((await api("POST", "/agents", agent("claude", { harness: "claude-agent", model: `anthropic/${MODEL}`, tools: ["browser", "ask_person"] }))).status, 201);
    const run = await api("POST", "/agents/claude/runs", { input: { content: "" } });
    assert.equal(run.status, 202, JSON.stringify(run.body));
    const id = run.body.run_id;
    await until(async () => (await store.agentAttaches.of(id)).some((row) => row.cli === "claude"), "the session's front handed over", 120_000);
    const written = async () => (await store.commands(id, 0)).filter((row) => row.kind === "steer").length;
    const tui = await attachClaude(t, url, token, id);
    await until(() => tui.got.some((f) => Array.isArray(f.history)), "its history first");
    let sent = 0;
    const say = async (client, content, asked) => {
      const ack = `a${++sent}`;
      client.send({ event: { type: "user", uuid: randomUUID(), message: { role: "user", content } }, ack, ...(names ? { question_asked_at: asked } : {}) });
      await until(() => client.got.some((f) => f.ack === ack), `${ack} answered`, 60_000);
      return client.got.find((f) => f.ack === ack).error?.message;
    };
    assert.equal(await say(tui, "paint it", null), undefined);
    await until(() => questions(tui).length >= 1, "the terminal is told the question", 120_000);
    const read = (await api("GET", `/runs/${id}`)).body;
    assert.deepEqual([read.status, read.pending?.question], ["input_required", ASKS]);
    const asked = read.pending.asked_at;
    assert.deepEqual(questions(tui), [{ question: { text: ASKS, asked_at: asked } }]);
    assert.deepEqual(turnEnds(tui), [["success", false]], "the turn cut at its question");
    // One that joins while it is held is told it too.
    const second = await attachClaude(t, url, token, id);
    await until(() => questions(second).length >= 1, "the second is told", 60_000);
    assert.deepEqual(questions(second), [{ question: { text: ASKS, asked_at: asked } }]);
    if (names) {
      // Words typed before the question was shown, or as the answer to another one, never answer it.
      const before = await written();
      for (const other of [null, "2026-01-01T00:00:00.000Z"]) assert.match(await say(second, "typed early", other), /^agentrun: your message was not sent: /, String(other));
      assert.match(await say(second, "typed early", null), /the run asks you: Which colour\? \[Blue, Green\] Your next message here is the answer\./);
      assert.equal(await written(), before, "nothing written");
    }
    assert.equal(await say(tui, "the colour is blue", asked), undefined);
    await until(() => said(tui, "assistant", "Painted.") && results(tui) >= 2, "the answer's turn", 120_000);
    if (names) assert.match(await say(second, "the colour is green", asked), /^agentrun: your message was not sent: the run has gone on/);
    await until(async () => (await api("GET", `/runs/${id}`)).body.state === "idle", "the run between turns", 60_000);
    assert.equal(fake.messages().filter((one) => one.text.includes("the colour is blue")).length, 1, "the answer reaches the model once");
    assert.ok(!fake.messages().some((one) => one.text.includes("typed early") || one.text.includes("green")));
    assert.deepEqual(turnEnds(tui), [["success", false], ["success", false]]);
    assert.equal(questions(tui).length, 1, "told once");
    const later = await attachClaude(t, url, token, id);
    await until(() => later.got.some((f) => Array.isArray(f.history)), "its history");
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    assert.deepEqual(questions(later), [], "answered: no longer said");
    await tui.close();
    await second.close();
    await later.close();
  });
}

// A person's `!command` is a Codex run's alone (cli-run-spec.ts: the shell and its row are offered where the run has a
// computer and bash, and never to Claude's screen, whose TUI refuses a `!command` itself). A claude-agent run with both
// still gives its clients none: whatever a client sends for one runs nothing in the computer and writes no row, while the
// model's own bash runs there.
test("a claude-agent run with a computer and bash granted gives its clients no !command shell: a Codex shell command, a control request naming a command, and a typed !command each run nothing; the model's bash runs", { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
  // The model's turn: a bash call of its own when the person asks for one, else words.
  const asked = (request) => JSON.stringify(request.messages.findLast((message) => message.role === "user")?.content ?? "");
  const fake = await fakeAnthropic({ reply: (request) => (Object.keys(request.results).length ? { text: "Ran it." } : asked(request).includes("use your bash") ? { tool: { name: "mcp__hands__bash", input: { command: "touch model-ran" } } } : { text: "Claude answered." }) });
  t.after(() => fake.close());
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: fake.url, AGENT_MODEL: `anthropic/${MODEL}` }, ["AGENT_MODEL_BASE_URL", "AGENTRUN_EXPERIMENTAL_CODEX_TUI"]);
  const data = join(await scratch(t), "agents");
  const { api, url, token, store } = await serve(t, { faux: undefined, data, computerForClaim: async (launch) => streamingSandbox(runFolder(data, launch.agentId, launch.runId)) });
  // Its revision and run written as the store keeps them (a start's own check asks a server box for bash, which a test
  // server has none of): on the runner's place, its claim handed the test's sandbox, so bash runs in that computer.
  await store.agents.create({ id: "claude", name: "claude" }, { id: "rev-cshell", kind: "agentic", body: { instructions: "Answer.", harness: "claude-agent", model: `anthropic/${MODEL}`, tools: ["bash"] } });
  const id = `run-cshell-${randomBytes(4).toString("hex")}`;
  await store.runs.create({ id, agentId: "claude", revisionId: "rev-cshell" }, { body: launchBody({ input: { content: "" }, title: "t", place: { mode: "runner" }, harness: "claude-agent", model: { provider: "anthropic", modelId: MODEL }, caller: "token:default" }) });
  const folder = runFolder(data, "claude", id);
  await until(async () => (await store.agentAttaches.of(id)).some((row) => row.cli === "claude"), "the session's front handed over", 120_000).catch(async (error) => assert.fail(`${error.message}: ${JSON.stringify((await api("GET", `/runs/${id}`)).body).slice(0, 1500)}`));
  const tui = await attachClaude(t, url, token, id);
  // A `!command` as Codex's TUI sends one, as a control request that names one, and as typed words.
  const ran = ["codex-ran", "control-ran", "typed-ran"];
  tui.ws.send(JSON.stringify({ id: "s1", method: "thread/shellCommand", params: { threadId: "any", command: `touch ${ran[0]}` } }));
  tui.send({ event: { type: "control_request", request_id: "r1", request: { subtype: "bash", command: `touch ${ran[1]}` } } });
  tui.send({ event: { type: "user", uuid: randomUUID(), message: { role: "user", content: [{ type: "text", text: `!touch ${ran[2]}` }] } }, ack: "u1" });
  const answered = () => tui.got.some((f) => f.message?.response?.request_id === "r1") && tui.got.some((f) => f.ack === "u1") && results(tui) >= 1;
  await until(() => answered() || ran.some((name) => existsSync(join(folder, name))), "each one answered", 120_000);
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  assert.deepEqual(ran.filter((name) => existsSync(join(folder, name))), [], "a person's command ran in the computer");
  assert.ok(Array.isArray(tui.got[0]?.history), "Claude's screen: its history first");
  assert.ok(!tui.got.some((f) => f.id === "s1" || f.method !== undefined), `the Codex shell command was answered: ${JSON.stringify(tui.got).slice(0, 1500)}`);
  const control = tui.got.find((f) => f.message?.response?.request_id === "r1").message.response;
  assert.deepEqual([control.subtype, control.error], ["error", CLAUDE_ATTACH_NOT_OFFERED], "the control request refused in words");
  assert.equal(tui.got.find((f) => f.ack === "u1").error, undefined, "the typed words taken as the run's message");
  assert.ok(asked(fake.messages().at(-1)).includes(`!touch ${ran[2]}`), "the model read them as words");
  // The run has the computer and bash a person's command would have needed: the model is offered bash, and it runs there.
  assert.ok(fake.messages().at(-1).tools.includes("mcp__hands__bash"), "the model is offered bash");
  tui.send({ event: { type: "user", uuid: randomUUID(), message: { role: "user", content: [{ type: "text", text: "use your bash" }] } }, ack: "u2" });
  await until(() => results(tui) >= 2, "the model's turn ends", 120_000);
  assert.ok(existsSync(join(folder, "model-ran")), "the model's bash ran in the computer");
  const rows = (await api("GET", `/runs/${id}/timeline`)).body.rows ?? [];
  assert.deepEqual(rows.filter((row) => row.source === "user_shell"), [], "a person's command on the run's timeline");
});

for (const [where, more] of [["in the runner", {}], ["in a run's own process", { childRuns: {} }]]) {
  test(`${where}: a Claude terminal's \`@\` is offered a file the run's tool made, from the run's folder as its tools name it, and starts no computer`, { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
    const fake = await fakeAnthropic({ reply: (request) => (Object.keys(request.results).length ? { text: "Made it." } : { tool: { name: "mcp__hands__bash", input: { command: "mkdir -p src && touch src/alpha.ts" } } }) });
    t.after(() => fake.close());
    withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: fake.url, AGENT_MODEL: `anthropic/${MODEL}` }, ["AGENT_MODEL_BASE_URL", "AGENTRUN_EXPERIMENTAL_CODEX_TUI"]);
    const data = join(await scratch(t), "agents");
    // A sandbox made at the run's first tool call of it, as a runner's claim makes one (LazySandbox).
    let made = false;
    let makes = 0;
    const computerForClaim = async (launch) => {
      const claimed = streamingSandbox(runFolder(data, launch.agentId, launch.runId));
      let setUp;
      const lazy = { made: () => made, make: async () => ((makes += 1), made || (await setUp(claimed.computer.computer), (made = true)), claimed.computer.computer.id), starting: async () => {}, setUp: (step) => void (setUp = step) };
      return { ...claimed, computer: { ...claimed.computer, lazy } };
    };
    const { api, url, token, store } = await serve(t, { faux: undefined, data, computerForClaim, ...more });
    await store.agents.create({ id: "claude", name: "claude" }, { id: "rev-files", kind: "agentic", body: { instructions: "Answer.", harness: "claude-agent", model: `anthropic/${MODEL}`, tools: ["bash"] } });
    const id = `run-files-${randomBytes(4).toString("hex")}`;
    await store.runs.create({ id, agentId: "claude", revisionId: "rev-files" }, { body: launchBody({ input: { content: "" }, title: "t", place: { mode: "runner" }, harness: "claude-agent", model: { provider: "anthropic", modelId: MODEL }, caller: "token:default" }) });
    await until(async () => (await store.agentAttaches.of(id)).some((row) => row.cli === "claude"), "the session's front handed over", 120_000).catch(async (error) => assert.fail(`${error.message}: ${JSON.stringify((await api("GET", `/runs/${id}`)).body).slice(0, 1500)}`));
    const tui = await attachClaude(t, url, token, id);
    const ask = async (requestId) => {
      tui.send({ event: { type: "control_request", request_id: requestId, request: { subtype: "file_suggestions", query: "al" } } });
      const answer = () => tui.got.find((f) => f.message?.response?.request_id === requestId)?.message.response;
      await until(answer, "the names");
      return answer();
    };
    assert.deepEqual(await ask("r0"), { subtype: "success", request_id: "r0", response: { suggestions: [], cwd: "/workspace" } }, "no computer yet");
    assert.equal(makes, 0, "the list made a computer");
    tui.send({ event: { type: "user", uuid: randomUUID(), message: { role: "user", content: [{ type: "text", text: "make the file" }] } }, ack: "u1" });
    await until(() => results(tui) >= 1, "the model's turn ends", 120_000);
    const timeline = async () => (await api("GET", `/runs/${id}/timeline`)).body.rows.map((row) => row.kind);
    // The turn's last rows land a moment after the client hears its end.
    await until(async () => { const kinds = await timeline(); return kinds.includes("final_answer") && kinds.includes("usage"); }, "the turn's rows");
    const rows = await timeline();
    assert.deepEqual(await ask("r1"), { subtype: "success", request_id: "r1", response: { suggestions: [{ path: "src/alpha.ts" }], cwd: "/workspace" } });
    assert.deepEqual(await timeline(), rows, "nothing written on the run's timeline");
    assert.equal(fake.messages().length, 2, "no turn of the model's");
  });
}

test("the list of background commands reaches a client rebuilt from its fields, each description redacted; a stop_task request is refused in words", async () => {
  const redact = (text) => text.replaceAll("hunter2", "[redacted]");
  const out = claudeFrameOut({ message: { type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "1", task_type: "x", description: "run --token hunter2", extra: 1 }] } }, redact, "withheld");
  assert.deepEqual(JSON.parse(out), { message: { type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "1", task_type: "local_bash", description: "run --token [redacted]" }] } });
  assert.equal(claudeFrameOut({ message: { type: "system", subtype: "init" } }, redact, "withheld"), undefined, "no other system message");
  assert.deepEqual(claudeFrameIn(JSON.stringify({ ack: "a", event: { type: "control_request", request_id: "r1", request: { subtype: "stop_task", task_id: "1" } } }), false).event.request, { subtype: "stop_task", task_id: "1" });
});

test("the runner's own words reach a client as a notice, live and in the history, redacted as any message is", () => {
  const redact = (text) => text.replaceAll("hunter2", "[redacted]");
  const said = { type: "system", subtype: "informational", level: "info", content: "Background process 1 ended: hunter2", uuid: "n1", session_id: "s" };
  const shown = { ...said, content: "Background process 1 ended: [redacted]" };
  assert.deepEqual(JSON.parse(claudeFrameOut({ message: said }, redact, "withheld")), { message: shown });
  assert.deepEqual(JSON.parse(claudeFrameOut({ history: [said, { type: "system", subtype: "init" }], open: false }, redact, "withheld")).history, [shown]);
});

test("a request the run's cap refused is shown to a Claude terminal as a pause with no figure, live and in the history; the model's own text is left alone", () => {
  const redact = (text) => text;
  const refusal = { type: "assistant", uuid: "a1", message: { model: "<synthetic>", role: "assistant", content: [{ type: "text", text: `API Error: 400 refused before it was sent: spend_cap_reached (out of budget): Not sent: this run has spent $0.39 of its $0.53 cap. Raise the cap to at least $0.90${CAP_FINAL}` }] } };
  const model = { type: "assistant", uuid: "a2", message: { model: "m", role: "assistant", content: [{ type: "text", text: "I mention spend_cap_reached and $0.39." }] } };
  const text = (out) => JSON.parse(out).message?.message?.content[0].text ?? JSON.parse(out).history.map((one) => one.message.content[0].text);
  assert.equal(text(claudeFrameOut({ message: refusal }, redact, "w")), "Paused at the run's cap.");
  const forGood = { ...refusal, message: { ...refusal.message, content: [{ type: "text", text: "API Error: 400 spend_cap_reached: Not sent: the next model request's model has no price here, so the run's cap of $0.53 cannot be kept: the run is out of budget." }] } };
  const final = { ...forGood, message: { ...forGood.message, content: [{ type: "text", text: `${forGood.message.content[0].text}${CAP_FINAL}` }] } };
  assert.equal(text(claudeFrameOut({ message: final }, redact, "w")), "The run's cap stopped this request.");
  assert.equal(text(claudeFrameOut({ message: forGood }, redact, "w")), "The run's cap stopped this request.", "no pause is said where none waits");
  assert.deepEqual(text(claudeFrameOut({ history: [refusal, model], open: false }, redact, "w")), ["Paused at the run's cap.", "I mention spend_cap_reached and $0.39."]);
});

test("a request refused because the run parked is shown to a Claude terminal as a pause that names no reason, live and in the history; the model's own text is left alone", () => {
  const redact = (text) => text;
  const words = "API Error: 400 refused before it was sent: the run parked before the request could be sent";
  const refusal = { type: "assistant", uuid: "a1", message: { model: "<synthetic>", role: "assistant", content: [{ type: "text", text: words }] } };
  const model = { type: "assistant", uuid: "a2", message: { model: "m", role: "assistant", content: [{ type: "text", text: words }] } };
  const text = (out) => JSON.parse(out).message?.message?.content[0].text ?? JSON.parse(out).history.map((one) => one.message.content[0].text);
  assert.equal(text(claudeFrameOut({ message: refusal }, redact, "w")), "The run paused before this request was sent.");
  assert.equal(text(claudeFrameOut({ message: model }, redact, "w")), words);
  assert.deepEqual(text(claudeFrameOut({ history: [refusal, model], open: false }, redact, "w")), ["The run paused before this request was sent.", words]);
});

test("a run stopped for good for another reason than its cap is shown to a Claude terminal as stopped, never the cap's doing, live and in the history", () => {
  const redact = (text) => text;
  const words = `API Error: 400 refused before it was sent: computer_unavailable: the run's computer could not be started${CAP_FINAL}`;
  const refusal = { type: "assistant", uuid: "a1", message: { model: "<synthetic>", role: "assistant", content: [{ type: "text", text: words }] } };
  const said = "The run stopped before this request was sent.";
  assert.equal(JSON.parse(claudeFrameOut({ message: refusal }, redact, "w")).message.message.content[0].text, said);
  assert.deepEqual(JSON.parse(claudeFrameOut({ history: [refusal], open: false }, redact, "w")).history.map((one) => one.message.content[0].text), [said]);
});

// A held run with nothing to do pauses (idle-pause.ts), on Claude Code's TUI as on Codex's. Its bound shortened.
const IDLE = 4_000;

/** The reads a host makes of a paused run, over and over: each says it is paused (the light list from the moment it
 *  parks, before any list has built its listing again), and none of them wakes it. */
async function readPaused({ api, store }, id) {
  const { epoch } = await store.runs.get(id);
  for (let i = 0; i < 3; i++) {
    const light = (await api("GET", "/runs?status=working&view=light")).body.working.find((one) => one.run_id === id);
    assert.deepEqual([light?.status, light?.state, light?.held, light?.idle_paused], ["working", "idle", false, true], `the light list: ${JSON.stringify(light)}`);
    const run = (await api("GET", `/runs/${id}`)).body;
    assert.deepEqual([run.status, run.idle_paused, run.claim], ["working", true, null]);
    assert.equal((await api("GET", `/runs/${id}/timeline`)).status, 200);
    assert.equal((await api("GET", "/runs")).body.runs.find((one) => one.run_id === id).idle_paused, true, "the list");
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  const after = await store.runs.get(id);
  assert.deepEqual([after.state, after.epoch], ["parked", epoch], "a plain read woke it");
}

/** A claude-agent run with bash and background commands, held for a TUI: each of its claims handed a box of its own over
 *  the run's folder. `say` runs a model turn on a message holding the word: a command, else words. */
async function idleClaude(t, launch = {}, { tools = [], ...more } = {}) {
  const asked = (request) => JSON.stringify(request.messages.findLast((message) => message.role === "user")?.content ?? "");
  const commands = { "write them": ["bash", "echo one > changed.txt && echo two >> changed.txt && echo new > untracked.txt"], "read them": ["bash", "cat changed.txt untracked.txt > read-back.txt"], "start the watcher": ["bash_background", "sleep 15; touch watcher-done"], "start the sleeper": ["bash_background", "exec sleep 600"] };
  let release;
  const hung = new Promise((resolve) => (release = resolve));
  const fake = await fakeAnthropic({ reply: (request) => {
    // Only the turn that says it is held: the next message may carry its words, marked stopped (kernel drive.ts stoppedLine).
    if (asked(request).includes("hang here") && !asked(request).includes("was stopped before") && !Object.keys(request.results).length) return { hold: hung, then: { text: "Late." } };
    if (asked(request).includes("set a wake") && !Object.keys(request.results).length) return { tool: { name: "mcp__hands__wake", input: { action: "set", reason: "Look again.", in_s: 36_000 } } };
    const command = Object.keys(commands).find((word) => asked(request).includes(word));
    return Object.keys(request.results).length || !command ? { text: "Claude answered." } : { tool: { name: `mcp__hands__${commands[command][0]}`, input: { command: commands[command][1] } } };
  } });
  t.after(() => (release(), fake.close()));
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: fake.url, AGENT_MODEL: `anthropic/${MODEL}`, AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, attachGraceMs: 2_000, attachIdleMs: IDLE }) }, ["AGENT_MODEL_BASE_URL", "AGENTRUN_EXPERIMENTAL_CODEX_TUI"]);
  const data = join(await scratch(t), "agents");
  const boxes = [];
  let lose;
  const server = await serve(t, { faux: undefined, data, ...more, computerForClaim: async (launch, _store, deps) => {
    boxes.push(launch.epoch);
    const box = streamingSandbox(runFolder(data, launch.agentId, launch.runId));
    lose = async () => {
      const calls = box.computer.computer.overrides;
      assert.ok(calls["process.list"]().processes.some((one) => one.running && one.argv[4] === "1"));
      calls["process.list"] = () => { throw new Error("sandbox lost"); };
      await box.release();
      await deps.onSandboxLost?.();
    };
    return box;
  } });
  await releasedRunners(server);
  await server.store.agents.create({ id: "claude", name: "claude" }, { id: "rev-idle", kind: "agentic", body: { instructions: "Answer.", harness: "claude-agent", model: `anthropic/${MODEL}`, tools: ["bash", "bash_background", ...tools] } });
  const id = `run-idle-${randomBytes(4).toString("hex")}`;
  await server.store.runs.create({ id, agentId: "claude", revisionId: "rev-idle" }, { body: launchBody({ ...launch, input: { content: "" }, title: "t", place: { mode: "runner" }, harness: "claude-agent", model: { provider: "anthropic", modelId: MODEL }, caller: "token:default" }) });
  await until(async () => (await server.store.agentAttaches.of(id)).some((row) => row.cli === "claude"), "the session's front handed over", 120_000);
  const row = () => server.store.runs.get(id);
  const paused = () => until(async () => {
    const now = await row();
    return now.state === "parked" && /^Paused after/.test(now.summary ?? "") && (await server.api("GET", `/runs/${id}`)).body.claim === null;
  }, "the run paused and released", 90_000);
  const send = (client, text) => client.send({ event: { type: "user", uuid: randomUUID(), message: { role: "user", content: [{ type: "text", text }] } }, ack: randomUUID() });
  const askedWith = (words) => fake.messages().filter((request) => !Object.keys(request.results).length && asked(request).includes(words)).length;
  return { ...server, id, fake, boxes, row, paused, send, askedWith, release: () => release(), lose: () => lose(), folder: runFolder(data, "claude", id) };
}

test("an idle claude-agent run pauses with its TUI open; a message wakes it once, the same conversation and its changed and untracked files there in a new box", { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
  const run = await idleClaude(t);
  const { api, url, token, id } = run;
  const tui = await attachClaude(t, url, token, id);
  const closed = once(tui.ws, "close");
  run.send(tui, "write them");
  await until(() => results(tui) >= 1, "the turn that writes", 60_000);
  const [code, reason] = await closed;
  assert.deepEqual([code, String(reason)], [1000, "the run is paused"]);
  await run.paused();
  const paused = (await api("GET", `/runs/${id}`)).body;
  assert.deepEqual([paused.status, paused.state, paused.idle_paused, paused.claim], ["working", "idle", true, null], JSON.stringify(paused));
  await readPaused(run, id);
  const boxes = run.boxes.length;
  assert.equal((await api("POST", `/runs/${id}/messages`, { content: "read them", expect_mode: "steer" })).status, 202);
  await until(() => existsSync(join(run.folder, "read-back.txt")), "the woken turn's command", 120_000);
  assert.equal((await api("GET", `/runs/${id}`)).body.idle_paused, undefined, "gone once woken");
  assert.ok(run.boxes.length > boxes, "a new box");
  await run.paused();
  assert.equal(await readFile(join(run.folder, "read-back.txt"), "utf8"), "one\ntwo\nnew\n");
  assert.ok(JSON.stringify(run.fake.messages().at(-1).body.messages).includes("write them"), "the same conversation");
  assert.equal(run.askedWith("read them"), 1, "the message ran once");
  // A trigger's message, which answers no person, wakes it too.
  await run.store.command(id, { kind: "steer", body: { text: "trigger words", message_id: randomUUID(), answers: false, origin: { kind: "trigger", trigger_id: "trigger-1", source: "webhook", owner: false } } });
  await until(() => run.askedWith("trigger words") === 1, "the trigger's message on the model", 120_000);
  await run.paused();
  assert.equal(run.askedWith("trigger words"), 1, "it ran once");
  // A keyed steer wakes it too, once.
  const keyed = () => api("POST", `/runs/${id}/messages`, { content: "keyed words", expect_mode: "steer" }, { "idempotency-key": "keyed-once" });
  assert.equal((await keyed()).status, 202);
  await until(() => run.askedWith("keyed words") === 1, "the keyed message on the model", 120_000);
  await run.paused();
  assert.equal((await keyed()).headers.get("idempotent-replayed"), "true");
  assert.equal(run.askedWith("keyed words"), 1, "it ran once");
});

/** A claude-agent run whose first turn its TUI's Esc stopped, then paused: the run, its claim and its model requests. */
async function claudePausedAfterEsc(t, launch, more, before) {
  const run = await idleClaude(t, launch, more);
  const tui = await attachClaude(t, run.url, run.token, run.id);
  run.send(tui, "hang here");
  await until(() => run.askedWith("hang here") === 1, "the turn's model request", 120_000);
  await before?.(run);
  tui.send({ event: { type: "control_request", request_id: "esc-1", request: { subtype: "interrupt" } } });
  await run.paused();
  const { epoch } = await run.row();
  const pausedAgain = async () => {
    await until(async () => (await run.row()).epoch > epoch, "claimed again", 120_000);
    await run.paused();
    await new Promise((resolve) => setTimeout(resolve, 6_000)); // a turn sent twice goes out on a later claim
    await run.paused();
  };
  return { run, requests: run.fake.messages().length, pausedAgain };
}

test("a message after an Esc and a pause runs once on claude-agent, and the stopped turn never comes back", { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
  const { run, requests, pausedAgain } = await claudePausedAfterEsc(t);
  assert.equal((await run.api("POST", `/runs/${run.id}/messages`, { content: "after esc" })).status, 202);
  await pausedAgain();
  assert.deepEqual([run.askedWith("after esc"), run.fake.messages().length - requests], [1, 1]);
  // Esc can land before the transcript's line for the stopped message reaches the log: its words then go ahead of this
  // one, said to be stopped. Never as a turn of their own.
  const sent = JSON.stringify(run.fake.messages().at(-1).body.messages.findLast((message) => message.role === "user").content);
  assert.ok(!sent.includes("hang here") || sent.includes("was stopped before any work on it began"), sent);
});

test("a claude-agent run with the tool wake, stopped right after its first message: the model is not asked, and the next message is sent with the stopped words", { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
  withEnv(t, { AGENTRUN_RUN_WAKES: "1" });
  const run = await idleClaude(t, {}, { tools: ["wake"] });
  const tui = await attachClaude(t, run.url, run.token, run.id);
  run.send(tui, "hang here");
  tui.send({ event: { type: "control_request", request_id: "esc-1", request: { subtype: "interrupt" } } });
  await run.paused();
  assert.equal(run.fake.messages().length, 0, "the model is not asked");
  assert.equal((await run.api("POST", `/runs/${run.id}/messages`, { content: "after esc" })).status, 202);
  await until(() => run.askedWith("after esc") === 1, "the next message on the model", 120_000);
  await run.paused();
  assert.deepEqual([run.askedWith("after esc"), run.askedWith("hang here"), run.askedWith("was stopped before any work on it began")], [1, 1, 1], "one request, with the stopped words and the note");
});

test("a raise of a claude-agent run paused after an Esc sends the model nothing", { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
  const { run, requests, pausedAgain } = await claudePausedAfterEsc(t, { maxCostUsd: 2 });
  const raised = await run.api("PATCH", `/runs/${run.id}`, { max_cost_usd: 5 });
  assert.equal(raised.status, 200, JSON.stringify(raised.body));
  await pausedAgain();
  assert.equal(run.fake.messages().length, requests);
});

test("a message sent as a claude-agent run parks is run once", { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
  const run = await idleClaude(t);
  const { api, url, token, id } = run;
  const tui = await attachClaude(t, url, token, id);
  const closed = once(tui.ws, "close");
  run.send(tui, "hello");
  await until(() => results(tui) >= 1, "its turn", 120_000);
  await closed;
  assert.equal((await api("POST", `/runs/${id}/messages`, { content: "as it parks", expect_mode: "steer" })).status, 202);
  await until(() => run.askedWith("as it parks") === 1, "the message on the model", 120_000);
  await run.paused();
  assert.equal(run.askedWith("as it parks"), 1);
});

test("a stop ends a paused claude-agent run at once, and a steer after it is refused", { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
  const run = await idleClaude(t);
  const { api, url, token, id } = run;
  const tui = await attachClaude(t, url, token, id);
  run.send(tui, "hello");
  await until(() => results(tui) >= 1, "its turn", 120_000);
  await run.paused();
  assert.ok([200, 202].includes((await api("POST", `/runs/${id}/stop`)).status));
  await until(async () => ["stopped", "ended"].includes((await run.row()).state), "the paused run ended", 5_000);
  const stopped = (await api("GET", `/runs/${id}`)).body;
  assert.deepEqual([stopped.status, stopped.pending, stopped.idle_paused], ["input_required", { kind: "stopped" }, undefined]);
  const late = await api("POST", `/runs/${id}/messages`, { content: "too late", expect_mode: "steer" });
  assert.equal(late.status >= 400, true, JSON.stringify(late.body));
  assert.equal(run.askedWith("too late"), 0);
});

for (const [where, more] of [["in the runner", {}], ["in a run's own process", { childRuns: {} }]]) {
  test(`${where}: Claude Code hears once when a live background command loses its sandbox`, { timeout: 150_000 }, async (t) => {
    const run = await idleClaude(t, {}, more);
    const tui = await attachClaude(t, run.url, run.token, run.id);
    run.send(tui, "start the watcher");
    await until(() => results(tui) >= 1, "the turn that started the command", 120_000);
    await run.lose();
    await until(() => run.askedWith("Background process 1 ended: its computer was lost.") === 1, "the loss turn", 12_000);
    await run.paused();
    assert.equal(run.askedWith("Background process 1 ended"), 1);
  });
}

test("a claude-agent run with a background command running does not pause until it ends", { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
  const run = await idleClaude(t);
  const tui = await attachClaude(t, run.url, run.token, run.id);
  run.send(tui, "start the watcher");
  await until(() => results(tui) >= 1, "its turn", 120_000);
  await new Promise((resolve) => setTimeout(resolve, IDLE * 2));
  assert.equal((await run.row()).state, "running", "held while the command runs");
  await until(() => existsSync(join(run.folder, "watcher-done")), "the command ends", 60_000);
  await run.paused();
  assert.equal(run.askedWith("Background process 1 ended"), 1, "told before the pause");
});

test("a claude-agent run whose TUI closed on a running background command stays until it ends, tells the model, then ends", { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
  const run = await idleClaude(t);
  const tui = await attachClaude(t, run.url, run.token, run.id);
  run.send(tui, "start the watcher");
  await until(() => results(tui) >= 1, "its turn", 120_000);
  tui.ws.close();
  await new Promise((resolve) => setTimeout(resolve, IDLE * 2));
  assert.equal((await run.row()).state, "running", "held while the command runs");
  await until(async () => (await run.row()).state === "ended", "the run ends", 90_000);
  assert.ok(existsSync(join(run.folder, "watcher-done")), "the command ran to its end");
  assert.equal(run.askedWith("Background process 1 ended"), 1);
});

for (const [where, more] of [["in the runner", {}], ["in a run's own process", { childRuns: {} }]]) {
  test(`${where}: the TUI's stop of a background command the run started stops it, and the turn in flight ends as it would have; a person who may not attach stops nothing`, { timeout: 150_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
    // A launch hook's host fronts this server: a member it has not let in attaches to nothing (message-check.ts memberAttach).
    const run = await idleClaude(t, {}, { ...more, launchHook: { url: "http://127.0.0.1:9/hook", secret: mintSecret() } });
    const tui = await attachClaude(t, run.url, run.token, run.id);
    run.send(tui, "start the sleeper");
    await until(() => results(tui) >= 1, "the turn that started the command", 120_000);
    const listed = () => tui.got.findLast((f) => f.message?.subtype === "background_tasks_changed").message.tasks.map((one) => one.task_id);
    await until(() => listed().join() === "1", "the command listed", 10_000);
    run.send(tui, "hang here");
    await until(() => run.askedWith("hang here") === 1, "a turn in flight", 60_000);
    const member = new WebSocket(`${run.url.replace(/^http/, "ws")}/v2/runs/${run.id}/attach/claude`, { headers: { authorization: `Bearer ${run.token}`, "AgentRun-Caller": "person-1" } });
    t.after(() => member.terminate());
    member.on("error", () => {});
    const status = await new Promise((resolve) => (member.once("unexpected-response", (_req, res) => resolve(res.statusCode)), member.once("open", () => resolve(101))));
    assert.equal(status, 403, "no socket to send a stop_task on");
    const stop = async (request_id, task_id) => {
      tui.send({ event: { type: "control_request", request_id, request: { subtype: "stop_task", task_id } } });
      await until(() => tui.got.some((f) => f.message?.response?.request_id === request_id), `${request_id} answered`, 20_000);
      return tui.got.find((f) => f.message?.response?.request_id === request_id).message.response;
    };
    assert.deepEqual(await stop("s0", "7"), { subtype: "error", request_id: "s0", error: "agentrun: this run has no such background command" });
    assert.deepEqual(await stop("s1", "1"), { subtype: "success", request_id: "s1" });
    await until(() => listed().length === 0, "the list without it", 10_000);
    assert.equal(results(tui), 1, "the turn in flight goes on");
    run.release();
    await until(() => results(tui) >= 2 && said(tui, "assistant", "Late."), "the turn in flight ends as it would have", 60_000);
    const requests = run.fake.messages().length;
    await run.paused();
    assert.equal(run.fake.messages().length, requests, "no request for the stop");
    // The run paused in between, so another claim says it, from the run's record.
    assert.equal((await run.api("POST", `/runs/${run.id}/messages`, { content: "and now", expect_mode: "steer" })).status, 202);
    await until(() => run.askedWith("and now") === 1, "the next message on the model", 120_000);
    const STOPPED = "background process 1 was stopped by the person at the terminal.";
    assert.ok(tui.got.every((f) => f.message?.type !== "result" || f.message.is_error !== true), "no turn was stopped");
    const last = JSON.stringify(run.fake.messages().at(-1).body.messages);
    assert.equal(last.split(STOPPED).length - 1, 1, "told once");
    assert.ok(!last.includes("its computer was lost"), "nothing else is said of it");
  });
}

// A runner that closes hands a run on at rest (Loop.heldForClients), whatever command it left in the background; a turn
// that works with Claude Code attached ends first.
for (const [name, words] of [["at rest with a background command running: handed on at once", "start the watcher"], ["its turn in flight: the turn ends first", "hang here"]]) {
  test(`a runner closing on a claude-agent run in its own process with its TUI attached, ${name}`, { timeout: 180_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
    const events = [];
    const run = await idleClaude(t, {}, { childRuns: {}, runnerTiming: { drainMs: 60_000 }, onEvent: (event) => void events.push(event) });
    const tui = await attachClaude(t, run.url, run.token, run.id);
    run.send(tui, words);
    const working = words === "hang here";
    if (working) await until(() => run.askedWith(words) === 1, "the turn in flight", 60_000);
    else await until(() => results(tui) >= 1, "the turn that started the command", 120_000);
    // The process's word of its clients crosses its channel apart from the client's own frames.
    await new Promise((resolve) => setTimeout(resolve, 500));
    const from = Date.now();
    const closing = run.closeRunner();
    if (working) {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      assert.ok((await run.row()).runner !== null, "held while its turn works");
      run.release();
    }
    await closing;
    assert.ok(Date.now() - from < 45_000, "handed on at rest, not at the drain's bound");
    const now = await run.row();
    assert.deepEqual([now.state, now.runner], ["running", null], "released still running");
    assert.deepEqual(events.filter((event) => event.type === "drained").map(({ held, left }) => [held, left]), working ? [[1, 0]] : []);
    if (working) assert.ok(said(tui, "assistant", "Late."), "the TUI heard the turn's answer");
    assert.equal(run.askedWith(words), 1, "its request sent once");
  });
}

/** Every process below this one that still runs, as a machine's stop finds them. */
function processesBelow() {
  const all = readdirSync("/proc").filter((name) => /^\d+$/.test(name)).flatMap((name) => {
    try {
      const status = readFileSync(`/proc/${name}/status`, "utf8");
      return /^State:\s+[ZX]/m.test(status) ? [] : [[Number(name), Number(/^PPid:\s+(\d+)/m.exec(status)?.[1])]];
    } catch {
      return [];
    }
  });
  const found = [process.pid];
  for (let i = 0; i < found.length; i++) found.push(...all.filter(([, parent]) => parent === found[i]).map(([pid]) => pid));
  return found.slice(1);
}

// The runner stops the run at the drain's bound while the machine's stop ends the run's processes: either alone hands it back.
test("a claude-agent run whose turn works with its TUI attached at the drain's bound, its machine stopped there: handed back once, its turn left open, and the next runner goes on with it, the cut request asked once more", { timeout: 240_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
  const events = [];
  let signalled = 0;
  const run = await idleClaude(t, {}, { childRuns: {}, runnerTiming: { drainMs: 2_000 }, onEvent: (event) => {
    events.push(event);
    // The drain is over, no loop stopped yet: every process on the machine is told to end.
    if (event.type === "drained") for (const pid of processesBelow()) try { process.kill(pid, "SIGTERM"); signalled++; } catch { /* gone */ }
  } });
  const tui = await attachClaude(t, run.url, run.token, run.id);
  run.send(tui, "hang here");
  await until(() => run.askedWith("hang here") === 1, "the turn in flight", 60_000);
  // The process's word of its clients crosses its channel apart from the client's own frames.
  await new Promise((resolve) => setTimeout(resolve, 500));
  const count = async (kind) => (await journalRecords(run.store.readJournal(run.id), BACKGROUND_CONTEXT)).entries.filter((entry) => entry.kind === kind).length;
  const handBacks = async () => {
    const db = await raw(join(run.data, "store.sqlite"), { readOnly: true });
    try {
      return (await db.all("SELECT epoch FROM hand_backs WHERE run_id = ?", run.id)).length;
    } finally {
      await db.close();
    }
  };
  await run.closeRunner();
  assert.ok(signalled >= 2, `the run's process and Claude Code were both signalled: ${signalled}`);
  assert.deepEqual(events.filter((event) => event.type === "drained").map(({ held, left }) => [held, left]), [[1, 1]], "still at work at the bound");
  assert.deepEqual(events.filter((event) => event.type === "handed-back").map(({ cause }) => cause), ["drain"], "handed back once");
  assert.deepEqual([events.filter((event) => event.type === "released").length, await handBacks()], [1, 1], "released once, and one hand-back in the store");
  const now = await run.row();
  assert.deepEqual([now.state, now.runner], ["running", null], `still running: ${now.summary}`);
  assert.deepEqual([await count(KINDS.turnStart), await count(KINDS.turnEnd)], [1, 0], "its turn left open");
  const asked = () => run.fake.messages().length;
  assert.equal(asked(), 1, "one request so far");

  run.release();
  const close = await startInProcessRunner(run.data, { faux: undefined, mcpOwn: run.own, serverFacts: run.serverFacts, childRuns: {}, computerForClaim: async (launch) => streamingSandbox(runFolder(run.data, launch.agentId, launch.runId)) });
  t.after(close);
  await until(async () => (await count(KINDS.turnEnd)) === 1, "the next runner ends the turn", 120_000);
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  assert.equal(asked(), 2, "the cut request asked once more, not twice");
  assert.deepEqual([await count(KINDS.turnStart), await count(KINDS.turnEnd), await handBacks()], [1, 1, 1], "one turn, ended once, and no second hand-back");
  assert.deepEqual((await run.store.runAttempts.forRun(run.id)).map((one) => one.cut), ["drain", null]);
});

for (const late of [false, true]) {
  test(`a claude-agent run parked for a raise and stopped takes a message with a new model_key, ${late ? "parks again with nothing spent until the raise" : "then a raise"}, and the kept message reaches the model once`, { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
    const usage = { input: 1000, output: 59_500 }; // the first turn takes all but a few tenths of a cent of the $0.60, at $10 a million out, and leaves the window room
    const gw = await startFauxGateway({ usage, text: "Claude answered." });
    t.after(() => gw.close());
    withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL: "claude-sonnet-5-5", AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, attachGraceMs: 2_000, attachIdleMs: IDLE }) }, ["AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "AGENTRUN_EXPERIMENTAL_CODEX_TUI"]);
    const data = join(await scratch(t), "agents");
    const server = await serve(t, { faux: undefined, data, computerForClaim: async (launch) => streamingSandbox(runFolder(data, launch.agentId, launch.runId)) });
    const { api, url, token, store } = server;
    assert.equal((await api("POST", "/agents", agent("claude-gw", { harness: "claude-agent" }))).status, 201);
    const [first, second] = [`not-a-secret-${"first"}`, `not-a-secret-${"second"}`];
    const made = await api("POST", "/agents/claude-gw/runs", { input: { content: "" }, max_cost_usd: 0.6, raises: "never", model_key: first });
    assert.equal(made.status, 202, JSON.stringify(made.body));
    const id = made.body.run_id;
    const read = async () => (await api("GET", `/runs/${id}`)).body;
    const posts = () => gw.requests.filter((request) => request.method === "POST" && request.path.endsWith("/v1/messages"));
    await until(async () => (await store.agentAttaches.of(id)).some((row) => row.cli === "claude"), "the session's front handed over", 120_000);
    const tui = await attachClaude(t, url, token, id);
    tui.send({ event: { type: "user", uuid: randomUUID(), message: { role: "user", content: [{ type: "text", text: "first words" }] } }, ack: randomUUID() });
    await until(() => results(tui) >= 1, "its turn", 120_000);
    usage.output = 100;
    await until(async () => (await store.runs.get(id)).state === "parked" && (await read()).claim === null, "the run paused", 90_000);
    const parked = () => until(async () => (await read()).pending?.kind === "budget" && (await store.runs.get(id)).state === "parked", "parked for a raise", 90_000);
    assert.equal((await api("POST", `/runs/${id}/messages`, { content: "no room words" })).status, 202);
    await parked();
    const spent = (await read()).cost.usd;
    assert.equal((await api("POST", `/runs/${id}/stop`)).status, 200);
    await until(async () => (await store.runs.get(id)).state === "stopped", "the stop taken", 60_000);
    const refused = await api("PATCH", `/runs/${id}`, { max_cost_usd: 5 });
    assert.deepEqual([refused.status, refused.body.error?.code, posts().length], [409, "not_continuable", 1], "a raise before the message is refused as before");
    const sent = await api("POST", `/runs/${id}/messages`, { content: "The cap was raised. Continue with the last message.", model_key: second });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    if (late) {
      await parked();
      await new Promise((resolve) => setTimeout(resolve, IDLE * 2));
      assert.deepEqual([(await read()).status, (await read()).cost.usd, posts().length], ["input_required", spent, 1], "nothing sent past the cap");
    }
    assert.equal((await api("PATCH", `/runs/${id}`, { max_cost_usd: 5 })).status, 200);
    await attachClaude(t, url, token, id);
    await until(() => posts().length > 1, "a model request once raised", 90_000);
    await new Promise((resolve) => setTimeout(resolve, IDLE));
    const after = posts().slice(1);
    assert.deepEqual([...new Set(after.map((request) => request.headers.authorization))], [`Bearer ${second}`], "every later request on the new key");
    const said = JSON.stringify(after.at(-1).body.messages.filter((message) => message.role === "user"));
    const [kept, followUp] = ["no room words", "Continue with the last message."].map((words) => [said.indexOf(words), said.lastIndexOf(words)]);
    assert.ok(kept[0] >= 0 && kept[0] === kept[1] && followUp[0] === followUp[1] && kept[0] < followUp[0], said);
    assert.ok(after.length <= 2, `the message's turn and at most the raise's own: ${after.length}`);
    // The thread itself, as a client that attaches afterwards is given it: the wait above is as long as the run stays
    // unpaused with nothing to do, so it may be paused by now.
    // One that comes as the run pauses is closed, and comes back.
    let again;
    const told = () => again?.got.some((frame) => Array.isArray(frame.history));
    await until(async () => {
      if (!told() && again?.ws.readyState !== WebSocket.OPEN) again = await attachClaude(t, url, token, id, WAKE);
      return told();
    }, "the history", 40_000);
    // Its own message, or one sent with the run's note of the raise, which is shown as a notice.
    const { history } = again.got.find((frame) => Array.isArray(frame.history));
    const inThread = history.filter((entry) => entry.type === "user" || entry.subtype === "informational").map((entry) => JSON.stringify(entry.message ?? entry.content));
    assert.equal(inThread.join("").split("no room words").length - 1, 1, JSON.stringify(history));
    assert.ok((await read()).cost.usd < 5);
  });
}

for (const [stopped, lost] of [[false, false], [true, false], [true, true]]) test(`a claude-agent run paused idle after ${stopped ? `an Esc${lost ? " whose runner was lost" : ""}: its own wake waits for the person's next turn, and comes once after it` : "a turn that completed: its own wake opens it, one turn"}`, { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
  withEnv(t, { AGENTRUN_RUN_WAKES: "1" });
  const run = await idleClaude(t, {}, { tools: ["wake"], childRuns: {} });
  const tui = await attachClaude(t, run.url, run.token, run.id);
  run.send(tui, "set a wake");
  await until(() => results(tui) >= 1, "the turn that sets it", 60_000);
  if (stopped) {
    // Between turns: a message steered into the turn that ends is sent again after an Esc.
    await until(async () => (await run.api("GET", `/runs/${run.id}`)).body.state === "idle", "between turns", 30_000);
    run.send(tui, "hang here");
    await until(() => run.askedWith("hang here") === 1, "the turn's model request", 60_000);
    tui.send({ event: { type: "control_request", request_id: "esc-1", request: { subtype: "interrupt" } } });
    if (lost) {
      await until(() => results(tui) >= 2, "the turn over", 30_000);
      await loseClaim(run.data, run.id);
    }
  }
  await run.paused();
  await wakeAtPause(run, { run: run.id, agentId: "claude", asked: () => run.fake.messages().length, paused: run.paused, opens: !stopped, back: [async () => void (await attachClaude(t, run.url, run.token, run.id, WAKE))] });
});

test("the pinned Claude Code terminal draws the run's edit in /diff", { timeout: 180_000 }, async (t) => {
  const { claudeAgentExecutable } = await import("@parcha/agentrun-harness-claude");
  const { claudeLaunch, startClaudeShim } = await import("../../agentrun/lib/claude-shim.mjs");
  const { stripVTControlCharacters } = await import("node:util");
  const pty = await import("@lydell/node-pty");
  // The new line occurs only in the file, never in the tool call the terminal also shows.
  const command = "git init -q repo && cd repo && echo before > alpha.ts && git add alpha.ts && git -c user.name=test -c user.email=test.invalid commit -qm base && printf '%s%s\\n' changed line > alpha.ts";
  const fake = await fakeAnthropic({ reply: (request) => Object.keys(request.results).length ? { text: "Edit complete." } : { tool: { name: "mcp__hands__bash", input: { command } } } });
  t.after(() => fake.close());
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: fake.url, AGENT_MODEL: `anthropic/${MODEL}` }, ["AGENT_MODEL_BASE_URL", "AGENTRUN_EXPERIMENTAL_CODEX_TUI"]);
  const home = await scratch(t);
  const data = join(home, "agents");
  const { api, url, token, store } = await serve(t, { faux: undefined, data, childRuns: {}, computerForClaim: async (launch) => streamingSandbox(runFolder(data, launch.agentId, launch.runId)) });
  await store.agents.create({ id: "claude", name: "claude" }, { id: "rev-diff", kind: "agentic", body: { instructions: "Answer.", harness: "claude-agent", model: `anthropic/${MODEL}`, tools: ["bash"] } });
  const id = randomUUID();
  await store.runs.create({ id, agentId: "claude", revisionId: "rev-diff" }, { body: launchBody({ input: { content: "" }, title: "t", place: { mode: "runner" }, harness: "claude-agent", model: { provider: "anthropic", modelId: MODEL }, caller: "token:default" }) });
  await until(async () => (await store.agentAttaches.of(id)).some((row) => row.cli === "claude"), "the session's front");
  const shim = await startClaudeShim({ runId: id, attach: async () => (await attachClaude(t, url, token, id)).ws });
  const launch = claudeLaunch(shim, { env: { HOME: home, PATH: process.env.PATH, TERM: "xterm-256color", LANG: "C.UTF-8" } });
  const cli = pty.spawn(claudeAgentExecutable(), launch.args, { cwd: launch.cwd, env: launch.env, cols: 128, rows: 48 });
  const exited = new Promise((resolve) => cli.onExit(resolve));
  t.after(async () => {
    cli.kill();
    await exited;
    shim.close();
    launch.cleanup();
  });
  let output = "";
  cli.onData((data) => (output += data));
  const shown = () => stripVTControlCharacters(output).replace(/\s/g, "");
  await until(() => shown().includes("AgentRunrun"), "the terminal joined");
  cli.write("make the edit");
  await until(() => shown().includes("maketheedit"), "the prompt");
  cli.write("\r");
  const rows = async () => (await api("GET", `/runs/${id}/timeline`)).body.rows.map((row) => row.kind);
  await until(async () => shown().includes("Editcomplete.") && (await rows()).includes("final_answer") && (await rows()).includes("usage"), "the edit's turn", 90_000);
  const before = await rows();
  output = "";
  cli.write("/diff");
  await until(() => shown().includes("/diff"), "the command");
  cli.write("\r");
  await until(() => shown().includes("alpha.ts"), "the changed file");
  cli.write("\r");
  await until(() => shown().includes("+changedline"), "the added line");
  assert.ok(shown().includes("-before"));
  assert.deepEqual(await rows(), before);
  assert.equal(fake.messages().length, 2);
});
