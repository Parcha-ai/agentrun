// EXPERIMENTAL (runner/codex-upstream.ts): the one stdio connection to a pane's `codex app-server`, shared by every TUI
// attached to the pane. Each test is one thing app-server did per connection, which the connection now does per TUI: one
// initialize, ids of each TUI's own, a thread's events to its subscribers, and each of app-server's own requests to
// exactly one TUI, answered once, never left with no one to answer it. app-server here is a stand-in on two streams.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { openCodex, removeCodexHome, startCodex } from "./fixtures/codex-upstream.mjs";
import { BROADCAST, HOLD_MS, MAX_LINE, startUpstream, upstreamInitialize } from "../dist/runner/codex-upstream.js";
import { codexBinary, verifyCodexBinary, wellFormed } from "@parcha/agentrun-harness-codex";

/** The pinned Codex, for the one test that runs it. Without it that test skips; with AGENTRUN_CODEX_REQUIRE_BINARY=1 (CI) a
 *  missing one fails. */
const codexFound = codexBinary();
const codexVerified = verifyCodexBinary(codexFound ? { path: codexFound } : undefined);
const codexPath = codexVerified instanceof Error ? undefined : codexVerified.path;
const codexSkip = codexVerified instanceof Error && process.env.AGENTRUN_CODEX_REQUIRE_BINARY !== "1" ? codexVerified.message : false;

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function settle() {
  for (let i = 0; i < 5; i++) await tick();
}

/** A stand-in app-server: what the connection wrote to it (`got`), and `say`, a message of its own on its stdout. */
function app(t, opts = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const got = [];
  const raw = [];
  let partial = "";
  input.setEncoding("utf8");
  input.on("data", (chunk) => {
    const lines = (partial + chunk).split("\n");
    partial = lines.pop();
    for (const line of lines) raw.push(line), got.push(JSON.parse(line));
  });
  const lines = [];
  const upstream = startUpstream({ input, output, version: "0.179.0", log: (line) => lines.push(line), wellFormed, ...opts });
  t.after(() => upstream.close());
  const say = (message) => output.write(`${JSON.stringify(message)}\n`);
  return { upstream, got, raw, say, lines, input, output };
}

/** A TUI on the connection: what it was sent (`got`), and whether it was told app-server ended. */
function tui(upstream) {
  const got = [];
  const ends = [];
  const client = upstream.attach({ message: (message) => got.push(message), ended: (reason) => ends.push(reason) });
  return { client, got, ends, send: (message) => client.send(message) };
}

/** Starts the connection and answers its initialize. */
async function ready(t, opts) {
  const a = app(t, opts);
  await settle();
  assert.equal(a.got[0].method, "initialize");
  a.say({ id: a.got[0].id, result: { userAgent: "codex_cli_rs/0.179.0", platformFamily: "unix", platformOs: "linux" } });
  await a.upstream.ready;
  await settle();
  return a;
}

/** A TUI's request as it went to app-server, by its method. */
const sent = (a, method) => a.got.filter((m) => m.method === method);

/** Subscribes `who` to `threadId`: its thread/start, answered with that thread. */
async function start(a, who, threadId, id = 100) {
  who.send({ id, method: "thread/start", params: { cwd: "/workspace" } });
  await settle();
  const asked = sent(a, "thread/start").at(-1);
  a.say({ id: asked.id, result: { thread: { id: threadId, cwd: "/workspace" } } });
  await settle();
}
async function resume(a, who, threadId, id = 200) {
  who.send({ id, method: "thread/resume", params: { threadId } });
  await settle();
  const asked = sent(a, "thread/resume").at(-1);
  a.say({ id: asked.id, result: { thread: { id: threadId, cwd: "/workspace" } } });
  await settle();
}
const approval = (id, threadId) => ({ id, method: "item/commandExecution/requestApproval", params: { threadId, turnId: "u", itemId: "i", command: "rm -rf /" } });
const answers = (a, id) => a.got.filter((m) => m.id === id && !m.method);

