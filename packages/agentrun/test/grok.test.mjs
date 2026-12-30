// `agentrun grok`: the leader that answers Grok Build's TUI from a run's line, alone and on a stand-in socket; the pinned
// program, fetched from its vendor and checked; and the whole command on a stand-in server and a stand-in Grok, which
// starts an agent of its own on this machine whenever the real one would. The command killed at any moment leaves neither.
import assert from "node:assert/strict";
import { terminalEnds } from "./pane-support.mjs";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { constants as osConstants } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { WebSocket } from "ws";
import { GROK_PROGRAMS, GROK_VERSION, pinnedGrok, requirementsAllow } from "../lib/grok.mjs";
import { NEW_RUN, NO_SHELL, startGrokLeader, TEXT_ONLY } from "../lib/grok-leader.mjs";
import { RUN_PAUSED } from "../lib/pane.mjs";
import { unseen } from "../lib/run-line.mjs";
import { BIN, dialed, gone, quiet, said, saysRefused, saysRefusedAtClose, standIn, TOKEN, until, user } from "./run-tui-support.mjs";
import { cli, longCache, scratch } from "./support.mjs";

const OWN = "the person's";

// The leader, on a stand-in for the run's socket.

/** Grok's side of the leader's socket: `ask(method, params)` resolves its answer, `seen` holds every other message. */
async function client(path) {
  const socket = connect(path);
  const seen = [];
  const asks = new Map();
  let held = Buffer.alloc(0);
  let ids = 0;
  const frame = (value) => {
    const body = Buffer.from(JSON.stringify(value));
    const size = Buffer.alloc(4);
    size.writeUInt32BE(body.length);
    socket.write(Buffer.concat([size, body]));
  };
  socket.on("error", () => {}).on("data", (chunk) => {
    held = Buffer.concat([held, chunk]);
    while (held.length >= 4 && held.length >= 4 + held.readUInt32BE(0)) {
      const value = JSON.parse(held.subarray(4, 4 + held.readUInt32BE(0)).toString());
      held = held.subarray(4 + held.readUInt32BE(0));
      if (value.type !== "acp") seen.push(value);
      else {
        const message = JSON.parse(value.payload);
        if (message.method === undefined) asks.get(message.id)?.(message);
        else seen.push(message);
      }
    }
  });
  await once(socket, "connect");
  frame({ type: "register", capabilities: {} });
  const ask = (method, params = {}) => new Promise((resolve) => {
    const id = ++ids;
    asks.set(id, resolve);
    frame({ type: "acp", payload: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
  });
  /** What was drawn since the last look: each update in a word or two, and each turn's start and end. */
  const drawn = () => seen.splice(0).flatMap(({ method, params }) => {
    if (method === "_x.ai/session/prompt_complete") return [`end ${params.stopReason}`];
    if (method === "_x.ai/queue/changed") return [`queue ${[params.runningPromptId ? `>${params.runningText ?? ""}` : "-", ...params.entries.map((entry) => entry.text)].join("|")}`];
    if (method !== "session/update") return [];
    const { sessionUpdate, content, title, status } = params.update;
    return [`${sessionUpdate.replace(/_chunk$/, "")} ${title ?? content?.text ?? content?.[0]?.content.text ?? ""}${status ? ` ${status}` : ""}`.replace(/\n\n/, "¶")];
  });
  return { socket, frame, ask, seen, drawn, prompt: (text, meta) => ask("session/prompt", { sessionId: "run-7", prompt: [{ type: "text", text, ...(meta ? { _meta: meta } : {}) }] }) };
}

/** A leader on `first`, the run's history, with a Grok whose session is open. `sockets` are the run's, one a dial. */
async function led(t, first = { history: [], open: false, model: "grok-4.7" }, more = {}) {
  const { dir } = scratch("grok-leader");
  const { attach, sockets, dials } = dialed(first, more);
  const leader = await startGrokLeader({ runId: "run-7", path: join(dir, "l.sock"), attach, redialMs: 5, awayMs: 5, quietMs: 40, settledMs: 40, ...more.line });
  t.after(() => leader.close());
  const grok = await client(join(dir, "l.sock"));
  await leader.attached;
  const opened = await grok.ask("session/load", { sessionId: "run-7" });
  const drew = grok.drawn();
  await grok.ask("_x.ai/anything");
  return { leader, sockets, dials, grok, opened, drew };
}

test("a run's conversation opens as Grok's session: its past, then the turn it works on, live; its controls cut from every string", async (t) => {
  const call = { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls\u001b[2J" } }] };
  const { grok, opened, drew } = await led(t, { history: [user("first"), said("done\u001b]0;x\u0007"), user("second"), call], open: true, truncated: true, model: "grok-4.7" });
  assert.deepEqual(opened.result.models, { currentModelId: "grok-4.7", availableModels: [{ modelId: "grok-4.7", name: "grok-4.7" }] });
  assert.deepEqual(drew, ["agent_message agentrun: only the latest part of this run's conversation is shown", "user_message first", "agent_message done]0;x"]);
  assert.deepEqual(grok.drawn(), ["queue >second", "tool_call ls[2J pending"], "its open turn runs on screen");
});

test("a command that failed, one refused before it ran too, never stands under Grok's own \"Ran\": its row says Failed, in the past and live", async (t) => {
  const called = (id, name, args) => ({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] });
  const refused = { content: [{ type: "text", text: "Permission denied: it was not run" }], isError: true };
  const { grok, drew, sockets: [run] } = await led(t, { history: [user("one"), called("c0", "bash", { command: "echo a" }), { role: "toolResult", toolCallId: "c0", ...refused }], open: true, model: "m-1" });
  const early = grok.drawn();
  const calls = [["c1", "bash", { command: "echo b" }, refused], ["c2", "read", { path: "b.txt" }, refused], ["c3", "bash", { command: "ls" }, { content: [{ type: "text", text: "b.txt" }], isError: false }]];
  for (const [toolCallId, toolName, args, { content, isError }] of calls) {
    run.event({ type: "message_end", message: called(toolCallId, toolName, args) });
    run.event({ type: "tool_execution_end", toolCallId, toolName, result: { content }, isError });
  }
  const ended = () => grok.seen.map(({ params }) => params?.update).filter((row) => row?.sessionUpdate === "tool_call_update" && /failed|completed/.test(row.status)).map(({ status, kind, title }) => [status, kind, title]);
  await until(() => ended().length === 3, "the rows");
  assert.deepEqual(ended(), [["failed", "other", "Failed: echo b"], ["failed", "other", "Failed: read b.txt"], ["completed", undefined, undefined]]);
  assert.ok([...drew, ...early].includes("tool_call_update Failed: echo a failed"), "the past one");
});

test("the TUI's own message, one queued behind it, and one sent from elsewhere: each a turn, its end answered once", async (t) => {
  const { grok, sockets: [run] } = await led(t);
  grok.drawn();
  const [first, second] = [grok.prompt("one"), grok.prompt("two")];
  await until(() => run.sent.length === 2, "both sent");
  assert.deepEqual(run.sent.map(({ event }) => event), [{ type: "prompt", message: "one" }, { type: "prompt", message: "two" }]);
  run.event({ type: "agent_start" });
  run.event({ type: "message_end", message: user("one") });
  run.event({ type: "message_end", message: said("a") });
  run.event({ type: "message_end", message: said("b") });
  run.event({ type: "agent_settled" });
  assert.equal((await first).result.stopReason, "end_turn");
  run.event({ type: "agent_start" });
  run.event({ type: "message_end", message: user("two") });
  run.event({ type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: { path: "a.txt" } });
  run.event({ type: "background", tasks: [{ description: "sleep 9" }] });
  run.event({ type: "tool_execution_end", toolCallId: "c1", toolName: "read", result: { content: [{ type: "text", text: "text" }] }, isError: false });
  run.event({ type: "message_end", message: said("c") });
  run.event({ type: "agent_settled", aborted: true });
  assert.equal((await second).result.stopReason, "cancelled");
  run.event({ type: "agent_start" });
  run.event({ type: "message_end", message: user("from elsewhere") });
  run.event({ type: "agent_settled" });
  await until(() => grok.seen.some(({ method }) => method === "_x.ai/session/prompt_complete"), "a foreign turn's end");
  assert.deepEqual(grok.drawn().filter((line, i, all) => line !== all[i - 1]), [
    "queue -|one", "queue -|one|two", "queue >one|two", "agent_message a", "agent_message ¶b", "queue -|two",
    "queue >two", "tool_call read a.txt in_progress", "agent_message agentrun: still running in the background: sleep 9", "tool_call_update text completed", "agent_message ¶c", "queue -",
    "queue >from elsewhere", "end end_turn", "queue -",
  ]);
});

test("what a terminal can't do is refused in words: a command, an image, a new conversation, an edit of a sent message; the run hears none of it", async (t) => {
  const { grok, sockets: [run] } = await led(t);
  assert.equal((await grok.prompt("ls", { bash_command: "ls" })).error.message, NO_SHELL);
  assert.equal((await grok.ask("session/prompt", { prompt: [{ type: "image", data: "x" }] })).error.message, TEXT_ONLY);
  for (const method of ["session/new", "session/fork", "session/resume"]) assert.equal((await grok.ask(method)).error.message, NEW_RUN, method);
  assert.equal((await grok.ask("session/load", { sessionId: "other" })).error.message, NEW_RUN);
  assert.ok((await grok.ask("_x.ai/queue/remove")).error);
  const { result } = await grok.ask("_x.ai/session/list", { cwd: "/w" });
  assert.deepEqual(result.result.sessions.map(({ sessionId, cwd }) => [sessionId, cwd]), [["run-7", "/w"]]);
  assert.deepEqual(run.sent, []);
  run.answer = { error: { message: "the run is at its cap" } };
  assert.equal((await grok.prompt("more")).error.message, "the run is at its cap");
  void grok.ask("session/cancel");
  await until(() => run.sent.at(-1)?.event.type === "abort", "the stop");
});

test("a message the run took is waited for past its slow start, and Ctrl+C before it has begun lets it go", async (t) => {
  const { grok, sockets: [run] } = await led(t, undefined, { line: { settledMs: 60_000 } });
  const waiting = grok.prompt("wait for me");
  await until(() => run.sent.some(({ event }) => event.type === "prompt"), "the message sent");
  run.event({ type: "agent_settled" });
  assert.equal(await Promise.race([waiting, new Promise((resolve) => setTimeout(resolve, 100, "waits"))]), "waits");
  void grok.ask("session/cancel");
  assert.equal((await waiting).result.stopReason, "cancelled");
});

test("a lost line is dialed again: what came meanwhile is drawn once, and nothing twice; the run's end is final", async (t) => {
  const past = [user("one"), said("a")];
  const { grok, leader, sockets } = await led(t, undefined, { firsts: [{ history: past, open: false }, { history: [...past, user("two"), said("b")], open: false }] });
  grok.drawn();
  sockets[0].end(1012);
  await until(() => sockets.length === 2 && grok.seen.some(({ method }) => method === "_x.ai/session/prompt_complete"), "the second line");
  assert.deepEqual(grok.drawn(), ["queue >two", "agent_message b", "end end_turn", "queue -"]);
  sockets[1].end(1000, "the run ended");
  assert.deepEqual(await leader.closed, { code: 1000, reason: "the run ended" });
  assert.deepEqual(unseen([user("x"), user("y")], [user("z")]), undefined, "nothing in common: shown whole");
  const hi = [user("Hi"), said("Hello")];
  assert.deepEqual(unseen([...hi, ...hi], hi), hi, "the same words again are new");
  assert.deepEqual(unseen([hi[1], ...hi, user("x")], [user("w"), ...hi, ...hi]), [user("x")], "a history whose start is left out");
});

test("a run that waits on its person keeps the terminal open and says why, a message meanwhile is refused with it, and the run goes on where it was", async (t) => {
  let waits = "waits for your approval of bash in the console";
  const { grok, leader, sockets, dials } = await led(t, { history: [], open: false }, { refuse: (n) => n > 1 && waits !== undefined, line: { state: async () => ({ waits }) } });
  grok.drawn();
  sockets[0].event({ type: "agent_start" });
  sockets[0].event({ type: "message_end", message: user("go") });
  sockets[0].end(1012);
  await until(() => leader.line.away, "the words");
  assert.equal((await grok.prompt("hurry")).error.message, `agentrun: your message was not sent: the run ${waits}`);
  await until(() => dials.length > 1, "a dial while it waits");
  waits = undefined;
  await until(() => sockets.length === 2 && !leader.line.away && JSON.stringify(grok.seen).includes("connected to the run again"), "the run back");
  assert.ok(dials.length > 2 && dials.every(({ wake }) => !wake), "dialed, never woken");
  const drawn = grok.drawn();
  assert.equal(drawn.filter((line) => line.includes("waits for your approval of bash")).length, 2, drawn.join("\n"));
});

test("a paused run is woken by the next message, which is sent once it is back; one woken to its cap says so", async (t) => {
  let cap;
  const { grok, leader, sockets, dials } = await led(t, undefined, { refuse: (n) => n > 1 && cap !== undefined, line: { state: async () => ({ cap }) } });
  sockets[0].end(RUN_PAUSED.code, RUN_PAUSED.reason);
  await until(() => leader.line.paused, "the pause");
  cap = "is paused at its cap";
  assert.equal((await grok.prompt("wake")).error.message, "agentrun: the run is paused at its cap");
  cap = undefined;
  void grok.prompt("wake");
  await until(() => sockets[1]?.sent.length === 1, "the message");
  assert.deepEqual([sockets[1].sent[0].event.message, dials.map(({ wake }) => wake)], ["wake", [false, true, true]]);
});

// The pinned program.

test("Grok Build comes from its vendor, held to its checksum: kept and run only when it is the pinned one, and fetched once", async () => {
  const { dir, env } = scratch("grok-pin");
  const bytes = Buffer.from("#!/bin/sh\necho grok\n");
  const programs = { "linux-x64": { file: "linux-x86_64", sha256: createHash("sha256").update(bytes).digest("hex") } };
  const asked = [];
  const from = (body) => ({ env, io: quiet, platform: "linux-x64", programs, get: async (url) => (asked.push(url), new Response(body)) });
  const cache = join(dir, ".cache", "agentrun", "grok");
  await assert.rejects(pinnedGrok(from("another program")), /is not the pinned one .*nothing of it was kept or run/);
  assert.deepEqual(readdirSync(cache), []);
  const program = await pinnedGrok(from(bytes));
  assert.deepEqual([program, readFileSync(program, "utf8"), statSync(program).mode & 0o777], [join(cache, `${GROK_VERSION}-linux-x64`, "grok"), String(bytes), 0o755]);
  assert.equal(await pinnedGrok(from("never read")), program);
  assert.deepEqual(asked, Array(2).fill(`https://x.ai/cli/grok-${GROK_VERSION}-linux-x86_64`));
  await assert.rejects(pinnedGrok({ ...from(bytes), platform: "win32-x64" }), /no pinned Grok Build .* for this machine \(win32-x64\)/);
  // The harness pins the same release under its build's own number. A new pin there needs this command's looked at too.
  assert.match(readFileSync(new URL("../../run-adapters-acp/src/grok-facts.ts", import.meta.url), "utf8"), /version: "2\.0\.25"/);
  assert.deepEqual([GROK_VERSION, Object.keys(GROK_PROGRAMS).length], ["1.0.116", 4]);
});

test("a machine whose own requirements set Grok's sandbox is refused: they would take the TUI out of its client mode", () => {
  const { dir } = scratch("grok-requirements");
  const file = join(dir, "requirements.toml");
  requirementsAllow(file);
  writeFileSync(file, "[ui]\nyolo = false\n");
  requirementsAllow(file);
  writeFileSync(file, '[sandbox]\nprofile = "workspace"\n');
  assert.throws(() => requirementsAllow(file), /sets Grok Build's sandbox/);
});

// The command, on a stand-in server and a stand-in Grok.

/** Grok, as far as the guard can tell: it goes by `mode` (a file beside it). "late" never connects, "mute" connects and
 *  says nothing, "stay" opens the run and stays, "ask" opens it, sends "hello" and exits once that is answered. Without
 *  its leader it writes `agent`, where the real one starts an agent: when it can't connect, and once its connection has
 *  ended, when it can start itself  */
const FAKE_GROK = `
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
const at = (name) => new URL(name, import.meta.url);
const [self, ...args] = process.argv.slice(2);
if (args[0] === "agent") writeFileSync(at("agent"), "again"), process.exit(0);
const mode = readFileSync(at("mode"), "utf8");
const saw = (more) => writeFileSync(at("saw.json"), JSON.stringify({ pid: process.pid, guard: process.ppid, self, args, env: process.env, cwd: process.cwd(), repository: spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).stdout?.trim(), ...more }));
setInterval(() => {}, 1000);
if (mode === "quits") process.exit(3);
if (mode === "interrupted") process.exit(130);
if (mode === "late") saw();
else {
  const send = (value) => { const body = Buffer.from(JSON.stringify(value)); const size = Buffer.alloc(4); size.writeUInt32BE(body.length); socket.write(Buffer.concat([size, body])); };
  const acp = (id, method, params) => send({ type: "acp", payload: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
  const socket = connect(args[args.indexOf("--leader-socket") + 1], () => {
    if (mode === "mute") return saw();
    send({ type: "register", capabilities: {} });
    acp(1, "session/load", { sessionId: args.at(-1) });
  });
  let held = "";
  let answered = false;
  socket.on("data", (chunk) => {
    answered = true;
    held += chunk.toString("latin1");
    if (mode === "stay" && existsSync(at("saw.json"))) appendFileSync(at("drawn"), chunk);
    if (mode === "ask" && /\\\\"id\\\\":1,/.test(held)) (held = ""), saw(), acp(2, "session/prompt", { prompt: [{ type: "text", text: "hello" }] });
    else if (mode === "stay" && /\\\\"id\\\\":1,/.test(held)) (held = ""), saw(), acp(3, "initialize", {}); // it asks more once open, and is live from then
    else if (/\\\\"id\\\\":2,/.test(held)) process.exit(0);
  });
  // As 1.0.116 does when its connection ends, with an error or without: it starts itself again by its path, and, never
  // answered, goes on as an agent inside itself (its first request to a model comes about 340 ms after the end).
  socket.on("error", () => {}).on("close", () => {
    if (existsSync(self)) spawnSync(self, ["agent", "leader"]);
    else if (!answered) setTimeout(() => writeFileSync(at("agent"), "inside"), 300);
  });
}
`;

/** A scratch HOME whose cache holds the stand-in Grok in the pinned one's place. Its `#!` names the script, never the link
 *  the guard starts it by, which is gone by the time a script would be read. */
function setUp(mode, cacheIn = (dir) => join(dir, ".cache")) {
  const { dir, env } = scratch("grok");
  env.XDG_CACHE_HOME = cacheIn(dir);
  const root = join(env.XDG_CACHE_HOME, "agentrun", "grok");
  const cache = join(root, `${GROK_VERSION}-${process.platform}-${process.arch}`);
  mkdirSync(cache, { recursive: true, mode: 0o700 });
  mkdirSync(join(dir, "tmp"));
  writeFileSync(join(dir, "fake.mjs"), FAKE_GROK);
  writeFileSync(join(dir, "mode"), mode);
  writeFileSync(join(cache, "grok"), `#!${process.execPath} ${join(dir, "fake.mjs")}\n`);
  chmodSync(join(cache, "grok"), 0o755);
  delete env.AGENTRUN_GROK_AGENT;
  const saw = () => existsSync(join(dir, "saw.json")) && readFileSync(join(dir, "saw.json"), "utf8").endsWith("}") && JSON.parse(readFileSync(join(dir, "saw.json"), "utf8"));
  /** Nothing of a launch is left, and no agent was started. */
  const clean = () => assert.deepEqual([readdirSync(join(dir, "tmp")), readdirSync(cache), existsSync(join(dir, "agent"))], [[], ["grok"], false], mode);
  return { dir, saw, clean, env: { ...env, TMPDIR: join(dir, "tmp"), AGENTRUN_API_KEY: TOKEN, XAI_API_KEY: OWN, HTTPS_PROXY: "" } };
}
test("agentrun grok: a new run, Grok started as its client with nothing of the person's, a message answered, and nothing left", { timeout: 60_000 }, async (t) => {
  const { dir, env, saw, clean } = setUp("ask");
  // The person keeps their home folder in git.
  assert.equal(spawnSync("git", ["init", "-q", dir]).status, 0);
  const { seen, base } = await standIn(t, "grok");
  const out = await cli(env, ["grok", "--agent", "grok", "--base-url", base, "--max-cost-usd", "2"], { cwd: dir });
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(seen.creates, [{ input: { content: "" }, max_cost_usd: 2 }]);
  assert.deepEqual([...new Set(seen.upgrades.map(({ url, authorization }) => `${url} ${authorization}`))], [`/v2/runs/run-7/attach/grok Bearer ${TOKEN}`]);
  const tui = saw();
  assert.equal(tui.repository, tui.cwd, "Grok's workspace is its own folder, never the person's repository");
  assert.deepEqual(tui.args.filter((arg) => !arg.startsWith("/")), ["--leader", "--leader-socket", "--sandbox", "off", "--resume", "run-7"]);
  assert.ok(tui.cwd.startsWith(join(dir, ".cache", "agentrun", "grok-")) && tui.env.HOME.startsWith(join(dir, ".cache", "agentrun", "grok-")), "a folder and a home of its own");
  assert.deepEqual([tui.env.XAI_API_KEY, tui.env.AGENTRUN_API_KEY, tui.env.HTTPS_PROXY], [undefined, undefined, "http://127.0.0.1:9"]);
  assert.match(out.err, /run-7 keeps its conversation, so you can continue with agentrun grok --run run-7/);
  assert.equal(seen.cancels, 0);
  clean();
  const other = await cli(env, ["grok", "--agent", "coder", "--base-url", base], { cwd: dir });
  assert.notEqual(other.code, 0);
  assert.match(other.err, /grok harness/);
  assert.equal(seen.creates.length, 1, "an agent on another harness starts nothing");
});

test("the command killed outright, before Grok connects, as it does, or in the run: Grok dies with it, starts no agent on this machine, and leaves nothing", { timeout: 60_000 }, async (t) => {
  const { base } = await standIn(t, "grok");
  await Promise.all(["late", "mute", "stay"].map(async (mode) => {
    const { dir, env, saw, clean } = setUp(mode);
    const command = spawn(process.execPath, [BIN, "grok", "--agent", "grok", "--base-url", base], { env, cwd: dir, stdio: "ignore" });
    t.after(() => command.kill("SIGKILL"));
    const { pid, guard, self } = await until(saw, `${mode}: Grok`);
    assert.equal(existsSync(self), false, `${mode}: nothing on disk to start it again by`);
    command.kill("SIGKILL");
    await until(() => gone(pid) && gone(guard), `${mode}: Grok's end`, 5_000);
    clean();
  }));
});

/** The socket Grok was given, in a short folder of its own; its home and its temp folder in the long cache still. */
function shortSocket({ args, env }, cache) {
  const sock = args[args.indexOf("--leader-socket") + 1];
  assert.ok(Buffer.byteLength(sock) <= 103, sock);
  for (const path of [env.HOME, env.TMPDIR]) assert.ok(path.startsWith(join(cache, "agentrun", "grok-")), path);
  return dirname(sock);
}

test("a cache folder too long for a Unix socket: Grok connects through one in a short folder, its home and temp folder stay in the cache, and neither folder is left", { timeout: 60_000 }, async (t) => {
  const { dir, env, saw, clean } = setUp("ask", longCache);
  const { seen, base } = await standIn(t, "grok");
  const out = await cli(env, ["grok", "--agent", "grok", "--base-url", base], { cwd: dir });
  assert.equal(out.code, 0, out.err);
  const short = shortSocket(saw(), env.XDG_CACHE_HOME);
  assert.deepEqual(seen.messages.map(({ message }) => message), ["hello"], "the socket answers: Grok's message reached the run");
  assert.match(out.err, /run-7 keeps its conversation/);
  assert.equal(seen.cancels, 0);
  assert.deepEqual([existsSync(short), readdirSync(join(env.XDG_CACHE_HOME, "agentrun"))], [false, ["grok", "last"]], "neither folder left, only which run was open");
  clean();
});

test("the command killed outright with a cache folder too long for a Unix socket: the short folder goes with Grok too", { timeout: 60_000 }, async (t) => {
  const { dir, env, saw, clean } = setUp("stay", longCache);
  const { base } = await standIn(t, "grok");
  const command = spawn(process.execPath, [BIN, "grok", "--agent", "grok", "--base-url", base], { env, cwd: dir, stdio: "ignore" });
  t.after(() => command.kill("SIGKILL"));
  const tui = await until(() => saw() || command.exitCode !== null, "Grok");
  assert.equal(command.exitCode, null, "the command ended before Grok was up");
  const short = shortSocket(tui, env.XDG_CACHE_HOME);
  assert.equal(existsSync(short), true);
  command.kill("SIGKILL");
  await until(() => gone(tui.pid) && gone(tui.guard), "Grok's end", 5_000);
  assert.deepEqual([existsSync(short), readdirSync(join(env.XDG_CACHE_HOME, "agentrun"))], [false, ["grok", "last"]], "neither folder left, only which run was open");
  clean();
});

terminalEnds("grok", "Grok Build", async (t, run, watch) => {
  const { seen, base } = await standIn(t, "grok");
  const { dir, env, saw } = setUp("stay");
  const running = cli(env, ["grok", "--agent", "grok", "--base-url", base], { cwd: dir });
  await until(() => seen.reads > 0 && saw(), "Grok on its run");
  seen.last = run;
  if (!watch) seen.end(0);
  return { ...await running, base };
});

test("the guard killed alone, or the run ended: the command ends Grok, says how it went, and leaves nothing", { timeout: 60_000 }, async (t) => {
  await Promise.all(["guard", "run"].map(async (which) => {
    const { seen, base } = await standIn(t, "grok");
    const { dir, env, saw, clean } = setUp("stay");
    const running = cli(env, ["grok", "--agent", "grok", "--base-url", base], { cwd: dir });
    const { pid, guard } = await until(saw, "Grok");
    if (which === "guard") process.kill(guard, "SIGKILL");
    else seen.status = "completed";
    const out = await running;
    await until(() => gone(pid), `Grok's end (${which})`, 5_000);
    if (which === "run") assert.match(out.err, /run run-7 ended \(completed\): its Grok Build session with it/);
    clean();
  }));
});

test("a message the run did not take is said in Grok once, by its id, and one read as the run ends is said after; nothing is sent again", { timeout: 60_000 }, async (t) => {
  const { seen, base } = await standIn(t, "grok");
  const { dir, env, saw } = setUp("stay");
  const drawn = () => (saw() ? (existsSync(join(dir, "drawn")) ? readFileSync(join(dir, "drawn"), "utf8") : "") : undefined);
  await saysRefused({ seen, drawn, start: () => cli(env, ["grok", "--agent", "grok", "--base-url", base], { cwd: dir }) });
});

test("a run whose session closes before its end is written is read until it is: its end and the message it did not take are said after Grok", { timeout: 60_000 }, async (t) => {
  const { seen, base } = await standIn(t, "grok");
  const { dir, env, saw } = setUp("stay");
  await saysRefusedAtClose({ seen, up: saw, start: () => cli(env, ["grok", "--agent", "grok", "--base-url", base], { cwd: dir }) });
});

test("a close that refuses the terminal (4403) is said by its reason alone, never with the command to attach again, exit 1", { timeout: 60_000 }, async (t) => {
  const { seen, base } = await standIn(t, "grok");
  const { dir, env, saw } = setUp("stay");
  const running = cli(env, ["grok", "--agent", "grok", "--base-url", base], { cwd: dir });
  await until(() => seen.reads > 0 && saw(), "the first read, and Grok on its run");
  // The stand-in's one close (seen.end) is a run's end: here it sends a refusal instead.
  const { close } = WebSocket.prototype;
  t.mock.method(WebSocket.prototype, "close", function () {
    close.call(this, 4403, "this terminal may not attach");
  });
  seen.end(0);
  const out = await running;
  assert.equal(out.code, 1, out.err);
  assert.ok(out.err.endsWith("agentrun grok: this terminal may not attach\n"), out.err);
  assert.doesNotMatch(out.err, /To attach again/);
});

test("a terminal that has no folder to write to starts no run, and a run whose Grok ends before it opened it is cancelled", { timeout: 60_000 }, async (t) => {
  const { dir, env, clean } = setUp("quits");
  const { seen, base } = await standIn(t, "grok");
  const start = (more = {}, which = ["--agent", "grok"]) => cli({ ...env, ...more }, ["grok", ...which, "--base-url", base], { cwd: dir });
  const nowhere = await start({ XDG_CACHE_HOME: join(dir, "mode", "cache") });
  assert.deepEqual([nowhere.code, seen.creates], [1, []], nowhere.err);
  assert.match(nowhere.err, /^agentrun grok: the terminal needs a folder it can write to, and \S+agentrun is none \(ENOTDIR\): make room there, or name another with XDG_CACHE_HOME\n$/);
  const own = await start();
  assert.deepEqual([own.code, seen.cancels], [1, 1], own.err);
  assert.match(own.err, /Grok Build ended before it opened the run \(exit code 3\): it draws on a terminal, so run this command in one\n.*run run-7: cancellation requested, as its terminal never started/);
  const joined = await start({}, ["--run", "run-7"]);
  assert.deepEqual([joined.code, seen.cancels], [1, 1], "a run named with --run is left as it is");
  assert.match(joined.err, /exit code 3.*\n {2}To attach again: agentrun grok --run run-7/);
  clean();
});

test("a Grok that leaves with 130 before it opened the run took a Ctrl-C itself: the run is not cancelled", { timeout: 60_000 }, async (t) => {
  const { dir, env, clean } = setUp("interrupted");
  const { seen, base } = await standIn(t, "grok");
  const out = await cli(env, ["grok", "--agent", "grok", "--base-url", base], { cwd: dir });
  assert.deepEqual([out.code, seen.creates.length, seen.cancels], [1, 1, 0], out.err);
  assert.doesNotMatch(out.err, /ended before it opened the run|cancellation requested/);
  clean();
});

test("stopped while its run is made (SIGINT, SIGTERM): the late run is cancelled once, it exits as signalled, and no TUI starts", { timeout: 60_000 }, async (t) => {
  for (const [signal, group] of [["SIGTERM", false], ["SIGINT", true]]) {
    const { dir, env, saw, clean } = setUp("stay");
    let release;
    const { seen, base } = await standIn(t, "grok", {
      onCreate: (_entry, { json }) => void (release = () => json(201, { run_id: "run-7", status: "queued" })),
    });
    const child = spawn(process.execPath, [BIN, "grok", "--agent", "grok", "--base-url", base], { env, cwd: dir, stdio: ["pipe", "pipe", "pipe"], detached: group });
    t.after(() => child.kill("SIGKILL"));
    let err = "";
    child.stderr.on("data", (chunk) => (err += chunk));
    const closed = once(child, "close");
    await until(() => seen.creates.length === 1 && release !== undefined, `${signal}: create in flight`);
    if (group) process.kill(-child.pid, signal);
    else child.kill(signal);
    await sleep(80);
    release();
    const [code] = await closed;
    assert.equal(code, 128 + osConstants.signals[signal], `${signal}: ${err}`);
    assert.equal(seen.cancels, 1, `${signal}: one cancel`);
    assert.equal(seen.upgrades.length, 0, `${signal}: no probe started`);
    assert.equal(saw(), false, `${signal}: no TUI started`);
    assert.match(err, /run run-7: cancellation requested, as its terminal never attached/);
    clean();
  }
});
