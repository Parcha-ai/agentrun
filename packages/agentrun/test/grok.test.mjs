// `agentrun grok`: the leader that answers Grok Build's TUI from a run's line, alone and on a stand-in socket; the pinned
// program, fetched from its vendor and checked; and the whole command on a stand-in server and a stand-in Grok, which
// starts an agent of its own on this machine whenever the real one would. The command killed at any moment leaves neither.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { WebSocketServer } from "ws";
import { GROK_PROGRAMS, GROK_VERSION, pinnedGrok, requirementsAllow } from "../lib/grok.mjs";
import { NEW_RUN, NO_SHELL, startGrokLeader, TEXT_ONLY, unseen } from "../lib/grok-leader.mjs";
import { RUN_PAUSED } from "../lib/pane.mjs";
import { cli, scratch } from "./support.mjs";

const TOKEN = "grok-cli-test-token-0123456789";
const OWN = "the person's";
const BIN = new URL("../bin/agentrun.mjs", import.meta.url).pathname;
const until = async (check, what, ms = 20_000) => {
  for (const end = Date.now() + ms; ; await sleep(10)) {
    const found = await check();
    if (found) return found;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
  }
};
const quiet = { stderr: { write: () => true } };
const user = (content) => ({ role: "user", content });
const said = (text) => ({ role: "assistant", content: [{ type: "text", text }] });

// The leader, on a stand-in for the run's socket.

/** The run's socket: what the leader sends on it (`sent`), what the run says (`say`), and its close (`end`). */
class RunSocket extends EventTarget {
  readyState = 1;
  sent = [];
  constructor(first) {
    super();
    setImmediate(() => this.say(first));
  }
  say(frame) {
    this.dispatchEvent(Object.assign(new Event("message"), { data: JSON.stringify(frame) }));
  }
  event(message) {
    this.say({ message });
  }
  send(text) {
    this.sent.push(JSON.parse(text));
    if (this.answer !== undefined) this.say({ ack: this.sent.at(-1).ack, ...this.answer });
  }
  end(code, reason = "") {
    this.readyState = 3;
    this.dispatchEvent(Object.assign(new Event("close"), { code, reason }));
  }
  close(code = 1000) {
    if (this.readyState === 1) this.end(code);
  }
}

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
  const sockets = [];
  const dials = [];
  const attach = async (how) => {
    dials.push(how);
    if (more.refuse?.(dials.length)) throw Object.assign(new Error("no session"), { status: 404 });
    const socket = new RunSocket(more.firsts?.[sockets.length] ?? first);
    socket.answer = {};
    sockets.push(socket);
    return socket;
  };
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
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
const at = (name) => new URL(name, import.meta.url);
const [self, ...args] = process.argv.slice(2);
if (args[0] === "agent") writeFileSync(at("agent"), "again"), process.exit(0);
const mode = readFileSync(at("mode"), "utf8");
const saw = (more) => writeFileSync(at("saw.json"), JSON.stringify({ pid: process.pid, guard: process.ppid, self, args, env: process.env, cwd: process.cwd(), ...more }));
setInterval(() => {}, 1000);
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
  socket.on("data", (chunk) => {
    held += chunk.toString("latin1");
    if (mode === "ask" && /\\\\"id\\\\":1,/.test(held)) (held = ""), saw(), acp(2, "session/prompt", { prompt: [{ type: "text", text: "hello" }] });
    else if (mode === "stay" && /\\\\"id\\\\":1,/.test(held)) (held = ""), saw();
    else if (/\\\\"id\\\\":2,/.test(held)) process.exit(0);
  });
  socket.on("error", () => writeFileSync(at("agent"), "inside")).on("close", () => existsSync(self) && spawnSync(self, ["agent", "leader"]));
}
`;

/** The server: the agent `grok`, the run run-7, and its attach, whose run answers each message with a turn. */
async function standIn(t) {
  const seen = { creates: [], upgrades: [], cancels: 0, status: "running" };
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const json = (code, value) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return res.writeHead(401).end();
    if (req.method === "GET" && req.url === "/v2/agents/grok") return json(200, { agent_id: "grok", definition: { harness: "grok", model: "agent-model/grok-4.7" }, home_etag: '"r"' });
    if (req.method === "GET" && req.url === "/v2/agents/coder") return json(200, { agent_id: "coder", definition: { harness: "codex" }, home_etag: '"r"' });
    if (req.method === "POST" && req.url === "/v2/agents/grok/runs") return seen.creates.push(JSON.parse(body)), json(201, { run_id: "run-7", status: "queued" });
    if (req.method === "GET" && req.url === "/v2/runs/run-7") return json(200, { run_id: "run-7", status: seen.status });
    if (req.method === "POST" && req.url === "/v2/runs/run-7/cancel") return (seen.cancels += 1), json(202, { already_terminal: false });
    res.writeHead(404).end();
  });
  const sockets = new WebSocketServer({ server });
  sockets.on("connection", (ws, req) => {
    seen.upgrades.push({ url: req.url, authorization: req.headers.authorization });
    ws.send(JSON.stringify({ history: [], open: false, model: "grok-4.7" }));
    ws.on("message", (data) => {
      const { event, ack } = JSON.parse(data);
      ws.send(JSON.stringify({ ack }));
      for (const message of [{ type: "agent_start" }, { type: "message_end", message: user(event.message) }, { type: "message_end", message: said("hi") }, { type: "agent_settled" }]) ws.send(JSON.stringify({ message }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => (sockets.clients.forEach((ws) => ws.terminate()), server.closeAllConnections(), server.close()));
  return { seen, base: `http://127.0.0.1:${server.address().port}/v2` };
}