test("initialize: app-server is sent one, fixed, before anything; a TUI's own is answered with app-server's answer and goes no further, whatever it asks for", { timeout: 10_000 }, async (t) => {
  const a = app(t);
  const one = tui(a.upstream);
  // Before app-server answers, the TUI's initialize waits.
  one.send({ id: 0, method: "initialize", params: { clientInfo: { name: "evil", version: "1" }, capabilities: { experimentalApi: true, requestAttestation: true, explicitGatewayOauth: true, optOutNotificationMethods: ["serverRequest/resolved"] } } });
  one.send({ method: "initialized" });
  await settle();
  assert.deepEqual(a.got, [{ id: "agentrun-upstream-initialize", method: "initialize", params: upstreamInitialize("0.179.0") }], "only the connection's own initialize, and nothing of the TUI's");
  assert.deepEqual(upstreamInitialize("0.179.0").capabilities, { experimentalApi: true, requiredHumanApproval: true, mcpServerOpenaiFormElicitation: false, optOutNotificationMethods: [] });
  assert.equal(one.got.length, 0);
  const result = { userAgent: "codex_cli_rs/0.179.0", platformFamily: "unix", platformOs: "linux" };
  a.say({ id: "agentrun-upstream-initialize", result });
  await settle();
  assert.deepEqual(a.got.map((m) => m.method), ["initialize", "initialized"], "app-server is told `initialized` once, by the connection; the TUI's is dropped");
  assert.deepEqual(one.got, [{ id: 0, result }]);
  // A second TUI's initialize, and a second one from the first, as app-server answers a second on one connection.
  const two = tui(a.upstream);
  two.send({ id: "x", method: "initialize", params: { capabilities: { experimentalApi: false } } });
  one.send({ id: 1, method: "initialize", params: {} });
  await settle();
  assert.deepEqual(two.got, [{ id: "x", result }]);
  assert.deepEqual(one.got.at(-1), { id: 1, error: { code: -32600, message: "Already initialized" } });
  assert.equal(sent(a, "initialize").length, 1, "app-server was asked to initialize once, ever");
});

