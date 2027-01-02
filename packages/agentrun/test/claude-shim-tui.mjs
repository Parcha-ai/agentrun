// The pinned Claude Code TUI through the shim against a stand-in front, for claude-shim.test.mjs. Run inside `unshare -rn`
// (a network namespace with loopback alone, brought up here), so nothing can leave the machine:
//   unshare -rn node test/claude-shim-tui.mjs <claude binary> <scratch dir> <steps JSON> [startClaudeShim options JSON]
// The front is a WebSocket server of this file's own speaking the attach frames: the recorded history, then for each
// turn the TUI sends its ack, the turn back under the TUI's uuid, and the recorded live messages under fresh ids. A
// turn holding "refuse" is refused; an interrupt is answered; one holding "cut short" stays at its call, with no result, until
// an interrupt ends it (`endsMs` after it, and what is typed meanwhile waits behind it); one holding "hold at its call" stays there until the next turn is typed, which it takes: the hub
// then names that one on its next answer. A step ["pause", ms] ends the attach as a paused run does,
// and the next one takes `ms` to come; ["withdraw", text] has the run's read name that typed message as refused; ["rested"] has it say idle;
// ["ask"] has it wait on its questions, and ["answered"] waits for the answer to them. Prints
// one JSON line: each capture of the pane, the frames the front got, the shim's request log, and why the shim said it
// was over, if it did.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { ClaudeAttachHub } from "../../run-adapters-claude-agent/dist/attach.js";
import { claudeLaunch, startClaudeShim } from "../lib/claude-shim.mjs";

const [, , bin, dir, stepsJson, optionsJson] = process.argv;
execFileSync("ip", ["link", "set", "lo", "up"]);
const fixture = (name) => readFileSync(new URL(`./fixtures/claude-shim/${name}`, import.meta.url), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const history = fixture("history.jsonl");
const live = fixture("live.jsonl");
const [asked, answered] = history.slice(-3, -1);
// Before the recorded last words, a file edit as the run's box tool takes it: the recorded bash call and result, renamed.
history.splice(-1, 0, ...history.slice(-3, -1).map((recorded) => {
  const message = structuredClone(recorded);
  message.uuid = randomUUID();
  const [block] = message.message.content;
  if (block.type === "tool_use") Object.assign(block, { id: "toolu_edit1", name: "mcp__hands__edit", input: { path: "/workspace/a.ts", edits: [{ oldText: "a", newText: "b" }, { oldText: "c", newText: "d" }] } }), (message.message.id = "msg_edit1");
  else {
    Object.assign(block, { tool_use_id: "toolu_edit1" });
    message.tool_use_result = { content: block.content, _meta: { "agentrun/editHunks": [{ oldStart: 1, oldLines: 3, newStart: 1, newLines: 3, lines: ["-a", "+b", " kept", "-c", "+d"] }] } };
  }
  return message;
}));
// Then a search and a download that was refused, as the run's web tools answer them.
for (const [id, name, input, answer] of [
  ["toolu_search1", "mcp__hands__web_search", { objective: "where the king lives", queries: ["capital of Norway"] }, { results: [{ title: "Oslo", url: "https://a.test/oslo", snippet: "a city" }] }],
  ["toolu_save1", "mcp__hands__web_save", { url: "https://a.test/a.png" }, { ok: false, refused: "no room for it" }],
]) {
  const [call, result] = [structuredClone(asked), structuredClone(answered)];
  call.uuid = randomUUID();
  call.message.id = `msg_${id}`;
  Object.assign(call.message.content[0], { id, name, input });
  result.uuid = randomUUID();
  Object.assign(result.message.content[0], { tool_use_id: id, content: [{ type: "text", text: JSON.stringify(answer) }] });
  result.tool_use_result = result.message.content[0].content;
  history.splice(-1, 0, call, result);
}
const got = [];
// `effort`, the run's, is the launch's; `running` has the history end at a call still running; `endsMs` is how long a
// stopped turn takes to end, and `writes` what it writes instead of its call; `refuses`, which Esc the run refuses, counted from 1, and it stops nothing; `asks`, the questions the run waits on from the step ["ask"] on, its session gone; the rest
// the shim's.
let escs = 0;
const { effort, running, endsMs, writes, refuses, asks, stopped, elsewhere, ...options } = JSON.parse(optionsJson ?? "{}");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One WebSocket frame from the server: unmasked, whole. */
const wsFrame = (op, payload) => {
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x80 | op, n]) : Buffer.from([0x80 | op, 126, n >> 8, n & 0xff]);
  if (n >= 65536) throw new Error("frame too large for the stand-in");
  return Buffer.concat([head, payload]);
};