/** A scratch HOME whose cache holds the stand-in Grok in the pinned one's place. Its `#!` names the script, never the link
 *  the guard starts it by, which is gone by the time a script would be read. */
function setUp(mode) {
  const { dir, env } = scratch("grok");
  const root = join(dir, ".cache", "agentrun", "grok");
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
const gone = (pid) => {
  try {
    return process.kill(pid, 0), false;
  } catch {
    return true;
  }
};

test("agentrun grok: a new run, Grok started as its client with nothing of the person's, a message answered, and nothing left", { timeout: 60_000 }, async (t) => {
  const { dir, env, saw, clean } = setUp("ask");
  const { seen, base } = await standIn(t);
  const out = await cli(env, ["grok", "--agent", "grok", "--base-url", base, "--max-cost-usd", "2"], { cwd: dir });
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(seen.creates, [{ input: { content: "" }, max_cost_usd: 2 }]);
  assert.deepEqual([...new Set(seen.upgrades.map(({ url, authorization }) => `${url} ${authorization}`))], [`/v2/runs/run-7/attach/grok Bearer ${TOKEN}`]);
  const tui = saw();
  assert.deepEqual(tui.args.filter((arg) => !arg.startsWith("/")), ["--leader", "--leader-socket", "--sandbox", "off", "--resume", "run-7"]);
  assert.ok(tui.cwd.startsWith(join(dir, ".cache", "agentrun", "grok-")) && tui.env.HOME.startsWith(join(dir, ".cache", "agentrun", "grok-")), "a folder and a home of its own");
  assert.deepEqual([tui.env.XAI_API_KEY, tui.env.AGENTRUN_API_KEY, tui.env.HTTPS_PROXY], [undefined, undefined, "http://127.0.0.1:9"]);
  assert.match(out.err, /run-7 holds a short while for a client.*\n {2}To continue it later/);
  assert.equal(seen.cancels, 0);
  clean();
  const other = await cli(env, ["grok", "--agent", "coder", "--base-url", base], { cwd: dir });
  assert.notEqual(other.code, 0);
  assert.match(other.err, /grok harness/);
  assert.equal(seen.creates.length, 1, "an agent on another harness starts nothing");
});

test("the command killed outright, before Grok connects, as it does, or in the run: Grok dies with it, starts no agent on this machine, and leaves nothing", { timeout: 60_000 }, async (t) => {
  const { base } = await standIn(t);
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

test("the guard killed alone, or the run ended: the command ends Grok, says how it went, and leaves nothing", { timeout: 60_000 }, async (t) => {
  await Promise.all(["guard", "run"].map(async (which) => {
    const { seen, base } = await standIn(t);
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