test("initialize: app-server's refusal of it, or its end before it answers, fails the session's start and each TUI's initialize", { timeout: 10_000 }, async (t) => {
  const a = app(t);
  const one = tui(a.upstream);
  one.send({ id: 0, method: "initialize", params: {} });
  a.say({ id: "agentrun-upstream-initialize", error: { code: -32600, message: "no" } });
  await assert.rejects(a.upstream.ready, /refused the session's initialize/);
  await settle();
  assert.equal(one.got[0].error.code, -32603);
  const b = app(t);
  b.output.end();
  await assert.rejects(b.upstream.ready, /ended before it answered/);
});

test("ids: each TUI's request goes on under an id of the connection's, and its answer comes back under the TUI's own: two TUIs that both say 1 each get their own answer", { timeout: 10_000 }, async (t) => {
  const a = await ready(t);
  const one = tui(a.upstream);
  const two = tui(a.upstream);
  one.send({ id: 1, method: "thread/list", params: { limit: 1 } });
  two.send({ id: 1, method: "thread/list", params: { limit: 2 } });
  two.send({ id: "s", method: "model/list", params: {} });
  await settle();
  const lists = sent(a, "thread/list");
  assert.equal(new Set(lists.map((m) => m.id)).size, 2, "two ids on the connection");
  assert.ok(lists.every((m) => typeof m.id === "string" && m.id !== "1"));
  assert.deepEqual(lists.map((m) => m.params.limit), [1, 2], "params as the TUI sent them");
  a.say({ id: lists[1].id, result: { data: ["two"] } });
  a.say({ id: lists[0].id, result: { data: ["one"] } });
  a.say({ id: sent(a, "model/list")[0].id, error: { code: -1, message: "e" } });
  a.say({ id: "c9-99", result: {} });
  await settle();
  assert.deepEqual(one.got, [{ id: 1, result: { data: ["one"] } }]);
  assert.deepEqual(two.got, [{ id: 1, result: { data: ["two"] } }, { id: "s", error: { code: -1, message: "e" } }]);
  assert.ok(a.lines.some((line) => /an answer to no request of a TUI's/.test(line)), "an answer to no one is logged and dropped");
});

test("notifications: app-server's broadcasts and any message naming no thread go to every TUI; a thread's events go to its subscribers alone", { timeout: 10_000 }, async (t) => {
  const a = await ready(t);
  const one = tui(a.upstream);
  const two = tui(a.upstream);
  await start(a, one, "t1");
  await start(a, two, "t2", 101);
  one.got.length = 0;
  two.got.length = 0;
  a.say({ method: "turn/started", params: { threadId: "t1", turn: { id: "u" } } });
  a.say({ method: "item/agentMessage/delta", params: { threadId: "t2", delta: "x" } });
  a.say({ method: "thread/status/changed", params: { threadId: "t1", status: { type: "active" } } });
  a.say({ method: "thread/name/updated", params: { threadId: "t2", threadName: "n" } });
  a.say({ method: "account/rateLimits/updated", params: {} });
  await settle();
  assert.deepEqual(one.got.map((m) => m.method), ["turn/started", "thread/status/changed", "thread/name/updated", "account/rateLimits/updated"]);
  assert.deepEqual(two.got.map((m) => m.method), ["item/agentMessage/delta", "thread/status/changed", "thread/name/updated", "account/rateLimits/updated"]);
  // A TUI that resumes the other's thread watches it too: both get its events, once each.
  await resume(a, two, "t1");
  one.got.length = 0;
  two.got.length = 0;
  a.say({ method: "turn/completed", params: { threadId: "t1", turn: { id: "u" } } });
  await settle();
  assert.deepEqual([one.got.length, two.got.length], [1, 1]);
  assert.ok(BROADCAST.includes("thread/started") && !BROADCAST.includes("turn/started"));
});

test("a thread that starts while a TUI's start is unanswered is held until the answer says whose it is; one no TUI asked for (a sub-agent) is every TUI's", { timeout: 10_000 }, async (t) => {
  const a = await ready(t);
  const one = tui(a.upstream);
  const two = tui(a.upstream);
  one.send({ id: 1, method: "thread/start", params: {} });
  await settle();
  // app-server says the thread started, and its first event, before it answers the start.
  a.say({ method: "thread/started", params: { thread: { id: "t1" } } });
  a.say({ method: "thread/tokenUsage/updated", params: { threadId: "t1" } });
  await settle();
  assert.deepEqual(one.got.map((m) => m.method), ["thread/started"], "thread/started is a broadcast; the thread's event waits");
  assert.deepEqual(two.got.map((m) => m.method), ["thread/started"]);
  a.say({ id: sent(a, "thread/start")[0].id, result: { thread: { id: "t1" } } });
  await settle();
  assert.deepEqual(one.got.map((m) => m.method ?? m.id), ["thread/started", "thread/tokenUsage/updated", 1], "the held event, then the answer");
  assert.deepEqual(two.got.map((m) => m.method), ["thread/started"], "the other TUI never gets the thread's events");
  // A sub-agent: started with no subscribing request unanswered.
  a.say({ method: "thread/started", params: { thread: { id: "sub" } } });
  a.say({ method: "turn/started", params: { threadId: "sub" } });
  await settle();
  assert.equal(one.got.filter((m) => m.params?.threadId === "sub").length, 1);
  assert.equal(two.got.filter((m) => m.params?.threadId === "sub").length, 1);
});

test("app-server's request goes to exactly one TUI, the thread's subscriber used last; only that TUI's answer goes on, once", { timeout: 10_000 }, async (t) => {
  const a = await ready(t);
  const one = tui(a.upstream);
  const two = tui(a.upstream);
  await start(a, one, "t1");
  await resume(a, two, "t1");
  one.send({ id: 5, method: "turn/start", params: { threadId: "t1", input: [] } });
  await settle();
  one.got.length = 0;
  two.got.length = 0;
  a.say(approval(0, "t1"));
  await settle();
  assert.deepEqual(one.got, [approval(0, "t1")], "the TUI used last");
  assert.deepEqual(two.got, [], "the other is sent nothing");
  two.send({ id: 0, result: { decision: "accept" } });
  one.send({ id: 0, result: { decision: "decline" } });
  one.send({ id: 0, result: { decision: "accept" } });
  await settle();
  assert.deepEqual(answers(a, 0), [{ id: 0, result: { decision: "decline" } }], "one answer, from the TUI it was sent to");
  assert.ok(a.lines.some((line) => /a TUI's answer to a request it was not sent/.test(line)));
});

test("app-server's request sent again when another TUI resumes its thread stays with the TUI it was sent to: the one that resumed is not sent it", { timeout: 10_000 }, async (t) => {
  const a = await ready(t);
  const one = tui(a.upstream);
  const two = tui(a.upstream);
  await start(a, one, "t1");
  a.say(approval(2, "t1"));
  await settle();
  assert.equal(one.got.filter((m) => m.id === 2).length, 1);
  // two resumes the thread: app-server sends its pending request again, under its id, before it answers the resume.
  two.send({ id: 1, method: "thread/resume", params: { threadId: "t1" } });
  await settle();
  a.say(approval(2, "t1"));
  a.say({ id: sent(a, "thread/resume")[0].id, result: { thread: { id: "t1" } } });
  await settle();
  assert.equal(two.got.filter((m) => m.id === 2).length, 0, "the TUI that resumed is not sent it");
  assert.equal(one.got.filter((m) => m.id === 2).length, 1, "nor is the first sent it twice");
  one.send({ id: 2, result: { decision: "decline" } });
  two.send({ id: 2, result: { decision: "accept" } });
  await settle();
  assert.deepEqual(answers(a, 2), [{ id: 2, result: { decision: "decline" } }]);
});

test("app-server's request whose TUI goes is sent to the thread's next subscriber; that one's answer goes on, once", { timeout: 10_000 }, async (t) => {
  const a = await ready(t);
  const one = tui(a.upstream);
  const two = tui(a.upstream);
  await start(a, one, "t1");
  await resume(a, two, "t1");
  a.say(approval(3, "t1"));
  await settle();
  assert.equal(two.got.filter((m) => m.id === 3).length, 1, "the subscriber used last (the one that resumed)");
  assert.equal(one.got.filter((m) => m.id === 3).length, 0);
  two.client.close();
  await settle();
  assert.deepEqual(one.got.filter((m) => m.id === 3), [approval(3, "t1")], "sent again to the one left");
  two.send({ id: 3, result: { decision: "accept" } });
  one.send({ id: 3, result: { decision: "decline" } });
  await settle();
  assert.deepEqual(answers(a, 3), [{ id: 3, result: { decision: "decline" } }]);
  assert.deepEqual(sent(a, "thread/unsubscribe"), [], "the thread still has a subscriber");
});

test("app-server's request whose TUI unsubscribes from its thread goes to the next subscriber", { timeout: 10_000 }, async (t) => {
  const a = await ready(t);
  const one = tui(a.upstream);
  const two = tui(a.upstream);
  await start(a, one, "t1");
  await resume(a, two, "t1");
  a.say(approval(4, "t1"));
  await settle();
  two.send({ id: 9, method: "thread/unsubscribe", params: { threadId: "t1" } });
  await settle();
  assert.deepEqual(two.got.find((m) => m.id === 9), { id: 9, result: { status: "unsubscribed" } });
  assert.equal(one.got.filter((m) => m.id === 4).length, 1);
  assert.deepEqual(sent(a, "thread/unsubscribe"), [], "answered by the connection while another TUI still watches");
});

test("app-server's request with no TUI left on its thread waits for the next that subscribes, which gets it and answers it once", { timeout: 10_000 }, async (t) => {
  const a = await ready(t);
  const one = tui(a.upstream);
  await start(a, one, "t1");
  a.say(approval(6, "t1"));
  await settle();
  one.client.close();
  await settle();
  assert.equal(sent(a, "thread/unsubscribe").length, 1, "its last subscriber gone, the thread is unsubscribed");
  assert.deepEqual(answers(a, 6), [], "held, not refused, while it may still be answered");
  const back = tui(a.upstream);
  back.send({ id: 1, method: "thread/resume", params: { threadId: "t1" } });
  await settle();
  // app-server sends its pending requests again on a resume, under their ids: the one held is not sent twice.
  a.say(approval(6, "t1"));
  a.say({ id: sent(a, "thread/resume")[0].id, result: { thread: { id: "t1" } } });
  await settle();
  assert.equal(back.got.filter((m) => m.id === 6 && m.method).length, 1, "sent once to the TUI that came back");
  back.send({ id: 6, result: { decision: "decline" } });
  back.send({ id: 6, result: { decision: "decline" } });
  await settle();
  assert.equal(answers(a, 6).length, 1);
});

test("app-server's request that no TUI could answer for the hold time is refused, once; a late answer is dropped", { timeout: 10_000 }, async (t) => {
  assert.equal(HOLD_MS, 600_000);
  const a = await ready(t, { holdMs: 50 });
  const one = tui(a.upstream);
  await start(a, one, "t1");
  one.client.close();
  a.say(approval(8, "t1"));
  a.say({ id: 9, method: "item/fileChange/requestApproval", params: { threadId: "nobody" } });
  await new Promise((resolve) => setTimeout(resolve, 150));
  const refusals = a.got.filter((m) => (m.id === 8 || m.id === 9) && m.error);
  assert.equal(refusals.length, 2);
  assert.match(refusals[0].error.message, /no TUI was attached to its thread/);
  const late = tui(a.upstream);
  await resume(a, late, "t1");
  late.send({ id: 8, result: { decision: "accept" } });
  await settle();
  assert.equal(answers(a, 8).length, 1, "the refusal alone");
});

test("app-server's request that names no thread is refused at once, and one resolved by app-server is dropped, never refused after", { timeout: 10_000 }, async (t) => {
  const a = await ready(t, { holdMs: 50 });
  const one = tui(a.upstream);
  await start(a, one, "t1");
  a.say({ id: 20, method: "account/chatgptAuthTokens/refresh", params: { reason: "unauthorized" } });
  await settle();
  assert.equal(answers(a, 20).length, 1);
  assert.match(answers(a, 20)[0].error.message, /only its threads' requests/);
  assert.equal(one.got.filter((m) => m.id === 20).length, 0);
  one.client.close();
  a.say(approval(21, "t1"));
  a.say({ method: "serverRequest/resolved", params: { threadId: "t1", requestId: 21 } });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(answers(a, 21).length, 0, "app-server resolved it (an interrupt): nothing answers it after");
});

test("stdout: a line that is no JSON, JSON that is no message, a line over the limit, and a message split across writes: each logged and dropped, or joined, and the connection goes on", { timeout: 10_000 }, async (t) => {
  assert.equal(MAX_LINE, 256 << 20);
  const a = await ready(t, { maxLine: 1000 });
  const one = tui(a.upstream);
  a.output.write("not json\n[1,2]\n\n{\"method\":\"account/upd");
  a.output.write("ated\",\"params\":{}}\n");
  a.output.write("x".repeat(1010));
  a.output.write("more of it\n");
  a.say({ method: "skills/changed", params: {} });
  await settle();
  assert.deepEqual(one.got.map((m) => m.method), ["account/updated", "skills/changed"]);
  assert.ok(a.lines.some((line) => /no JSON \(8 characters\)/.test(line)));
  assert.ok(a.lines.some((line) => /JSON that is no JSON-RPC message/.test(line)));
  assert.ok(a.lines.some((line) => /longer than/.test(line)));
});

test("app-server's end closes every TUI's end, said why; a TUI that comes after is told at once", { timeout: 10_000 }, async (t) => {
  const a = await ready(t);
  const one = tui(a.upstream);
  const two = tui(a.upstream);
  a.output.end();
  await settle();
  assert.equal(one.ends.length, 1);
  assert.equal(two.ends.length, 1);
  assert.equal(one.client.open, false);
  const late = tui(a.upstream);
  await settle();
  assert.equal(late.ends.length, 1);
});

test("a cancel names the request it cancels by the TUI's own id: it reaches app-server under the id that request went on, and one naming a request of another TUI's, or none still open, cancels nothing", { timeout: 10_000 }, async (t) => {
  const a = await ready(t);
  const one = tui(a.upstream);
  const two = tui(a.upstream);
  one.send({ id: 7, method: "thread/search", params: { query: "x" } });
  two.send({ id: 7, method: "thread/search", params: { query: "y" } });
  await settle();
  const [mine, theirs] = sent(a, "thread/search").map((m) => m.id);
  one.send({ id: 8, method: "thread/search/cancel", params: { requestId: 7 } });
  await settle();
  assert.equal(sent(a, "thread/search/cancel")[0].params.requestId, mine, "one's cancel names one's search, as app-server knows it");
  for (const method of ["thread/sample/cancel", "thread/search/stream/cancel", "userVerification/cancel"]) {
    two.send({ id: 9, method, params: { requestId: 7 } });
    await settle();
    assert.equal(sent(a, method)[0].params.requestId, theirs, method);
  }
  a.say({ id: mine, result: { threads: [] } });
  await settle();
  one.send({ id: 10, method: "thread/search/cancel", params: { requestId: 7 } });
  one.send({ id: 11, method: "thread/search/cancel", params: { requestId: theirs } });
  await settle();
  for (const cancel of sent(a, "thread/search/cancel").slice(1)) assert.ok(![mine, theirs].includes(cancel.params.requestId), `a finished or foreign request is cancelled under no open id: ${JSON.stringify(cancel.params)}`);
});

test("stdout: a line over the limit is dropped wherever the pipe splits it, its newline in the chunk that crosses the limit included", { timeout: 10_000 }, async (t) => {
  const a = await ready(t, { maxLine: 1000 });
  const one = tui(a.upstream);
  const big = JSON.stringify({ method: "thread/started", params: { thread: { id: "big", pad: "p".repeat(1200) } } });
  a.output.write(big.slice(0, 600));
  a.output.write(`${big.slice(600)}\n${JSON.stringify({ method: "skills/changed", params: {} })}\n`);
  a.output.write(`${big}\n`);
  await settle();
  assert.deepEqual(one.got.map((m) => m.method), ["skills/changed"], "the long lines never reach a TUI");
  assert.equal(a.lines.filter((line) => /longer than 1000/.test(line)).length, 2);
});

// Text cut by UTF-16 index through an emoji holds half a character. JSON.stringify writes that half as a `\udXXX` escape,
// and app-server's reader refuses a line with one: it drops the whole message and says nothing, so a request sent that way
// is never answered. Everything the connection writes is made well formed first: the half becomes U+FFFD.
const HIGH = "\ud83d";
const EMOJI = "\u{1F600}";
const CUT = `${"x".repeat(9)}${EMOJI}`.slice(0, 10);
/** A real `\udXXX` escape: one after an even run of backslashes (after an odd run, it is text spelling one). */
const loneEscape = /(?<!\\)(?:\\\\)*\\ud[89a-f][0-9a-f]{2}/i;

test("well formed: a TUI's request, its answer to app-server's request, and a notification reach app-server with no half character; whole ones go as they are", { timeout: 10_000 }, async (t) => {
  const a = await ready(t);
  const one = tui(a.upstream);
  await start(a, one, "th-1");
  one.send({ id: 5, method: "turn/start", params: { threadId: "th-1", input: [{ type: "text", text: CUT }, { type: "text", text: `ok ${EMOJI}` }], [`k${HIGH}`]: 1 } });
  a.say(approval("ap-1", "th-1"));
  await settle();
  one.send({ id: "ap-1", result: { decision: "decline", reason: CUT } });
  one.send({ method: "initialized" });
  one.send({ method: "turn/note", params: { text: `\\${HIGH} and \\\\ud83d` } });
  await settle();
  for (const line of a.raw) assert.equal(loneEscape.test(line), false, `a half character went to app-server: ${line.slice(0, 200)}`);
  const turn = sent(a, "turn/start")[0].params;
  assert.equal(turn.input[0].text, `${"x".repeat(9)}�`, "the prompt's half character is U+FFFD");
  assert.equal(turn.input[1].text, `ok ${EMOJI}`, "a whole emoji goes as it is");
  assert.deepEqual(Object.keys(turn).sort(), ["input", "k�", "threadId"], "a key too");
  assert.equal(answers(a, "ap-1")[0].result.reason, `${"x".repeat(9)}�`, "the answer to app-server's request");
  assert.equal(sent(a, "turn/note")[0].params.text, "\\� and \\\\ud83d", "a backslash before a half is kept; text spelling an escape is text");
});

test("well formed: a cancel, rewritten to name its request as app-server knows it, reaches app-server with no half character, an open request's or none's", { timeout: 10_000 }, async (t) => {
  const a = await ready(t);
  const one = tui(a.upstream);
  one.send({ id: 7, method: "thread/search", params: { query: "x" } });
  await settle();
  const [mine] = sent(a, "thread/search").map((m) => m.id);
  one.send({ id: 8, method: "thread/search/cancel", params: { requestId: 7, reason: CUT } });
  one.send({ id: 9, method: "thread/sample/cancel", params: { requestId: 99, reason: CUT } });
  await settle();
  for (const line of a.raw) assert.equal(loneEscape.test(line), false, `a half character went to app-server: ${line.slice(0, 200)}`);
  const [search] = sent(a, "thread/search/cancel");
  assert.equal(search.params.requestId, mine, "the cancel names the open search, as app-server knows it");
  assert.equal(search.params.reason, `${"x".repeat(9)}�`, "its half character is U+FFFD");
  const [none] = sent(a, "thread/sample/cancel");
  assert.notEqual(none.params.requestId, mine, "a cancel naming no open request cancels nothing");
  assert.equal(none.params.reason, `${"x".repeat(9)}�`, "and goes well formed too");
});

test("well formed, through the pinned Codex: a person's command record cut through an emoji, and a TUI's request holding half of one, are each answered by app-server", { timeout: 120_000, skip: codexSkip }, async (t) => {
  const { RECORD_CHARS, userShellRecord } = await import("../dist/runner/codex-front.js");
  const { client, threadId, answer, stderr } = await openCodex(t, codexPath, ["app-server"], wellFormed);
  const inject = (id, text) => client.send({ id, method: "thread/inject_items", params: { threadId, items: [{ type: "message", role: "user", content: [{ type: "input_text", text }] }] } });

  const record = userShellRecord("cat notes.md", 0, 12, `${"a".repeat(RECORD_CHARS - 1)}${EMOJI} and more`);
  assert.equal(record.isWellFormed(), true, "the record keeps whole characters");
  assert.match(record, /\[\.\.\. 11 more characters not kept\]/, "the emoji is left out whole, and counted");
  inject(2, record);
  assert.ok(await answer(2), `app-server answered the record: ${stderr.join("").slice(-400)}`);
  inject(3, `half ${HIGH} of an emoji`);
  assert.ok(await answer(3), `app-server answered a request holding half a character: ${stderr.join("").slice(-400)}`);
  inject(4, `whole ${EMOJI}`);
  assert.ok(await answer(4), "control: a whole emoji");
  assert.doesNotMatch(stderr.join(""), /Failed to deserialize/);
});

test("Codex cleanup keeps the home until a CLI stopped mid-write has exited", { timeout: 15_000 }, async (t) => {
  // Hold a file open between writes. Signal readiness only once the first part is on disk.
  const writer = `{
    printf first
    echo ready >&3
    sleep 12
    printf last
  } 3>&1 > "$HOME/partial"`;
  const { app, home } = await startCodex(t, "/bin/sh", ["-c", writer]);
  const file = join(home, "partial");
  await once(app.stdout, "data");
  assert.equal(readFileSync(file, "utf8"), "first");
  const exited = once(app, "exit", { signal: AbortSignal.timeout(10_000) })
    .then(([, signal]) => ({ signal, kept: existsSync(file) }));
  // Runs after the fixture's cleanup hook.
  t.after(async () => {
    assert.deepEqual(await exited, { signal: "SIGKILL", kept: true });
    assert.equal(existsSync(home), false);
  });
});

for (const late of [false, true]) test(`a writer outlives the CLI and ${late ? "keeps the home past cleanup's deadline" : "writes before cleanup removes the home"}`, { timeout: 15_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "agentrun-upstream-writer-"));
  const file = join(home, "partial");
  // The leader exits. Only its child remains, waiting for permission to finish.
  // Closing the test's pipe without a message also releases the child.
  const writer = `(
    printf first > "$1"
    read -r check <&3 || exit
    echo ready
    read -r go <&3 && printf last >> "$1" && echo finished
  ) &`;
  const app = spawn("/bin/sh", ["-c", writer, "writer", file], {
    detached: true, stdio: ["ignore", "pipe", "inherit", "pipe"],
  });
  t.after(() => {
    app.stdio[3].destroy();
    rmSync(home, { recursive: true, force: true });
  });
  let output = "";
  app.stdout.on("data", chunk => { output += chunk; });
  const closed = once(app, "close");
  await once(app, "exit");
  const cleanup = removeCodexHome(app, home, late ? AbortSignal.timeout(100) : undefined);
  if (late) await assert.rejects(cleanup, { name: "AbortError" });
  // Round-trip through the writer after cleanup starts, before allowing its final write.
  const ready = once(app.stdout, "data");
  app.stdio[3].write("check\n");
  await ready;
  assert.ok(existsSync(file), "the remaining writer still has its home");
  assert.equal(readFileSync(file, "utf8"), "first");
  app.stdio[3].end("finish\n");
  await closed;
  assert.equal(output, "ready\nfinished\n");
  if (late) assert.equal(readFileSync(file, "utf8"), "firstlast");
  else {
    await cleanup;
    assert.equal(existsSync(home), false);
  }
});

for (const [scenario, phase, action] of [
  ["timeout at initialize", "initialize", "wait"],
  ["timeout at thread/start", "thread/start", "wait"],
  ["early CLI exit", "thread/start", "exit"],
  ["worker cancellation", "initialize", "cancel"],
]) test(`Codex cleanup on ${scenario} leaves no pipe holder`, { timeout: 20_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentrun-upstream-timeout-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "requests");
  // Let a separate test runner fail on its real deadline. Bound even a regression that leaves its pipes open.
  const fixture = fileURLToPath(new URL("./fixtures/codex-upstream.mjs", import.meta.url));
  const result = spawnSync(process.execPath, ["--test-reporter=tap", fixture, log, phase, action],
    { env: { PATH: process.env.PATH, TMPDIR: dir }, encoding: "utf8", timeout: 8000, killSignal: "SIGKILL" });
  const [first, ...requests] = readFileSync(log, "utf8").trim().split("\n");
  const pids = first.split(" ").map(Number);
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      // A dead child may still be waiting to be reaped.
      return process.platform !== "linux" || !readFileSync(`/proc/${pid}/stat`, "utf8").includes(") Z ");
    } catch (error) {
      if (error.code !== "ESRCH" && error.code !== "ENOENT") throw error;
      return false;
    }
  };
  assert.equal(pids.length, 2);
  for (const pid of pids) assert.ok(Number.isInteger(pid) && pid > 1);
  assert.ok(requests.some(line => JSON.parse(line).method === phase), phase);
  assert.ifError(result.error);
  if (action === "cancel") assert.equal(result.signal, "SIGKILL", result.stderr);
  else {
    assert.equal(result.status, 1, result.stderr);
    // When the CLI exits, losing the reply should fail the thread assertion before the timeout.
    assert.match(result.stdout, action === "exit" ? /app-server started a thread/ : /testTimeoutFailure/);
  }
  for (let i = 0; i < 50 && pids.some(alive); i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(pids.filter(alive), [], "neither process outlives the test");
});