/** The recorded live messages, fresh: new uuids, and new message and tool ids (the TUI drops ids it holds). */
function fresh() {
  const ids = new Map();
  const id = (old) => (ids.has(old) || ids.set(old, `${old.split("_")[0]}_${randomUUID().replace(/-/g, "").slice(0, 20)}`), ids.get(old));
  return live.map((original) => {
    const message = structuredClone(original);
    message.uuid = randomUUID();
    if (message.message?.id) message.message.id = id(message.message.id);
    for (const block of Array.isArray(message.message?.content) ? message.message.content : []) {
      if (block.id) block.id = id(block.id);
      if (block.tool_use_id) block.tool_use_id = id(block.tool_use_id);
    }
    return message;
  });
}

let cutTurn; // the message of the turn that an `elsewhere` stop cuts
let wentOn = false; // a run stopped from elsewhere takes the next message typed, and has a session again
let stopElsewhere; // ends the session as a Stop from elsewhere does
let cut; // ends the turn that stays at its call
let held; // goes on with the turn that holds at its call, once it has taken the next one typed
let pause; // ends the attach as a run's idle pause does
let wakes = 0; // how long the next attach takes
const front = createServer((req, res) => res.writeHead(404).end());
front.on("upgrade", (req, sock) => {
  const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const send = (frame) => sock.write(wsFrame(1, Buffer.from(JSON.stringify(frame))));
  // Joined while the turn's first call runs: it stays at it until an interrupt ends it.
  if (running) cut = () => ((cut = undefined), send({ message: { ...fresh().at(-1), subtype: "error_during_execution", is_error: true, result: undefined } }));
  // `stopped`, an answer stopped before this terminal opened: `{ asked, text, after }`, the message its turn began with and
  // one typed after the stop.
  const typedThen = (content) => ({ type: "user", uuid: randomUUID(), message: { role: "user", content }, session_id: history[0].session_id, parent_tool_use_id: null });
  const [began, after] = stopped ? [typedThen(stopped.asked), typedThen(stopped.after)] : [];
  // `elsewhere`, `{ asked, text, answer }`: the terminal opens on an answer being written (`text`), the step ["stop"] ends
  // the run as a Stop from elsewhere does, and the message typed next goes on with it: `answer`.
  if (elsewhere && !wentOn) {
    cutTurn = typedThen(elsewhere.asked);
    send({ history: [...history, cutTurn], open: true });
    send({ live: { starts: true } });
    send({ live: { id: "msg_elsewhere", at: 0, text: elsewhere.text } });
    stopElsewhere = () => ((gone = Object.assign(() => {}, { done: true })), sock.end(wsFrame(8, Buffer.concat([Buffer.from([1000 >> 8, 1000 & 0xff]), Buffer.from("the run ended")]))));
  }
  if (elsewhere && wentOn) {
    // Its history does not hold the message just typed yet.
    send({ history: [...history, cutTurn], stopped: [{ id: cutTurn.uuid, text: elsewhere.text }], open: false });
    setTimeout(() => send({ message: { type: "assistant", uuid: randomUUID(), message: { id: "msg_next", type: "message", role: "assistant", content: [{ type: "text", text: elsewhere.answer }] }, session_id: history[0].session_id, parent_tool_use_id: null } }), 800);
    setTimeout(() => send({ message: fresh().at(-1) }), 1000);
  }
  if (!elsewhere) send(running ? { history: history.slice(0, 3), open: true } : stopped ? { history: [...history, began, after], stopped: [{ id: began.uuid, text: stopped.text }], open: false } : { history, open: false });
  // Use the hub for the prompt echo and the harness notice. The recorded history and replies stay with the stand-in.
  const hub = new ClaudeAttachHub({ history: async () => ({ lines: [], submissionOf: () => undefined }), open: () => false });
  hub.join({ send: ({ message }) => {
    if (message && message.subtype !== "background_tasks_changed") send({ message });
  } }, {});
  gone = () => ((gone.done = true), sock.destroy());
  pause = () => sock.end(wsFrame(8, Buffer.concat([Buffer.from([1000 >> 8, 1000 & 0xff]), Buffer.from("the run is paused")])));
  const onText = async (text) => {
    const frame = JSON.parse(text);
    got.push(frame);
    const event = frame.event;
    if (event?.type === "control_request") {
      const isEsc = event.request?.subtype === "interrupt";
      const refused = isEsc && (escs += 1) === refuses;
      if (refused) return send({ message: { type: "control_response", response: { subtype: "error", request_id: event.request_id, error: "agentrun: the message may not be stopped yet: stop it again" } } });
      const response = isEsc ? { subtype: "success", request_id: event.request_id } : { subtype: "error", request_id: event.request_id, error: "agentrun: not served" };
      send({ message: { type: "control_response", response } });
      return isEsc && (endsMs ? setTimeout(() => cut?.(), endsMs) : cut?.());
    }
    if (event?.type !== "user") return;
    if (JSON.stringify(event.message?.content).includes("refuse")) return send({ ack: frame.ack, error: { message: "agentrun: the run refused this turn (stand-in)" } });
    send({ ack: frame.ack });
    hub.message({ type: "user", message: event.message, uuid: event.uuid, session_id: "s", parent_tool_use_id: null }, event.uuid, [event.uuid]);
    if (event.message.content === "hello from the tui") hub.said("Conversation summarised.");
    if (endsMs && cut) return;
    // Taken by the turn at work, as the CLI says it: no turn of its own.
    if (held) return hub.message({ type: "command_lifecycle", state: "started", command_uuid: event.uuid }), held();
    const messages = fresh();
    const holds = JSON.stringify(event.message?.content).includes("hold at its call");
    const stays = JSON.stringify(event.message?.content).includes("cut short");
    if (stays && endsMs) send({ live: { starts: true } });
    if (stays) cut = () => ((cut = undefined), send({ message: { ...messages.at(-1), subtype: "error_during_execution", is_error: true, result: undefined } }));
    if (stays && writes) return send({ live: { id: `msg_${randomUUID()}`, at: 0, text: writes } });
    for (const message of stays || holds ? messages.slice(0, 2) : messages) {
      await sleep(150);
      send({ message });
    }
    // The rest goes through the hub, which names on the answer what the turn took.
    if (holds) held = async () => {
      held = undefined;
      for (const message of messages.slice(2)) {
        await sleep(150);
        hub.message(message);
      }
    };
  };
  let buf = Buffer.alloc(0);
  sock.on("error", () => {});
  sock.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const op = buf[0] & 0x0f;
      let length = buf[1] & 0x7f;
      let at = 2;
      if (length === 126) {
        if (buf.length < 4) return;
        length = buf.readUInt16BE(2);
        at = 4;
      }
      const key = buf.subarray(at, at + 4);
      at += 4;
      if (buf.length < at + length) return;
      const payload = Buffer.from(buf.subarray(at, at + length).map((byte, i) => byte ^ key[i & 3]));
      buf = buf.subarray(at + length);
      if (op === 1) onText(payload.toString("utf8"));
      if (op === 8) sock.end(wsFrame(8, payload));
    }
  });
});
await new Promise((resolve) => front.listen(0, "127.0.0.1", resolve));
let gone; // ends the session, and no other comes
const posts = [];
const state = async () => elsewhere ? { ended: "stopped", end: "2026-01-01T00:00:01.000Z" } : ({ asks: "the questions", id: "asked-1", at: "2026-01-01T00:00:00.000Z", questions: asks });
const post = async (content) => {
  posts.push(content);
  if (elsewhere) (wentOn = true), (gone.done = false);
  return { id: "answer-1" };
};
const attach = async () => {
  if (gone?.done) throw Object.assign(new Error("no session"), { status: 404 });
  await sleep(wakes);
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${front.address().port}/attach`);
    ws.addEventListener("open", () => resolve(ws), { once: true });
    ws.addEventListener("error", () => reject(new Error("no front")), { once: true });
  });
};

const log = [];
const shim = await startClaudeShim({ runId: "0193f3a1-7c2e-7d4b-9a10-5e6f7a8b9c0d", attach, state, post, log: (line) => log.push(line), ...options });
let closed;
shim.closed.then((how) => (closed = how));
// The person's own look is read from the row's scratch folder, never from the settings of whoever runs the tests. The TUI
// keeps the HOME this was given, which its row checks it left as it found it.
const launch = claudeLaunch(shim, { effort, env: { ...process.env, HOME: dir, CLAUDE_CONFIG_DIR: undefined } });
launch.env.HOME = process.env.HOME;
// The TUI under tmux, its env in a script: tmux would hand it the server's env, not this one.
const script = join(dir, "tui.sh");
const quote = (text) => `'${String(text).replace(/'/g, "'\\''")}'`;
writeFileSync(script, `cd ${quote(launch.cwd)}\nenv -i ${Object.entries({ ...launch.env, TERM: "xterm-256color" }).map(([key, value]) => quote(`${key}=${value}`)).join(" ")} ${quote(bin)} ${launch.args.map(quote).join(" ")} 2>${quote(join(dir, "stderr.txt"))}\necho "TUI EXIT $?"\nsleep 60\n`);
const tmux = (...args) => execFileSync("tmux", ["-L", `agentrun-claude-${process.pid}`, "-f", "/dev/null", ...args], { encoding: "utf8" });
tmux("new-session", "-d", "-x", "130", "-y", "50", `sh ${quote(script)}`);
const caps = {};
const pane = () => tmux("capture-pane", "-p", "-J", "-S", "-");
let failed;
try {
  for (const [kind, arg, ms = 20_000] of JSON.parse(stepsJson)) {
    if (kind === "sleep") await sleep(arg);
    if (kind === "pause") (wakes = arg), pause();
    if (kind === "withdraw") for (const line of shim.refusedHere(got.filter((frame) => frame.event?.message?.content === arg).map((frame) => ({ message_id: frame.event.uuid, reason: "a stop came first (stand-in)" })))) shim.note(`agentrun: ${line}`);
    if (kind === "rested") shim.rested();
    if (kind === "ask") gone();
    if (kind === "stop") stopElsewhere();
    if (kind === "answered") for (const end = Date.now() + 10_000; !posts.length; await sleep(100)) if (Date.now() > end) throw new Error("no answer came");
    if (kind === "type") tmux("send-keys", "-l", arg);
    if (kind === "key") tmux("send-keys", arg);
    if (kind === "cap") caps[arg] = pane();
    if (kind === "wait") {
      const end = Date.now() + ms;
      while (!new RegExp(arg).test(pane())) {
        if (Date.now() > end) throw new Error(`no ${arg} on the pane`);
        await sleep(200);
      }
    }
  }
} catch (error) {
  failed = error.message;
  caps.failed = pane();
}
try {
  tmux("kill-server");
} catch {
  // Gone already.
}
// The TUI writes its config on its way out, so its launch folder goes only once no process runs in it (Linux's /proc,
// where this test runs): removed before, the TUI's last write would make it again.
const work = realpathSync(launch.cwd);
const runsIn = () => readdirSync("/proc").some((pid) => {
  if (!/^\d+$/.test(pid)) return false;
  try {
    return readlinkSync(`/proc/${pid}/cwd`) === work;
  } catch {
    return false;
  }
});
for (const end = Date.now() + 10_000; runsIn() && Date.now() < end; ) await sleep(100);
const closedThen = closed;
shim.close();
launch.cleanup();
front.close();
process.stdout.write(`${JSON.stringify({ failed, caps, got, posts, log, closed: closedThen })}\n`);
process.exit(0);
